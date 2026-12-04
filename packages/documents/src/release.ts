// What a release undoes beyond the settlement's own currency difference and
// tax (#36 M2; DOC-13, DOC-14). A discount, a write-off and a deposit
// application each post a journal that opens an item, and a settlement that
// pairs that item with the invoice or bill. Releasing the settlement alone
// would leave the item floating on the control account and the expense (or
// the deposit move) booked, so the release reverses that journal too. A
// payment released on its own takes its early-payment discount with it: the
// discount was conditional on that payment.

import {
  reversalDraft,
  type DraftJournal, type Id, type IsoDate, type LedgerSetup, type PeriodStatus, type Principal, type PostedJournal, type Settlement, type SettlementDraft, type TaxEntryDraft,
} from "@flexy/ledger";
import { derivedUuid } from "./ids";
import { asDraft } from "./service";
import type { DocumentStore } from "./store";
import { reversingEntries, withFunctionalBases } from "./tax";
import { undoSettlementPostings } from "./tax-due";

/** Item kinds that exist only to be settled against one document: their journal is undone with their settlement. */
export const POSTED_ITEM_KINDS: readonly string[] = ["discount", "write_off", "deposit_applied"];

/** The settlements of an item that no release has undone. */
export function activeSettlements(all: readonly Settlement[]): Settlement[] {
  const released = new Set(all.flatMap((x) => (x.releasesSettlementId ? [x.releasesSettlementId] : [])));
  return all.filter((x) => !x.releasesSettlementId && !released.has(x.id));
}

/** The record that releases a settlement: the same pair with the amounts negated. */
export function releaseDraft(st: Settlement, date: IsoDate): SettlementDraft {
  return {
    id: derivedUuid(`release:${st.id}`), entityId: st.entityId, type: st.type, debitItemId: st.debitItemId, creditItemId: st.creditItemId,
    amount: -st.amount, functionalAmount: -st.functionalAmount, date: date > st.date ? date : st.date, releasesSettlementId: st.id,
  };
}

/** The seed of a discount settlement that a correction applied again, linked to its payment's settlement as it now stands. */
export function linkedDiscountSeed(paymentSettlementId: Id): string {
  return `linked-discount:${paymentSettlementId}`;
}

/**
 * The early-payment discounts recorded with a payment's settlement, still
 * active. record() derives both IDs from the money item and the
 * application's place in the request, so the link is exact, not a guess from
 * dates or amounts. A correction that applies the discount again derives its
 * new ID from the payment's settlement (linkedDiscountSeed), so the link
 * survives corrections.
 */
export async function linkedDiscounts(store: DocumentStore, st: Settlement): Promise<Settlement[]> {
  if (st.type !== "cash") return [];
  const out: Settlement[] = [];
  const again = await store.loadSettlement(derivedUuid(`settlement:${linkedDiscountSeed(st.id)}`));
  if (again?.type === "discount" && activeSettlements(await store.settlementsFor(again.debitItemId)).some((x) => x.id === again.id)) out.push(again);
  for (const moneyItemId of [st.debitItemId, st.creditItemId]) {
    const targetItemId = moneyItemId === st.debitItemId ? st.creditItemId : st.debitItemId;
    // The payment's applications are numbered from 0; it has at most as many as its item has settlements.
    const count = (await store.settlementsFor(moneyItemId)).length;
    for (let i = 0; i < count; i++) {
      if (derivedUuid(`settlement:${moneyItemId}:${i}`) !== st.id) continue;
      const discount = await store.loadSettlement(derivedUuid(`settlement:${moneyItemId}:${i}:discount`));
      if (!discount || discount.type !== "discount") continue;
      if (discount.debitItemId !== targetItemId && discount.creditItemId !== targetItemId) continue;
      const stillActive = activeSettlements(await store.settlementsFor(targetItemId)).some((x) => x.id === discount.id);
      if (stillActive) out.push(discount);
    }
  }
  return out;
}

/**
 * Reverses the journal that opened a released settlement's discount,
 * write-off or deposit-application item, and, for a write-off, the journal
 * that took back tax not yet due. `releasing` names every settlement the
 * request releases. Nothing is reversed while another settlement still uses
 * the item, or when the journal is already reversed, in the ledger or by
 * an earlier release in this request.
 *
 * The write-off's tax journal is found by the posting that opened the item,
 * not the settlement's: a correction may have applied the settlement again,
 * and its posting holds the document's own journal (review of #72).
 */
