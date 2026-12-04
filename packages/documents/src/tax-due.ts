// Tax due on payment (LED-15; engine design, "Tax on every line"; documents
// design, "Tax, returns and failures"; design review finding 12).
//
// Where the registration says tax falls due on payment, approval posts it to
// a tax-not-yet-due account. Each cash, netting or deposit settlement then
// moves the settled share to the tax account, as a tax entry dated on the
// settlement, so it joins the return for that date. A write-off reverses the
// unsettled share instead: that tax never falls due. Releasing a settlement
// reverses the move.

import {
  roundDiv, reversalDraft,
  type DraftJournal, type DraftLine, type Id, type IsoDate, type LedgerSetup, type Settlement, type SettlementType, type TaxEntry, type TaxEntryDraft,
} from "@flexy/ledger";
import { asDraft } from "./service";
import { derivedUuid } from "./ids";
import type { DocumentStore } from "./store";
import { reversingEntries, withFunctionalBases } from "./tax";
import type { Working } from "./payments";

/** Settlement types that make tax due: money, netting and deposits, not discounts, write-offs or credit notes. */
const MAKES_DUE: readonly SettlementType[] = ["cash", "netting", "deposit"];

interface Pending {
  componentId: Id;
  /** Signed as posted on the not-yet-due account. */
  tax: bigint;
  base: bigint;
  template: TaxEntry | TaxEntryDraft;
  notYetDueAccountId: Id;
  dueAccountId: Id;
}

/**
 * What is still not yet due on a document, per component and the account it
 * waits in, counting this request's entries too (on `journals`). The account
 * is the one each entry's line posted to: the registration's not-yet-due
 * account can change, and tax waiting in the old one still moves from there.
 */
async function pendingFor(store: DocumentStore, s: LedgerSetup, documentId: Id, extra: readonly TaxEntryDraft[], journals: readonly DraftJournal[]): Promise<Pending[]> {
  const all: (TaxEntry | TaxEntryDraft)[] = [...(await store.taxEntriesFor(documentId)), ...extra.filter((e) => e.documentId === documentId)];
  const out = new Map<string, Pending>();
  for (const e of all) {
    if (!e.notYetDue || !e.componentId || e.lineNo === undefined) continue;
    const c = s.taxCode(e.taxCode)?.components.find((x) => x.id === e.componentId);
    const waitsIn = "postingId" in e
      ? (e.journalId ? (await store.loadJournal(e.journalId))?.lines.find((l) => l.lineNo === e.lineNo)?.accountId : undefined)
      : (e.journal === undefined ? undefined : journals[e.journal]?.lines[e.lineNo - 1]?.accountId);
    if (!c || !waitsIn) continue;
    const k = `${e.taxCode}:${e.componentId}:${waitsIn}`;
    const p = out.get(k) ?? { componentId: e.componentId, tax: 0n, base: 0n, template: e, notYetDueAccountId: waitsIn, dueAccountId: c.accountId };
    p.tax += e.tax;
    p.base += e.base;
    out.set(k, p);
  }
  return [...out.values()].filter((p) => p.tax !== 0n);
}

/**
 * Moves the settled share of a document's not-yet-due tax to the tax
 * account, when `a` of the target item settles by money, netting or a
 * deposit. `openBefore` is what was open on the item just before. Adds the
 * journal and its entries, and returns the journal's index.
 */
export async function moveTaxDue(
  store: DocumentStore, s: LedgerSetup, target: Working, a: bigint, openBefore: bigint, type: SettlementType, date: IsoDate, seed: string,
  journals: DraftJournal[], taxEntries: TaxEntryDraft[],
): Promise<number | undefined> {
  if (!MAKES_DUE.includes(type) || !target.item.documentId) return undefined;
  return shareJournal(store, s, target.item.documentId, target.item.entityId, a, openBefore, date, seed, journals, taxEntries, "due");
}

/** A write-off of `a`: the unsettled share of not-yet-due tax is reversed, not made due. Returns that tax, to reduce the write-off. */
export async function cancelTaxDue(
  store: DocumentStore, s: LedgerSetup, target: Working, a: bigint, openBefore: bigint, date: IsoDate, seed: string,
  journals: DraftJournal[], taxEntries: TaxEntryDraft[], writeOffAccountId: Id,
): Promise<bigint> {
  if (!target.item.documentId) return 0n;
  const before = journals.length;
  const at = await shareJournal(store, s, target.item.documentId, target.item.entityId, a, openBefore, date, seed, journals, taxEntries, "cancel", writeOffAccountId);
  if (at === undefined) return 0n;
  // The cancelled tax is charged against the write-off account instead of the tax account.
  return journals.slice(before).flatMap((j) => j.lines).filter((l) => l.accountId === writeOffAccountId).reduce((t, l) => t + l.amount, 0n);
}

