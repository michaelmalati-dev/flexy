// Changing a posted document (documents design, "Changing a posted
// document"; engine design, "Corrections"; LED-2). Nothing posted is edited.
// A correction is a reversal and a replacement sharing a correction ID, the
// new document version, and any settlement moves, in one commit.
//
//   Words (memo, reference, due date)  nothing posts; a new version
//   Coding (account, item, dimensions) both journals name the same item; payments stay applied
//   Amount                             same item; settlements stay up to the new amount,
//                                      newest give way first, the excess becomes a credit
//   Date                               same item; settlements are released and applied
//                                      again, so currency differences are worked out afresh
//   Party or currency                  a new item; every settlement is released, and the
//                                      money stays with the old party as a credit

import {
  convert, ownPartyProblems, reversalDraft,
  type DraftJournal, type DraftLine, type Id, type LedgerSetup, type OpenItem, type PostingRequest, type Settlement, type SettlementDraft, type TaxEntryDraft,
} from "@flexy/ledger";
import type { DocumentError, DocumentRecord, DocumentResult, DocumentVersion, SaveDraftRequest } from "./model";
import { DOCUMENT_TYPES } from "./model";
import { DEPOSIT_SUBLEDGERS, formatMinor, laterOf, pair, type Working } from "./payments";
import { asDraft, build, correctionIntent, postingPlan, type Plan } from "./service";
import { derivedUuid } from "./ids";
import { distanceOf, tripsAhead } from "./mileage";
import { reversingEntries, untaxedReversals, withFunctionalBases } from "./tax";
import { POSTED_ITEM_KINDS, linkedDiscountSeed, linkedDiscounts, undoPostedItem } from "./release";
import { moveTaxDue, undoSettlementPostings } from "./tax-due";
import type { DocumentStore } from "./store";

export type CorrectionKind = "words" | "coding" | "amount" | "date" | "party";

export type PreparedCorrection =
  | { result: DocumentResult }
  | {
    record: DocumentRecord;
    next: DocumentVersion;
    kind: CorrectionKind;
    /** What the engine commits. With no journals when nothing posts: only the new version is saved. */
    request: PostingRequest;
    lineMap: (journalLine: number) => number | undefined;
    releaseSentences: string[];
  };

const refused = (e: DocumentError): { result: DocumentResult } => ({ result: { status: "refused", errors: [e] } });