export async function undoPostedItem(
  store: DocumentStore, st: Settlement, date: IsoDate, journals: DraftJournal[], taxEntries: TaxEntryDraft[], releasing: ReadonlySet<Id>,
): Promise<void> {
  const pairItems = await store.openItems({ ids: [st.debitItemId, st.creditItemId] });
  const posted = pairItems.find((b) => POSTED_ITEM_KINDS.includes(b.item.kind ?? ""));
  if (!posted) return;
  const stillUsed = activeSettlements(await store.settlementsFor(posted.item.id)).some((x) => !releasing.has(x.id));
  if (stillUsed) return;
  const naming = await store.journalsNaming(posted.item.id);
  const opening = naming.find((j) => j.type !== "reversal" && j.type !== "settlement");
  if (!opening || naming.some((j) => j.reversesJournalId === opening.id)) return;
  // Two settlements on one such item, released together, reverse its journal once.
  if (journals.some((j) => j.reversesJournalId === opening.id)) return;
  journals.push(reversalDraft(opening, later(date, opening.effectiveDate)));

  // A write-off also reversed the written-off share of tax not yet due, in the same posting.
  if (st.type !== "write_off") return;
  const documentId = pairItems.find((b) => b.item.id !== posted.item.id)?.item.documentId;
  if (!documentId) return;
  // With their functional bases, so a row from before 0024 comes off at what it stood at (#36 M5).
  const entries = await withFunctionalBases(store, await store.setup(),
    (await store.taxEntriesFor(documentId)).filter((e) => e.journalId !== undefined && e.journalId !== st.taxJournalId));
  const seen = new Map<Id, PostedJournal | undefined>();
  for (const e of entries) if (!seen.has(e.journalId!)) seen.set(e.journalId!, await store.loadJournal(e.journalId!));
  for (const j of seen.values()) {
    if (!j || j.postingId !== opening.postingId || j.type === "reversal") continue;
    const own = entries.filter((e) => e.journalId === j.id);
    taxEntries.push(...reversingEntries(own.map(asDraft), journals.length, `release:${st.id}:cancel`).map((e) => ({ ...e, id: derivedUuid(e.id) })));
    journals.push(reversalDraft(j, later(date, j.effectiveDate)));
  }
}

/**
 * Everything releasing `settlements` posts and records: each release, the
 * reversal of its currency difference and tax, and the reversal of what a
 * discount, write-off or deposit application posted.
 */
export async function releaseAll(
  store: DocumentStore, settlements: readonly Settlement[], date: IsoDate | ((st: Settlement) => IsoDate), journals: DraftJournal[], taxEntries: TaxEntryDraft[],
): Promise<SettlementDraft[]> {
  const releasing = new Set(settlements.map((x) => x.id));
  const out: SettlementDraft[] = [];
  for (const st of settlements) {
    const on = typeof date === "function" ? date(st) : date;
    await undoSettlementPostings(store, st, on, journals, taxEntries);
    await undoPostedItem(store, st, on, journals, taxEntries, releasing);
    out.push(releaseDraft(st, on));
  }
  return out;
}

/** `settlements`, each followed by the active early-payment discounts recorded with it. */
export async function withLinkedDiscounts(store: DocumentStore, settlements: readonly Settlement[]): Promise<Settlement[]> {
  const out: Settlement[] = [];
  const have = new Set(settlements.map((x) => x.id));
  for (const st of settlements) {
    out.push(st);
    for (const d of await linkedDiscounts(store, st)) if (!have.has(d.id)) { have.add(d.id); out.push(d); }
  }
  return out;
}

function later(a: IsoDate, b: IsoDate): IsoDate {
  return a > b ? a : b;
}

/**
 * The first day, on or after `date`, that `principal` can post to in the
 * entity's base layer, with both the general ledger and `module` open:
 * `date` itself when its period is open. "A date in a closed period moves to
 * the first open day" (documents design, settlements). Soft-closed counts as
 * open only for a person holding the soft-close role, as in the engine.
 * Undefined when no period from `date` on is open.
 */
export function firstOpenDay(s: LedgerSetup, entityId: Id, date: IsoDate, module: string, principal: Principal): IsoDate | undefined {
  const entity = s.entity(entityId);
  if (!entity) return undefined;
  const layerId = s.baseLayerId();
  const status = (periodId: Id, m: string): PeriodStatus | undefined => (m === "gl"
    ? s.periodStatus(entityId, periodId, "gl", layerId)
    : s.periodStatuses(entityId, periodId, layerId).find((x) => x.module === m)?.status);
  const blocked = (st: PeriodStatus | undefined) => st === "closed" || st === "not_yet_open"
    || (st === "soft_closed" && (principal.kind === "ai_agent" || !principal.roles.includes("soft_close")));
  const periods = s.periods(entity.calendarId).filter((p) => p.kind === "normal" && p.end >= date).sort((a, b) => (a.start < b.start ? -1 : 1));
  for (const p of periods) {
    if (![...new Set([module, "gl"])].some((m) => blocked(status(p.id, m)))) return p.start > date ? p.start : date;
  }
  return undefined;
}