async function shareJournal(
  store: DocumentStore, s: LedgerSetup, documentId: Id, entityId: Id, a: bigint, openBefore: bigint, date: IsoDate, seed: string,
  journals: DraftJournal[], taxEntries: TaxEntryDraft[], mode: "due" | "cancel", writeOffAccountId?: Id,
): Promise<number | undefined> {
  const pending = await pendingFor(store, s, documentId, taxEntries, journals);
  if (!pending.length) return undefined;
  const whole = openBefore < 0n ? -openBefore : openBefore;
  if (whole === 0n) return undefined;
  const index = journals.length;
  const lines: DraftLine[] = [];
  const entries: TaxEntryDraft[] = [];
  // A component's tax may wait in two accounts, or under two codes with the same component ID: each share is an entry of its own.
  const idOf = (p: Pending, what: string) => derivedUuid(`${seed}:tax-due:${p.componentId}${pending.filter((x) => x.componentId === p.componentId).length > 1
    ? `:${p.template.taxCode}:${p.notYetDueAccountId}` : ""}:${what}`);
  for (const p of pending) {
    const tax = a >= whole ? p.tax : roundDiv(p.tax * a, whole);
    const base = a >= whole ? p.base : roundDiv(p.base * a, whole);
    if (tax === 0n) continue;
    const t = p.template;
    const common = {
      entityId, documentId, taxCode: t.taxCode, componentId: t.componentId, authority: t.authority, direction: t.direction, kind: t.kind,
      rate: t.rate, currency: t.currency, boxes: t.boxes, taxDate: date, journal: index,
    };
    // Clear the share from not-yet-due...
    lines.push({ accountId: p.notYetDueAccountId, amount: -tax, currency: t.currency, taxCode: t.taxCode, description: "Tax no longer pending" });
    entries.push({ ...common, id: idOf(p, "pending"), base: -base, tax: -tax, notYetDue: true, lineNo: lines.length });
    // ...and make it due, or, on a write-off, charge it against the write-off.
    if (mode === "due") {
      lines.push({ accountId: p.dueAccountId, amount: tax, currency: t.currency, taxCode: t.taxCode, description: "Tax due on payment" });
      entries.push({ ...common, id: idOf(p, "due"), base, tax, lineNo: lines.length,
        // Each payment's share is a base of its own; a return that also holds the document's
        // own entries for the code (a component due on the invoice) counts those instead.
        baseGroup: `due:${documentId}:${t.taxCode}:${seed}` });
    } else {
      lines.push({ accountId: writeOffAccountId!, amount: tax, currency: t.currency, description: "Tax that will never fall due" });
    }
  }
  if (!lines.length) return undefined;
  journals.push({ entityId, effectiveDate: date, description: mode === "due" ? "Tax due on payment" : "Tax reversed with the write-off", lines });
  taxEntries.push(...entries);
  return index;
}

/**
 * Reverses what a settlement posted, for a release: its currency difference
 * and any tax it made due, with reversing tax entries. Returns how much the
 * difference journal moved on `itemId`, for working balances.
 */
export async function undoSettlementPostings(
  store: DocumentStore, st: Settlement, date: IsoDate, journals: DraftJournal[], taxEntries: TaxEntryDraft[], itemId?: Id,
): Promise<bigint> {
  let moved = 0n;
  if (st.differenceJournalId) {
    const dj = await store.loadJournal(st.differenceJournalId);
    if (dj) {
      journals.push(reversalDraft(dj, laterOf(date, dj.effectiveDate)));
      for (const l of dj.lines) if (itemId && l.subledgerRecordId === itemId) moved += l.functionalAmount;
    }
  }
  if (st.taxJournalId) {
    const tj = await store.loadJournal(st.taxJournalId);
    if (tj) {
      const docs = new Set<Id>();
      for (const id of [st.debitItemId, st.creditItemId]) {
        const [b] = await store.openItems({ ids: [id] });
        if (b?.item.documentId) docs.add(b.item.documentId);
      }
      const own: TaxEntry[] = [];
      for (const d of docs) own.push(...(await store.taxEntriesFor(d)).filter((e) => e.journalId === tj.id));
      const withBases = await withFunctionalBases(store, await store.setup(), own);
      taxEntries.push(...reversingEntries(withBases.map(asDraft), journals.length, `release:${st.id}`).map((e) => ({ ...e, id: derivedUuid(e.id) })));
      journals.push(reversalDraft(tj, laterOf(date, tj.effectiveDate)));
    }
  }
  return moved;
}

function laterOf(...dates: IsoDate[]): IsoDate {
  return dates.reduce((a, b) => (b > a ? b : a));
}