export async function prepareCorrection(
  store: DocumentStore, req: SaveDraftRequest, at: string,
): Promise<PreparedCorrection> {
  // Who asks comes first, as in every other command (CTL-6): an unknown principal isn't told about the document (review of #118).
  const s = await store.setup();
  if (!s.principal(req.principalId)) return refused({ code: "PRINCIPAL_UNKNOWN", message: "Unknown principal" });
  if (!req.documentId) return refused({ code: "DOCUMENT_UNKNOWN", message: "Name the document to correct", field: "documentId" });
  const record = await store.loadDocument(req.documentId);
  if (!record) return refused({ code: "DOCUMENT_UNKNOWN", message: "No such document", field: "documentId" });
  if (record.status !== "approved") return refused({ code: "NOT_APPROVED", message: `Only an approved document is corrected; this one is ${record.status}` });
  if (record.kind !== req.kind || record.direction !== req.direction) {
    return refused({ code: "DOCUMENT_CHANGED_TYPE", message: "A document keeps its type and direction" });
  }
  if (record.entityId !== req.header.entityId) {
    return refused({ code: "ENTITY_CHANGE", message: "A document can't move to another entity; void it and enter it again there", field: "entityId" });
  }
  if (req.expectedVersion !== record.currentVersion) {
    return refused({ code: "VERSION_STALE", message: "Someone changed this document since you opened it; reopen it to see their changes" });
  }
  const old = (await store.loadVersion(record.id, record.currentVersion))!;
  // Nobody changes a document of their own as an employee, whatever the change (CTL-4, DOC-15): a new receipt or
  // due date posts nothing, so the engine never sees it. The party before and after both count, and a claim
  // waits while nobody has recorded whether its employee signs in.
  const actor = s.principal(req.principalId);
  const claims = record.kind === "expense_claim";
  const parties = [old.header.partyId, req.header.partyId].flatMap((partyId) => (partyId === undefined ? [] : [{ partyId, claims }]));
  const own = ownPartyProblems(s, parties, actor ? [actor] : []);
  if (own.length) return { result: { status: "refused", errors: own } };
  // The issued version's addresses stay unless the correction names new ones (DOC-25), and a claim keeps
  // the mileage rate it was approved with for each trip date and unit (DOC-15).
  const built = build(s, req, { version: old, issued: true }, old);
  if (built.errors.length) return { result: { status: "refused", errors: built.errors } };
  // A trip is posted once it has happened (DOC-15).
  const ahead = tripsAhead(built.lines, at.slice(0, 10));
  if (ahead.length) return { result: { status: "refused", errors: ahead } };
  const next: DocumentVersion = {
    documentId: record.id, version: record.currentVersion + 1, header: built.header, lines: built.lines,
    subtotal: built.lines.reduce((t, l) => t + l.amount, 0n), savedBy: req.principalId, savedAt: at,
  };
  // A correction keeps the document on its side: an invoice corrected below zero is a credit note.
  const changesSide = () => {
    // The remedy is the opposite document in the same direction; expense claims have none.
    const opposite = record.kind === "credit_note" ? "invoice" : record.kind === "invoice" ? "credit_note" : undefined;
    const remedy = opposite ? DOCUMENT_TYPES[opposite][record.direction]?.label : undefined;
    const label = DOCUMENT_TYPES[record.kind][record.direction]?.label.toLowerCase() ?? "document";
    return refused({
      code: "TOTAL_CHANGES_SIDE",
      message: remedy
        ? `A correction can't take this ${label}'s total past zero; issue a ${remedy.toLowerCase()} for the difference instead`
        : `A correction can't take this ${label}'s total past zero; void it and enter the right document instead`,
      field: "lines",
    });
  };
  // A quote or purchase order posts nothing, but its total keeps the side approval holds it to (DOC-3, DOC-10, #97).
  if (record.kind === "quote" || record.kind === "order") {
    const plan = postingPlan(s, record, next);
    if ("errors" in plan && plan.errors.length > 0 && plan.errors.every((e) => e.code === "TOTAL_WRONG_SIGN")) return changesSide();
  }
  let kind = classify(old, next);
  const nothingPosts = kind === "words" || record.kind === "quote" || record.kind === "order";
  // A new due date re-ages the item: it reaches the open item in the same commit as the version.
  const dueDateOf = (item: OpenItem | undefined) =>
    (item && old.header.dueDate !== next.header.dueDate ? [{ itemId: item.id, dueDate: next.header.dueDate }] : undefined);
  if (nothingPosts) {
    const hasItem = record.kind !== "quote" && record.kind !== "order" && record.kind !== "cash" && record.kind !== "transfer";
    const current = hasItem ? await currentItem(store, record) : undefined;
    // No journal, and still one keyed commit: the new version is saved under the document's own
    // request key, so a retry of the same edit replays and a different edit is told the document changed.
    return {
      record, next, kind: "words", lineMap: () => undefined, releaseSentences: [],
      request: {
        mode: "post", key: `doc:${record.id}:${record.eventCount}:correct`, keyScope: "natural", returnAgentProposal: true, principalId: req.principalId,
        source: { type: `document.${record.kind}.${record.direction}`, id: record.id, version: next.version },
        module: moduleOf(record), intentHash: correctionIntent(req), journals: [],
        documentEvent: {
          documentId: record.id, expect: { status: "approved", version: record.currentVersion, eventCount: record.eventCount },
          status: "approved", version: { number: next.version, payload: next }, keepJournals: true,
          dueDates: dueDateOf(current?.item),
        },
      },
    };
  }

  const plan = postingPlan(s, record, next);
  // The approved version was on the right side, so a new total on the wrong side has crossed zero.
  if ("errors" in plan && plan.errors.length > 0 && plan.errors.every((e) => e.code === "TOTAL_WRONG_SIGN")) return changesSide();
  // Lines that come to nothing are refused as at approval, but told what the correction did (#97).
  const label = DOCUMENT_TYPES[record.kind][record.direction]?.label.toLowerCase() ?? "document";
  const toZero = (e: DocumentError): DocumentError => (e.code === "DOCUMENT_EMPTY" && next.lines.length > 0
    ? { code: "DOCUMENT_EMPTY", message: `The corrected total comes to zero; to cancel this ${label}, void it instead`, field: "lines" } : e);
  if ("errors" in plan) return { result: { status: "refused", errors: plan.errors.map(toZero) } };
  // The total is what the control account takes, tax included: a change of tax code or tax mode can
  // move it with the subtotal unchanged, and then settlements must give way as for any amount change.
  const newControl = plan.lines.filter((l) => l.subledgerRecordId).reduce((t, l) => t + l.amount, 0n);
  let oldControl = 0n;
  for (const id of record.journalIds) {
    for (const l of (await store.loadJournal(id))?.lines ?? []) if (l.subledgerRecordId) oldControl += l.txAmount;
  }
  if (oldControl !== 0n && newControl !== 0n && (newControl > 0n) !== (oldControl > 0n)) return changesSide();
  if (kind === "coding" && newControl !== oldControl) kind = "amount";
  if (record.kind === "cash" || record.kind === "transfer") return cashCorrection(store, record, next, kind, plan, req.principalId, correctionIntent(req));
  const oldBalance = await currentItem(store, record);
  if (!oldBalance) return refused({ code: "DOCUMENT_UNKNOWN", message: "This document has no open item to correct" });
  const oldItem = oldBalance.item;

  // The replacement names the same item unless the party or currency changes.
  const newItem: OpenItem | undefined = kind === "party" ? plan.openItems[0] : undefined;
  const replacement = plan.lines.map((l) => (l.subledgerRecordId ? { ...l, subledgerRecordId: newItem ? newItem.id : oldItem.id } : l));
  const date = next.header.documentDate;
  const journals: DraftJournal[] = [];
  const taxEntries: TaxEntryDraft[] = [];
  const priorEntries = await withFunctionalBases(store, s, await store.taxEntriesFor(record.id));
  for (const id of record.journalIds) {
    const j = await store.loadJournal(id);
    if (!j) continue;
    taxEntries.push(...reversingEntries(priorEntries.filter((e) => e.journalId === id).map(asDraft), journals.length, `${record.id}:${record.eventCount}:correct`)
      .map((e) => ({ ...e, id: derivedUuid(e.id) })));
    journals.push(reversalDraft(j));
  }
  taxEntries.push(...untaxedReversals(priorEntries, `${record.id}:${record.eventCount}:correct`));
  const replacementIndex = journals.length;
  taxEntries.push(...plan.taxEntries.map((e) => ({ ...e, journal: e.lineNo === undefined ? undefined : replacementIndex })));
  journals.push({ entityId: record.entityId, effectiveDate: date, description: plan.description, lines: replacement });

  // Working balances after the reversal and the replacement.
  const entity = s.entity(record.entityId)!;
  const target: Working = { item: oldItem, tx: oldBalance.open, functional: oldBalance.openFunctional };
  let oldFunctional = 0n;
  for (const id of record.journalIds) {
    for (const l of (await store.loadJournal(id))?.lines ?? []) {
      if (l.subledgerRecordId === oldItem.id) { target.tx -= l.txAmount; target.functional -= l.functionalAmount; oldFunctional += l.functionalAmount; }
    }
  }
  const control = replacement.find((l) => l.subledgerRecordId)!;
  const controlFunctional = functionalOf(s, control.amount, next.header.currency, entity.functionalCurrency, date);
  if (controlFunctional === undefined) return refused({ code: "RATE_MISSING", message: `No ${next.header.currency}→${entity.functionalCurrency} rate on or before ${date}` });
  if (!newItem) { target.tx += control.amount; target.functional += controlFunctional; }

  // Settlements on the old item, oldest first, and what gives way.
  const all = await store.settlementsFor(oldItem.id);
  const releasedIds = new Set(all.flatMap((x) => (x.releasesSettlementId ? [x.releasesSettlementId] : [])));
  const active = all.filter((x) => !x.releasesSettlementId && !releasedIds.has(x.id));
  const newOwed = control.amount < 0n ? -control.amount : control.amount;
  let toRelease: Settlement[] = [];
  const reapply: { st: Settlement; amount: bigint }[] = [];
  if (kind === "party") {
    toRelease = active;
  } else if (kind === "date" || ((kind === "amount" || kind === "coding") && priorEntries.some((e) => e.notYetDue))
    || (oldItem.currency !== entity.functionalCurrency && (kind === "amount" || (kind === "coding" && controlFunctional !== oldFunctional)))) {
    // A date change re-applies at the new rate; with tax due on payment, any change re-applies so the tax moves follow the new document.
    // A foreign amount change re-applies too: each currency difference was a share of the old amount's value, and
    // kept as it was it could leave rounding on an item the new amount closes (#64, CLS-11). So does a foreign
    // coding change whose replacement converts to another value, as when a rate was added for an earlier day.
    toRelease = active;
    let room = newOwed;
    for (const st of active) {
      const a = st.amount < room ? st.amount : room;
      if (a > 0n) reapply.push({ st, amount: a });
      room -= a;
    }
  } else if (kind === "amount") {
    let settled = active.reduce((t, x) => t + x.amount, 0n);
    for (const st of [...active].reverse()) {
      if (settled <= newOwed) break;
      toRelease.push(st);
      settled -= st.amount;
      const keep = newOwed - settled;
      if (keep > 0n) { reapply.push({ st, amount: keep < st.amount ? keep : st.amount }); settled += keep < st.amount ? keep : st.amount; }
    }
  }

  // Counterpart items (the money, discounts and credits), with their balances.
  const others = new Map<Id, Working>();
  const ids = [...new Set(toRelease.map((x) => (x.debitItemId === oldItem.id ? x.creditItemId : x.debitItemId)))];
  for (const b of ids.length ? await store.openItems({ ids }) : []) others.set(b.item.id, { item: b.item, tx: b.open, functional: b.openFunctional });

  const settlements: SettlementDraft[] = [];
  const releasedBy = new Map<Id, bigint>();
  for (const st of toRelease) {
    settlements.push({
      id: derivedUuid(`release:${st.id}`), entityId: st.entityId, type: st.type, debitItemId: st.debitItemId, creditItemId: st.creditItemId,
      amount: -st.amount, functionalAmount: -st.functionalAmount, date: laterOf(date, st.date), releasesSettlementId: st.id,
    });
    const other = others.get(st.debitItemId === oldItem.id ? st.creditItemId : st.debitItemId)!;
    // A release moves the amounts back onto both items.
    const [d, c] = st.debitItemId === oldItem.id ? [target, other] : [other, target];
    d.tx += st.amount; d.functional += st.functionalAmount;
    c.tx -= st.amount; c.functional -= st.functionalAmount;
    target.functional -= await undoSettlementPostings(store, st, date, journals, taxEntries, oldItem.id);
    // The reversal takes the difference off whichever item it posted to: the other one, when that was the
    // settlement's target, as for a credit note applied to an invoice (round 2 of #72).
    for (const l of st.differenceJournalId ? (await store.loadJournal(st.differenceJournalId))?.lines ?? [] : []) {
      if (l.subledgerRecordId === other.item.id) other.functional -= l.functionalAmount;
    }
    releasedBy.set(other.item.id, (releasedBy.get(other.item.id) ?? 0n) + st.amount);
  }
  // A discount, write-off or deposit application that gives way and isn't applied again is
  // reversed, not left as a credit on the control account (#36 M2). This runs before anything is
  // applied again: a write-off's tax goes back to not yet due first, so a payment applied again
  // takes its share of it (review of #72).
  const releasing = new Set(toRelease.map((x) => x.id));
  const undone = new Set<Id>();
  for (const st of toRelease) {
    if (reapply.some((r) => r.st.id === st.id)) continue;
    const other = others.get(st.debitItemId === oldItem.id ? st.creditItemId : st.debitItemId)!;
    if (!POSTED_ITEM_KINDS.includes(other.item.kind ?? "")) continue;
    await undoPostedItem(store, st, date, journals, taxEntries, releasing);
    undone.add(other.item.id);
  }

  // An early-payment discount stays linked to its payment when both are applied again: the
  // discount's new settlement takes an ID derived from the payment's new one, which release()
  // looks for. (A payment that keeps its settlement keeps its ID, and a seed from it could repeat.)
  const paymentOf = new Map<Id, Id>();
  for (const st of active) {
    if (st.type !== "cash") continue;
    for (const d of await linkedDiscounts(store, st)) paymentOf.set(d.id, st.id);
  }
  const appliedAs = new Map<Id, Id>();

  for (const [i, { st, amount }] of reapply.entries()) {
    const other = others.get(st.debitItemId === oldItem.id ? st.creditItemId : st.debitItemId)!;
    const openBefore = target.tx;
    const payment = appliedAs.get(paymentOf.get(st.id) ?? "");
    // A deposit paid on or before the document keeps its own rate, and the gap adjusts the
    // document's own income or expense line, as applyDeposit() posts it (decision 5): the line it
    // used before if the replacement still has it, otherwise the replacement's largest.
    let differenceAccountId: Id | undefined;
    const deposit = st.type === "deposit" && oldItem.currency !== entity.functionalCurrency ? await depositBehind(store, s, other.item.id) : undefined;
    if (deposit && deposit.openedOn <= oldItem.openedOn) {
      const was = st.differenceJournalId ? (await store.loadJournal(st.differenceJournalId))?.lines.find((l) => l.subledgerRecordId === undefined)?.accountId : undefined;
      const lines = incomeOrExpenseLines(s, replacement);
      differenceAccountId = lines.find((l) => l.accountId === was)?.accountId ?? lines[0]?.accountId;
      if (!differenceAccountId) return refused({ code: "ACCOUNT_REQUIRED", message: "The document has no income or expense line for the deposit's rate to adjust", field: "lines" });
    }
    // A date correction leaves the item's own date as it was, and a settlement can't be dated before either item.
    const r = pair(s, target, other, amount, st.type, laterOf(date, other.item.openedOn, oldItem.openedOn),
      payment ? linkedDiscountSeed(payment) : `correction:${record.id}:${record.eventCount}:${i}`, journals, differenceAccountId);
    if ("error" in r) return { result: { status: "refused", errors: [r.error] } };
    appliedAs.set(st.id, r.settlement.id);
    r.settlement.taxJournal = await moveTaxDue(store, s, target, amount, openBefore, st.type, r.settlement.date, r.settlement.id, journals, taxEntries);
    settlements.push(r.settlement);
    releasedBy.set(other.item.id, (releasedBy.get(other.item.id) ?? 0n) - amount);
  }

  const party = s.party(oldItem.partyId)?.name ?? "the party";
  const releaseSentences = [...releasedBy].filter(([, a]) => a > 0n).map(([id, a]) => {
    const it = others.get(id)!.item;
    const what = it.kind === "discount" ? "the discount" : it.kind === "write_off" ? "the write-off" : `the ${it.openedOn} ${(it.kind ?? "payment").replaceAll("_", " ")}`;
    // Only what gave way in full is reversed. A part that is kept leaves the rest as a credit on the control account.
    const becomes = !undone.has(id) ? `becomes a credit with ${party}`
      : it.kind === "deposit_applied" ? "goes back to the deposit" : "is released";
    return `${formatMinor(a, s.currency(it.currency)?.minorScale ?? 2)} ${it.currency} of ${what} ${becomes}.`;
  });
  if (kind !== "party") {
    const owes = target.tx < 0n ? -target.tx : target.tx;
    releaseSentences.push(owes === 0n ? `Nothing will be left open on ${record.number}.` : `${formatMinor(owes, s.currency(next.header.currency)?.minorScale ?? 2)} ${next.header.currency} will be left open on ${record.number}.`);
  }

  const type = DOCUMENT_TYPES[record.kind][record.direction]!;
  const request: PostingRequest = {
    mode: "post", key: `doc:${record.id}:${record.eventCount}:correct`, keyScope: "natural", returnAgentProposal: true, principalId: req.principalId,
    source: { type: `document.${record.kind}.${record.direction}`, id: record.id, version: next.version },
    module: record.direction === "sales" ? "receivables" : "payables",
    correctionId: derivedUuid(`correction:${record.id}:${record.eventCount}`), intentHash: correctionIntent(req),
    journals, settlements, taxEntries,
    documentEvent: {
      documentId: record.id, expect: { status: "approved", version: record.currentVersion, eventCount: record.eventCount },
      status: "approved", number: { key: type.prefix, prefix: type.prefix }, openItems: newItem ? [newItem] : [],
      version: { number: next.version, payload: next }, documentJournals: [replacementIndex],
      // A new item (party or currency change) is opened with the new due date already.
      dueDates: newItem ? undefined : dueDateOf(oldItem),
    },
  };
  // Engine line numbers count within each journal; only the replacement's map to document lines.
  return { record, next, kind, request, lineMap: plan.lineMap, releaseSentences };
}

/**
 * The item the document stands on now: the one its current journals name, as
 * in `settlementState`. Not the last one listed: stores list a document's
 * items in different orders, and an item that an unapprove or a change of
 * party closed is still listed.
 */
async function currentItem(store: DocumentStore, record: DocumentRecord) {
  const named = new Set<Id>();
  for (const id of record.journalIds) {
    for (const l of (await store.loadJournal(id))?.lines ?? []) if (l.subledgerRecordId) named.add(l.subledgerRecordId);
  }
  return (await store.openItemsFor(record.id)).find((i) => named.has(i.item.id));
}

function moduleOf(r: DocumentRecord): string {
  return r.kind === "cash" || r.kind === "transfer" ? "bank" : r.direction === "sales" ? "receivables" : "payables";
}

/** Spend money, receive money and transfers have no open item: a reversal and a replacement, nothing to settle. */
async function cashCorrection(
  store: DocumentStore, record: DocumentRecord, next: DocumentVersion, kind: CorrectionKind, plan: Plan, principalId: Id, intent: string,
): Promise<PreparedCorrection> {
  const journals: DraftJournal[] = [];
  const taxEntries: TaxEntryDraft[] = [];
  const prior = await withFunctionalBases(store, await store.setup(), await store.taxEntriesFor(record.id));
  for (const id of record.journalIds) {
    const j = await store.loadJournal(id);
    if (!j) continue;
    taxEntries.push(...reversingEntries(prior.filter((e) => e.journalId === id).map(asDraft), journals.length, `${record.id}:${record.eventCount}:correct`)
      .map((e) => ({ ...e, id: derivedUuid(e.id) })));
    journals.push(reversalDraft(j));
  }
  taxEntries.push(...untaxedReversals(prior, `${record.id}:${record.eventCount}:correct`));
  const replacementIndex = journals.length;
  journals.push({ entityId: record.entityId, effectiveDate: next.header.documentDate, description: plan.description, lines: plan.lines });
  taxEntries.push(...plan.taxEntries.map((e) => ({ ...e, journal: e.lineNo === undefined ? undefined : replacementIndex })));
  const type = DOCUMENT_TYPES[record.kind][record.direction]!;
  return {
    record, next, kind, lineMap: plan.lineMap, releaseSentences: [],
    request: {
      mode: "post", key: `doc:${record.id}:${record.eventCount}:correct`, keyScope: "natural", returnAgentProposal: true, principalId,
      source: { type: `document.${record.kind}.${record.direction}`, id: record.id, version: next.version },
      module: "bank", correctionId: derivedUuid(`correction:${record.id}:${record.eventCount}`), intentHash: intent, journals, taxEntries,
      documentEvent: {
        documentId: record.id, expect: { status: "approved", version: record.currentVersion, eventCount: record.eventCount },
        status: "approved", number: { key: type.prefix, prefix: type.prefix }, version: { number: next.version, payload: next },
        documentJournals: [replacementIndex],
      },
      // The replacement pays its party straight from the bank, as spend money does at approval: while the party is
      // on payment hold the correction waits, even one that only recodes (CTL-7; review of #129, B2).
      paysParties: record.kind === "cash" && record.direction === "purchase" && next.header.partyId ? [next.header.partyId] : undefined,
    },
  };
}

/**
 * Which of the four kinds of change this is; the strongest wins. Anything the
 * posting is built from (lines, tax codes, tax mode, bank accounts, amounts)
 * is at least coding; a change of total is settled by the caller.
 */
function classify(old: DocumentVersion, next: DocumentVersion): CorrectionKind {
  const a = old.header, b = next.header;
  if (a.partyId !== b.partyId || a.currency !== b.currency) return "party";
  if (a.documentDate !== b.documentDate) return "date";
  if (old.subtotal !== next.subtotal) return "amount";
  const coding = (v: DocumentVersion) => JSON.stringify([
    v.header.taxMode, v.header.bankAccountId, v.header.toBankAccountId, v.header.amount, v.header.toAmount,
    // A mileage line posts its distance and unit too (REP-4).
    v.lines.map((l) => [l.accountId, l.itemId, l.amount, l.taxCode, l.dimensions, l.mileage ? [distanceOf(l.quantity), l.mileage.unit] : null]),
  ], (_, x) => (typeof x === "bigint" ? String(x) : x));
  return coding(old) === coding(next) ? "words" : "coding";
}

/** The deposit or advance an applied item came from: the item its opening journal closes on a deposit account. */
async function depositBehind(store: DocumentStore, s: LedgerSetup, appliedItemId: Id): Promise<OpenItem | undefined> {
  const opening = (await store.journalsNaming(appliedItemId)).find((j) => j.type !== "reversal" && j.type !== "settlement");
  const line = opening?.lines.find((l) => l.subledgerRecordId !== undefined && l.subledgerRecordId !== appliedItemId
    && DEPOSIT_SUBLEDGERS.includes(s.account(l.accountId)?.controlSubledger as never));
  return line ? (await store.openItems({ ids: [line.subledgerRecordId!] }))[0]?.item : undefined;
}

/** A replacement's income and expense lines, largest first. */
function incomeOrExpenseLines(s: LedgerSetup, lines: readonly DraftLine[]): DraftLine[] {
  const size = (l: DraftLine) => (l.amount < 0n ? -l.amount : l.amount);
  return lines.filter((l) => {
    const a = s.account(l.accountId);
    return !l.subledgerRecordId && a !== undefined && !a.controlSubledger && (a.type === "revenue" || a.type === "expense");
  }).sort((x, y) => (size(y) > size(x) ? 1 : size(y) < size(x) ? -1 : 0));
}

function functionalOf(s: LedgerSetup, amount: bigint, currency: string, fc: string, date: string): bigint | undefined {
  if (currency === fc) return amount;
  const r = s.rate(currency, fc, date);
  const from = s.currency(currency)?.minorScale ?? 2;
  const to = s.currency(fc)?.minorScale ?? 2;
  return r ? convert(amount, from, r.rate, to) : undefined;
}

