// Expense claims (DOC-15). An employee's out-of-pocket spending and mileage,
// with receipts, routed for approval like any document (CTL-4), posted to the
// employee claims account as a payable to the employee, and repaid through
// the payment path. Whatever a bill supports, a claim supports the same way.

import { describe, expect, it } from "vitest";
import { CommandEngine, checkInvariants, trialBalance, type CommandResult, type PostingRequest, type PostingResult, type SetupCommand } from "@flexy/ledger";
import { DocumentService, type DocumentResult, type DraftLineInput, type MoneyRequest, type MoneyResult, type SaveDraftRequest } from "../src";
import { A, BOT, CONTROLLER, DEC, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, ADVANCES, ANN, AP, BOTH, CLAIMS, CONSULT, FX, PAPERCO, RECEIPTS_TRANSIT, WIDGET, world } from "./world";

/** Ann signs in as p-ann and holds the approval role, so only the employee rule can stop her. Bob has no login. */
const ANN_LOGIN = "p-ann";
const BOB = "party-bob";
/** The day the claims are approved, and the commands run: every trip below is on or before it. */
const NOW = "2026-12-31T20:00:00.000Z";
const LODGING = "acct-6420", FARES = "acct-6430", MILEAGE = "acct-6410", VAT_IN = "acct-1500";

const HOTEL: DraftLineInput = { accountId: LODGING, description: "Hotel, two nights", quantity: "2", unitPrice: "119.99", taxCode: "VAT20", receipt: "att-hotel-0412" };
const TAXI: DraftLineInput = { accountId: FARES, description: "Taxi to the airport", quantity: "1", unitPrice: "23.45", receipt: "att-taxi-0413" };
/** The distance is the line's quantity; the rate comes from the entity's mileage rates on the trip date. */
const DRIVE: DraftLineInput = { accountId: MILEAGE, description: "Client visit", quantity: "123.4", mileage: { unit: "mi", tripDate: "2026-12-10" } };

type World = Awaited<ReturnType<typeof claims>>;

async function claims() {
  const w = await world();
  // The claims' own clock: mileage rates are dated against it, and a trip can't be approved before it happens.
  const commands = new CommandEngine(w.store, { now: () => NOW });
  const service = new DocumentService(w.docs, w.engine, { now: () => NOW });
  let n = 0;
  const cmd = (command: SetupCommand, principalId = MICHAEL) => commands.execute({ key: `claims-${n++}`, principalId, command });
  const must = async (command: SetupCommand) => {
    const r = await cmd(command);
    if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`);
  };
  await must({ type: "principal.create", principal: { id: ANN_LOGIN, kind: "person", name: "Ann Lee", roles: ["approve_journals"] } });
  const account = (id: string, code: string, name: string, type: "expense" | "asset" = "expense") =>
    must({ type: "account.create", account: { id, code, name, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await account(LODGING, "6420", "Lodging");
  await account(FARES, "6430", "Fares");
  await account(MILEAGE, "6410", "Mileage");
  await account(VAT_IN, "1500", "VAT recoverable", "asset");
  await must({ type: "party.update", partyId: ANN, changes: { roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, principalId: ANN_LOGIN }] } });
  await must({ type: "party.create", party: { id: BOB, name: "Bob Ray", roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, noSignIn: true }] } });
  await must({ type: "taxCode.create", code: "VAT20", name: "VAT 20%", kind: "taxable", components: [
    { id: "vat", name: "VAT", authority: "HMRC", accountId: VAT_IN, rates: [{ from: "2020-01-01", rate: "0.20" }] }] });
  await must({ type: "taxCode.create", code: "HALF", name: "Tax, half recoverable", kind: "taxable", components: [
    { id: "half", name: "Tax", authority: "State", accountId: VAT_IN, recoverable: "0.5", rates: [{ from: "2020-01-01", rate: "0.10" }] }] });
  // The rate changes mid-month: 0.655 a mile until the 14th, 0.70 from the 15th.
  await must({ type: "mileageRate.add", rate: { entityId: US, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01" } });
  await must({ type: "mileageRate.add", rate: { entityId: US, unit: "mi", currency: "USD", rate: "0.70", from: "2026-12-15" } });
  const claim = (lines: DraftLineInput[], header: Partial<SaveDraftRequest["header"]> = {}, principalId = MICHAEL) => service.saveDraft({
    kind: "expense_claim", direction: "purchase", principalId, header: { entityId: US, partyId: ANN, documentDate: "2026-12-18", ...header }, lines,
  });
  const itemOf = async (documentId: string) => (await w.docs.openItemsFor(documentId))[0]!.item.id;
  const pay = (key: string, amount: string, itemId: string, extra: Partial<MoneyRequest> = {}) => w.payments.record({
    key, principalId: MICHAEL, entityId: US, partyId: ANN, role: "employee", direction: "out", date: "2026-12-22", currency: "USD", amount,
    via: { accountId: A.cash }, applications: [{ itemId, amount }], ...extra,
  });
  /** A correction of a claim of Ann's, dated the 18th, as `principalId` makes it. */
  const correct = (documentId: string, version: number, lines: DraftLineInput[], principalId = CONTROLLER, header: Partial<SaveDraftRequest["header"]> = {}) => service.correct({
    documentId, expectedVersion: version, kind: "expense_claim", direction: "purchase", principalId,
    header: { entityId: US, partyId: ANN, documentDate: "2026-12-18", ...header }, lines,
  });
  return { ...w, service, cmd, must, claim, itemOf, pay, correct };
}

function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(`expected saved, got ${show(r)}`);
  return r;
}
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
}
function codes(r: DocumentResult | MoneyResult | PostingResult | CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function show(x: unknown): string {
  return JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
}
/** Net debit (positive) or credit (negative) on an account, in home currency. */
function net(w: World, accountId: string, entity = US): bigint {
  const r = trialBalance(w.store, { entityIds: [entity] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
function journalLines(w: World, journalId: string): [string, bigint][] {
  return w.store.journal(journalId)!.lines.map((l): [string, bigint] => [l.accountId, l.functionalAmount]);
}
/** The claims account equals the open home-currency value of its items, in each entity (CLS-11). */
function tiesOut(w: World): void {
  for (const entity of [US, UK]) {
    const items = w.store.allOpenItems().filter((i) => i.controlAccountId === CLAIMS && i.entityId === entity);
    const open = items.reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
    expect([entity, open]).toEqual([entity, net(w, CLAIMS, entity)]);
    // No item ever passes zero: a claim stays owed or paid, and money paid stays on its own side.
    for (const i of items) {
      const b = w.store.itemBalance(i.id).tx;
      expect(b === 0n || (b > 0n) === (w.store.itemOpening(i.id) > 0n)).toBe(true);
    }
  }
  expect(checkInvariants(w.store)).toEqual([]);
}

describe("a claim posts to the employee claims account, to the cent (DOC-15)", () => {
  it("posts two expense lines, one with recoverable tax, and a mileage line, and opens one payable to the employee", async () => {
    const w = await claims();
    const d = saved(await w.claim([HOTEL, TAXI, DRIVE]));
    expect(d.current.lines.map((l) => [l.quantity, l.unitPrice, l.amount, l.receipt ?? null])).toEqual([
      ["2", "119.99", 23998n, "att-hotel-0412"],
      ["1", "23.45", 2345n, "att-taxi-0413"],
      // 123.4 mi at 0.655 is 80.827: worked exactly, rounded once.
      ["123.4", "0.655", 8083n, null],
    ]);
    expect(d.current.lines[2]).toMatchObject({ mileage: { unit: "mi", tripDate: "2026-12-10" }, sources: { unitPrice: "mileage_rate" } });
    expect(d.current.subtotal).toBe(34426n);

    const a = saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    expect(a.record).toMatchObject({ status: "approved", number: "EXP-000001" });
    const j = w.store.journal(a.record.journalIds[0]!)!;
    expect(j.module).toBe("payables");
    // 239.98 + 48.00 VAT + 23.45 + 80.83 = 392.26 owed to Ann.
    expect(journalLines(w, j.id)).toEqual([[CLAIMS, -39226n], [LODGING, 23998n], [FARES, 2345n], [MILEAGE, 8083n], [VAT_IN, 4800n]]);
    expect(j.lines[0]).toMatchObject({ partyId: ANN, subledgerKind: "employee_claims" });
    // The distance is the mileage line's quantity, in its unit (REP-4).
    expect(j.lines.map((l) => [l.quantity ?? null, l.quantityScale ?? null, l.unit ?? null])).toEqual([
      [null, null, null], [null, null, null], [null, null, null], [12340n, 2, "mi"], [null, null, null],
    ]);
    const items = await w.docs.openItemsFor(d.documentId);
    expect(items.map((i) => [i.item.subledger, i.item.partyId, i.item.controlAccountId, i.item.dueDate, i.original, i.open])).toEqual([
      ["employee_claims", ANN, CLAIMS, "2027-01-01", -39226n, -39226n],
    ]);
    expect((await w.docs.taxEntriesFor(d.documentId)).map((e) => [e.taxCode, e.base, e.tax])).toEqual([["VAT20", 23998n, 4800n]]);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("unpaid");
    tiesOut(w);
  });

  it("adds tax nobody can recover to the cost of its line, as a bill does", async () => {
    const w = await claims();
    const d = saved(await w.claim([{ accountId: LODGING, description: "Conference hotel", quantity: "1", unitPrice: "300.00", taxCode: "HALF" }]));
    const a = saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    // 10% of 300.00 is 30.00: 15.00 is recovered, 15.00 joins the hotel's cost.
    expect(journalLines(w, a.record.journalIds[0]!)).toEqual([[CLAIMS, -33000n], [LODGING, 31500n], [VAT_IN, 1500n]]);
  });

  it("prices each mileage line at the rate in force on its own trip date, when the rate changed mid-month", async () => {
    const w = await claims();
    const trip = (quantity: string, tripDate: string): DraftLineInput => ({ accountId: MILEAGE, description: `Trip on ${tripDate}`, quantity, mileage: { unit: "mi", tripDate } });
    const d = saved(await w.claim([trip("100", "2026-12-14"), trip("100", "2026-12-15"), trip("10.25", "2026-12-14"), trip("10.25", "2026-12-31")], { documentDate: "2026-12-31" }));
    // 10.25 mi is 6.71375 at the old rate and 7.175 at the new: rounded once, half away from zero.
    expect(d.current.lines.map((l) => [l.unitPrice, l.amount])).toEqual([["0.655", 6550n], ["0.7", 7000n], ["0.655", 671n], ["0.7", 718n]]);
    const a = saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    const j = w.store.journal(a.record.journalIds[0]!)!;
    expect(j.lines.map((l) => [l.functionalAmount, l.quantity ?? null, l.unit ?? null])).toEqual([
      [-14939n, null, null], [6550n, 10000n, "mi"], [7000n, 10000n, "mi"], [671n, 1025n, "mi"], [718n, 1025n, "mi"],
    ]);
  });

  it("refuses a mileage line on a date, unit, currency or entity with no rate, naming the line", async () => {
    const w = await claims();
    const refusal = async (line: DraftLineInput, header: Partial<SaveDraftRequest["header"]> = {}) => {
      const r = await w.claim([TAXI, line], header);
      return r.status === "refused" ? r.errors.map((e) => [e.code, e.line]) : r.status;
    };
    expect(await refusal({ ...DRIVE, mileage: { unit: "mi", tripDate: "2025-12-31" } })).toEqual([["MILEAGE_RATE_MISSING", 2]]);
    expect(await refusal({ ...DRIVE, mileage: { unit: "km", tripDate: "2026-12-10" } })).toEqual([["MILEAGE_RATE_MISSING", 2]]);
    expect(await refusal(DRIVE, { currency: "EUR" })).toEqual([["MILEAGE_RATE_MISSING", 2]]);
    expect(await refusal(DRIVE, { entityId: UK })).toEqual([["MILEAGE_RATE_MISSING", 2]]);
    const r = await w.claim([DRIVE], { entityId: UK });
    expect(r.status === "refused" && r.errors.map((e) => [e.message, e.field])).toEqual([
      ["UK Ltd has no mileage rate per mi in GBP on 2026-12-10; add one to its mileage rates", "mileage"],
    ]);
    expect(w.store.allJournals()).toHaveLength(0);
  });

  it("posts a claim only to employee claims, and nothing else there, even for a role saved before that rule", async () => {
    const w = await claims();
    // Written straight to the store, as roles saved before party setup checked this would be.
    w.store.addParty({ id: "party-old", name: "Old Hand", roles: [{ role: "employee", controlAccountId: AP, termsDays: 0 }], archived: false, version: 1 });
    w.store.addParty({ id: "party-odd", name: "Odd Supplier", roles: [{ role: "supplier", controlAccountId: CLAIMS, termsDays: 0 }], archived: false, version: 1 });
    const claim = saved(await w.claim([TAXI], { partyId: "party-old" }));
    const bill = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId: "party-odd", documentDate: "2026-12-03" } }));
    for (const id of [claim.documentId, bill.documentId]) {
      const r = await w.service.approve(id, 1, CONTROLLER);
      expect(r.status === "refused" && r.errors.map((e) => [e.code, e.field])).toEqual([["CONTROL_ACCOUNT_INVALID", "partyId"]]);
    }
    expect(w.store.allJournals()).toHaveLength(0);
  });

  it("refuses a mileage line it can't price, and a receipt that isn't a reference", async () => {
    const w = await claims();
    const refusal = async (line: DraftLineInput) => {
      const r = await w.claim([line]);
      return r.status === "refused" ? r.errors.map((e) => [e.code, e.field]) : r.status;
    };
    expect(await refusal({ ...DRIVE, mileage: { unit: "miles" as never, tripDate: "2026-12-10" } })).toEqual([["MILEAGE_INVALID", "mileage.unit"]]);
    expect(await refusal({ ...DRIVE, mileage: { unit: "mi", tripDate: "2026-12-32" } })).toEqual([["MILEAGE_INVALID", "mileage.tripDate"]]);
    expect(await refusal({ ...DRIVE, mileage: { unit: "mi" } as never })).toEqual([["MILEAGE_INVALID", "mileage.tripDate"]]);
    expect(await refusal({ ...DRIVE, quantity: undefined })).toEqual([["MILEAGE_INVALID", "quantity"]]);
    expect(await refusal({ ...DRIVE, quantity: "12.345" })).toEqual([["MILEAGE_INVALID", "quantity"]]);
    expect(await refusal({ ...DRIVE, unitPrice: "0.80" })).toEqual([["MILEAGE_INVALID", "unitPrice"]]);
    expect(await refusal({ ...DRIVE, itemId: WIDGET })).toEqual([["MILEAGE_INVALID", "itemId"]]);
    for (const receipt of ["   ", "att\u0000x", "att\nx", "x".repeat(501)]) expect(await refusal({ ...TAXI, receipt })).toEqual([["RECEIPT_INVALID", "receipt"]]);
    // A blank receipt is no receipt.
    expect(saved(await w.claim([{ ...TAXI, receipt: "" }])).current.lines[0]!.receipt).toBeUndefined();
    // Only a claim has mileage lines and receipts.
    const bill = await w.draft("invoice", "purchase", { lines: [TAXI, DRIVE] });
    expect(bill.status === "refused" && bill.errors.map((e) => [e.code, e.line, e.field])).toEqual([["RECEIPT_INVALID", 1, "receipt"], ["MILEAGE_INVALID", 2, "mileage"]]);
  });
});

describe("the employee can't approve their own claim (CTL-4)", () => {
  it("refuses Ann's own approval, release, payment and void, though she holds the approval role", async () => {
    const w = await claims();
    const d = saved(await w.claim([HOTEL, TAXI, DRIVE]));
    expect(codes(await w.service.approve(d.documentId, 1, ANN_LOGIN))).toEqual(["SELF_APPROVAL"]);
    expect(w.store.allJournals()).toHaveLength(0);
    expect((await w.docs.loadDocument(d.documentId))!.status).toBe("draft");

    // An AI agent's approval waits as a proposal: Ann can't release it, the controller can.
    const p = await w.service.approve(d.documentId, 1, BOT);
    if (p.status !== "proposed") throw new Error(show(p));
    expect(codes(await w.engine.approve(p.proposalId, ANN_LOGIN))).toEqual(["SELF_APPROVAL"]);
    const released = await w.engine.approve(p.proposalId, CONTROLLER);
    expect(released.status === "posted" && released.number).toBe("EXP-000001");

    // Nor can she pay the claim to herself, or void it.
    const item = await w.itemOf(d.documentId);
    expect(codes(await w.pay("own-pay", "392.26", item, { principalId: ANN_LOGIN }))).toEqual(["SELF_APPROVAL"]);
    expect(codes(await w.service.void(d.documentId, 1, ANN_LOGIN))).toEqual(["SELF_APPROVAL"]);
    expect((await w.docs.loadDocument(d.documentId))!.status).toBe("approved");
    expect(w.store.allJournals()).toHaveLength(1);

    // She drafts and submits her own claims; someone else approves them.
    const mine = saved(await w.claim([TAXI], {}, ANN_LOGIN));
    expect(saved(await w.service.submit(mine.documentId, 1)).record.status).toBe("submitted");
    expect(saved(await w.service.approve(mine.documentId, 1, MICHAEL)).record.number).toBe("EXP-000002");
  });
});

describe("unapprove, void and corrections, as for bills (DOC-3)", () => {
  it("unapproves and voids cleanly: every account, distance and tax entry back to nil, the number kept", async () => {
    const w = await claims();
    const d = saved(await w.claim([HOTEL, TAXI, DRIVE]));
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    const nets = () => [CLAIMS, LODGING, FARES, MILEAGE, VAT_IN].map((a) => net(w, a));
    const miles = () => w.store.balanceRows().filter((r) => r.accountId === MILEAGE && r.unit === "mi").reduce((t, r) => t + r.quantity, 0n);
    expect(miles()).toBe(12340n);

    const u = saved(await w.service.unapprove(d.documentId, 1, CONTROLLER));
    expect(u.record).toMatchObject({ status: "draft", number: "EXP-000001", eventCount: 2 });
    expect([nets(), miles()]).toEqual([[0n, 0n, 0n, 0n, 0n], 0n]);
    expect((await w.docs.openItemsFor(d.documentId)).map((i) => [i.original, i.open])).toEqual([[-39226n, 0n]]);
    const entries = await w.docs.taxEntriesFor(d.documentId);
    expect([entries.reduce((t, e) => t + e.base, 0n), entries.reduce((t, e) => t + e.tax, 0n)]).toEqual([0n, 0n]);

    expect(saved(await w.service.approve(d.documentId, 1, CONTROLLER)).record).toMatchObject({ status: "approved", number: "EXP-000001", eventCount: 3 });
    expect(saved(await w.service.void(d.documentId, 1, CONTROLLER)).record).toMatchObject({ status: "voided", number: "EXP-000001", eventCount: 4 });
    expect([nets(), miles()]).toEqual([[0n, 0n, 0n, 0n, 0n], 0n]);
    expect(w.store.allJournals().map((j) => j.type)).toEqual(["standard", "reversal", "standard", "reversal"]);
    tiesOut(w);
  });

  it("corrects a part-paid claim: the payment stays applied, and a new receipt posts nothing", async () => {
    const w = await claims();
    const d = saved(await w.claim([HOTEL, TAXI, DRIVE]));
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    posted(await w.pay("part", "200.00", await w.itemOf(d.documentId)));
    const correct = (version: number, lines: DraftLineInput[]) => w.service.correct({
      documentId: d.documentId, expectedVersion: version, kind: "expense_claim", direction: "purchase", principalId: CONTROLLER,
      header: { entityId: US, partyId: ANN, documentDate: "2026-12-18" }, lines,
    });
    // One night, not two: 119.99 and 24.00 VAT, so 248.27 in all. The 200.00 stays applied and 48.27 is left.
    expect(saved(await correct(1, [{ ...HOTEL, quantity: "1" }, TAXI, DRIVE])).version).toBe(2);
    expect(net(w, CLAIMS)).toBe(-4827n);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("part_paid");
    const journals = w.store.allJournals().length;
    const r = saved(await correct(2, [{ ...HOTEL, quantity: "1", receipt: "att-hotel-0412-v2" }, TAXI, DRIVE]));
    expect([r.version, r.current.lines[0]!.receipt, w.store.allJournals().length]).toEqual([3, "att-hotel-0412-v2", journals]);
    tiesOut(w);
  });
});

describe("a rate added later never changes a claim (DOC-15)", () => {
  it("leaves a posted claim, and a correction of it, at the rate it was approved with; a draft takes a new rate when saved again", async () => {
    const w = await claims();
    const late: DraftLineInput = { ...DRIVE, mileage: { unit: "mi", tripDate: "2026-12-20" } };
    const first = saved(await w.claim([late]));
    saved(await w.service.approve(first.documentId, 1, CONTROLLER));
    const waiting = saved(await w.claim([late]));
    // 123.4 mi at 0.70 is 86.38.
    expect([first.current.lines[0]!.amount, waiting.current.lines[0]!.amount]).toEqual([8638n, 8638n]);

    await w.must({ type: "mileageRate.add", rate: { entityId: US, unit: "mi", currency: "USD", rate: "0.72", from: "2026-12-16" } });
    expect(net(w, MILEAGE)).toBe(8638n);
    // A correction that leaves the trip alone keeps the claim's rate, so a new memo posts nothing.
    const journals = w.store.allJournals().length;
    const memo = saved(await w.service.correct({
      documentId: first.documentId, expectedVersion: 1, kind: "expense_claim", direction: "purchase", principalId: CONTROLLER,
      header: { entityId: US, partyId: ANN, documentDate: "2026-12-18", memo: "Visit report attached" }, lines: [late],
    }));
    expect([memo.current.lines[0]!.unitPrice, memo.current.lines[0]!.amount, w.store.allJournals().length]).toEqual(["0.7", 8638n, journals]);

    // A draft priced before the change isn't approved at the old rate. Saved again, it takes 0.72: 88.848, so 88.85.
    const stale = await w.service.approve(waiting.documentId, 1, CONTROLLER);
    expect(stale.status === "refused" && stale.errors.map((e) => [e.code, e.line])).toEqual([["MILEAGE_RATE_CHANGED", 1]]);
    const again = saved(await w.service.saveDraft({
      documentId: waiting.documentId, expectedVersion: 1, kind: "expense_claim", direction: "purchase", principalId: MICHAEL,
      header: { entityId: US, partyId: ANN, documentDate: "2026-12-18" }, lines: [late],
    }));
    expect([again.current.lines[0]!.unitPrice, again.current.lines[0]!.amount]).toEqual(["0.72", 8885n]);
    saved(await w.service.approve(waiting.documentId, 2, CONTROLLER));
    expect(net(w, MILEAGE)).toBe(8638n + 8885n);
  });
});

describe("repaying a claim through the payment path (DOC-15)", () => {
  it("settles in two parts: part paid, then paid", async () => {
    const w = await claims();
    const d = saved(await w.claim([HOTEL, TAXI, DRIVE]));
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    const item = await w.itemOf(d.documentId);
    const first = posted(await w.pay("pay-1", "200.00", item));
    expect(first.journalIds.map((id) => journalLines(w, id))).toEqual([[[CLAIMS, 20000n], [A.cash, -20000n]]]);
    expect(w.store.journal(first.journalIds[0]!)!.module).toBe("payables");
    const mid = (await w.service.settlementState(d.documentId))!;
    expect([mid.state, mid.items[0]!.open]).toEqual(["part_paid", -19226n]);
    posted(await w.pay("pay-2", "192.26", item));
    const end = (await w.service.settlementState(d.documentId))!;
    expect([end.state, end.items[0]!.open]).toEqual(["paid", 0n]);
    expect([net(w, CLAIMS), net(w, A.cash)]).toEqual([0n, -39226n]);
    tiesOut(w);
  });

  it("won't let a payment to another employee, or to a supplier, settle Ann's claim", async () => {
    const w = await claims();
    const d = saved(await w.claim([TAXI]));
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    const item = await w.itemOf(d.documentId);
    expect(codes(await w.pay("to-bob", "23.45", item, { partyId: BOB }))).toEqual(["SETTLEMENT_INVALID"]);
    expect(codes(await w.pay("to-paperco", "23.45", item, { partyId: PAPERCO, role: "supplier" }))).toEqual(["SETTLEMENT_INVALID"]);
    // Money paid to Bob first and applied later can't reach Ann's claim either.
    const bobs = posted(await w.payments.record({
      key: "bob", principalId: MICHAEL, entityId: US, partyId: BOB, role: "employee", direction: "out", date: "2026-12-22",
      currency: "USD", amount: "23.45", via: { accountId: A.cash },
    }));
    expect(codes(await w.payments.apply({ key: "bob-to-ann", principalId: MICHAEL, targetItemId: item, sourceItemId: bobs.itemIds[0]!, amount: "23.45", date: "2026-12-22" })))
      .toEqual(["SETTLEMENT_INVALID"]);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("unpaid");
    tiesOut(w);
  });
});

describe("a claim in a currency with no minor unit (LED-9)", () => {
  it("posts a yen claim to the yen, rounds its mileage once, and repays it from the dollar account", async () => {
    const w = await claims();
    await w.must({ type: "mileageRate.add", rate: { entityId: US, unit: "km", currency: "JPY", rate: "37", from: "2026-01-01" } });
    const d = saved(await w.claim([
      { accountId: FARES, description: "Train", quantity: "1", unitPrice: "3450", receipt: "att-train" },
      { accountId: MILEAGE, description: "Hire car", quantity: "12.5", mileage: { unit: "km", tripDate: "2026-12-10" } },
    ], { currency: "JPY" }));
    // 12.5 km at 37 yen is 462.5, rounded once, half away from zero, to 463.
    expect(d.current.lines.map((l) => l.amount)).toEqual([3450n, 463n]);
    const a = saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    const j = w.store.journal(a.record.journalIds[0]!)!;
    expect(j.lines.map((l) => [l.accountId, l.txCurrency, l.txAmount, l.functionalAmount])).toEqual([
      [CLAIMS, "JPY", -3913n, -2583n], [FARES, "JPY", 3450n, 2277n], [MILEAGE, "JPY", 463n, 306n],
    ]);
    expect(j.lines[2]).toMatchObject({ quantity: 1250n, quantityScale: 2, unit: "km" });
    // The dollar account moved 25.50 for the 3,913 yen: the claim closes in both currencies, with a 0.33 gain.
    const item = await w.itemOf(d.documentId);
    posted(await w.pay("yen", "3913", item, { currency: "JPY", via: { accountId: A.cash, amount: "25.50" } }));
    expect(w.store.itemBalance(item)).toEqual({ tx: 0n, functional: 0n });
    expect([net(w, CLAIMS), net(w, FX), net(w, A.cash)]).toEqual([0n, -33n, -2550n]);
    tiesOut(w);
  });
});

describe("closed periods (CLS-1)", () => {
  it("keeps a draft on any date, refuses approval into a closed period, and closes with payables", async () => {
    const w = await claims();
    const nov = saved(await w.claim([TAXI], { documentDate: "2026-11-20" }));
    expect(codes(await w.service.approve(nov.documentId, 1, CONTROLLER))).toEqual(["PERIOD_CLOSED"]);
    // Claims belong to the payables module: closing payables for December stops them too.
    await w.must({ type: "period.setStatus", entityId: US, periodId: DEC, module: "payables", status: "closed" });
    const dec = saved(await w.claim([TAXI]));
    expect(codes(await w.service.approve(dec.documentId, 1, CONTROLLER))).toEqual(["PERIOD_CLOSED"]);
    expect(w.store.allJournals()).toHaveLength(0);
    expect(await w.docs.loadDocument(dec.documentId)).toMatchObject({ status: "draft", number: undefined });
  });
});

describe("a control line carries its item's party, on every control account (B1, invariant 10)", () => {
  /** Moves 10.00 of an item straight through the engine, with whatever party the caller puts on the line. */
  const raw = (key: string, principalId: string, accountId: string, itemId: string, partyId: string | undefined, amount = 1000n): PostingRequest => ({
    mode: "post", key, principalId, source: { type: "payment" }, module: accountId === A.receivables ? "receivables" : "payables",
    journals: [{ entityId: US, effectiveDate: "2026-12-22", lines: [
      { accountId, amount, partyId, subledgerRecordId: itemId },
      { accountId: A.cash, amount: -amount },
    ] }],
  });

  it("refuses Ann's payment of her own claim when the line leaves her off or names Bob, and anyone's line like that", async () => {
    const w = await claims();
    const d = saved(await w.claim([TAXI]));
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    const item = await w.itemOf(d.documentId);
    expect(codes(await w.engine.submit(raw("bare", ANN_LOGIN, CLAIMS, item, undefined)))).toEqual(["SUBLEDGER_MISMATCH", "SELF_APPROVAL"]);
    expect(codes(await w.engine.submit(raw("bob", ANN_LOGIN, CLAIMS, item, BOB)))).toEqual(["SUBLEDGER_MISMATCH", "SELF_APPROVAL"]);
    // An agent's proposal that names Bob: Ann can't release it, and nobody can, since its line doesn't carry the item's party.
    const p = await w.engine.submit(raw("agent", BOT, CLAIMS, item, BOB));
    if (p.status !== "proposed") throw new Error(show(p));
    expect(codes(await w.engine.approve(p.proposalId, ANN_LOGIN)).sort()).toEqual(["SELF_APPROVAL", "SUBLEDGER_MISMATCH"]);
    expect(codes(await w.engine.approve(p.proposalId, CONTROLLER))).toEqual(["SUBLEDGER_MISMATCH"]);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("unpaid");
    tiesOut(w);
  });

  it("refuses a receivable or payable line that names another party's item, or no party, while the services' own postings go through", async () => {
    const w = await claims();
    const inv = saved(await w.draft("invoice", "sales", { lines: [{ itemId: CONSULT, quantity: "1" }] }));
    saved(await w.service.approve(inv.documentId, 1, MICHAEL));
    const bill = saved(await w.draft("invoice", "purchase"));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    const invItem = await w.itemOf(inv.documentId), billItem = await w.itemOf(bill.documentId);
    // Acme's invoice received as if from Northwind; PaperCo's bill paid with no party.
    expect(codes(await w.engine.submit(raw("ar", MICHAEL, A.receivables, invItem, BOTH, -1000n)))).toEqual(["SUBLEDGER_MISMATCH"]);
    expect(codes(await w.engine.submit(raw("ap", MICHAEL, AP, billItem, undefined)))).toEqual(["SUBLEDGER_MISMATCH"]);
    posted(await w.payments.record({
      key: "acme", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-22", currency: "USD", amount: "125.00",
      via: { accountId: A.cash }, applications: [{ itemId: invItem, amount: "125.00" }],
    }));
    posted(await w.payments.record({
      key: "paperco", principalId: MICHAEL, entityId: US, partyId: PAPERCO, role: "supplier", direction: "out", date: "2026-12-22", currency: "USD", amount: "375.00",
      via: { accountId: A.cash }, applications: [{ itemId: billItem, amount: "375.00" }],
    }));
    expect([(await w.service.settlementState(inv.documentId))!.state, (await w.service.settlementState(bill.documentId))!.state]).toEqual(["paid", "paid"]);
    expect(checkInvariants(w.store)).toEqual([]);
  });
});

describe("nothing an employee does reaches their own claim (CTL-4)", () => {
  it("refuses Ann's correction of her own claim, even a receipt or a due date that posts nothing (B2)", async () => {
    const w = await claims();
    const d = saved(await w.claim([TAXI]));
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    expect(codes(await w.correct(d.documentId, 1, [{ ...TAXI, receipt: "att-some-other-receipt" }], ANN_LOGIN))).toEqual(["SELF_APPROVAL"]);
    expect(codes(await w.correct(d.documentId, 1, [TAXI], ANN_LOGIN, { dueDate: "2026-12-18" }))).toEqual(["SELF_APPROVAL"]);
    const item = await w.itemOf(d.documentId);
    expect((await w.docs.dueDatesFor(item)).map((x) => x.dueDate)).toEqual(["2027-01-01"]);
    // The controller's correction goes through.
    const c = saved(await w.correct(d.documentId, 1, [{ ...TAXI, receipt: "att-taxi-0413-v2" }]));
    expect([c.version, c.current.lines[0]!.receipt, c.current.savedBy]).toEqual([2, "att-taxi-0413-v2", CONTROLLER]);
  });

  it("counts a login Ann owns as Ann: her script can't approve or pay her claim (S1)", async () => {
    const w = await claims();
    await w.must({ type: "principal.create", principal: { id: "p-ann-api", kind: "api_client", name: "Ann's script", ownerPrincipalId: ANN_LOGIN, roles: [] } });
    const d = saved(await w.claim([TAXI]));
    expect(codes(await w.service.approve(d.documentId, 1, "p-ann-api"))).toEqual(["SELF_APPROVAL"]);
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    expect(codes(await w.pay("api-pay", "23.45", await w.itemOf(d.documentId), { principalId: "p-ann-api" }))).toEqual(["SELF_APPROVAL"]);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("unpaid");
  });

  it("won't let Ann release the payment of her own paid claim, which would leave it open to be paid again (S2)", async () => {
    const w = await claims();
    const d = saved(await w.claim([TAXI]));
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    const paid = posted(await w.pay("pay", "23.45", await w.itemOf(d.documentId)));
    const release = (key: string, principalId: string) => w.payments.release({ key, principalId, settlementId: paid.settlementIds[0]!, date: "2026-12-23" });
    expect(codes(await release("own", ANN_LOGIN))).toEqual(["SELF_APPROVAL"]);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("paid");
    posted(await release("other", MICHAEL));
    expect((await w.service.settlementState(d.documentId))!.state).toBe("unpaid");
    tiesOut(w);
  });

  it("pays an employee's advance on their claims account, never on supplier advances, and applies it to a claim later (S4)", async () => {
    const w = await claims();
    const advance = (key: string, extra: Partial<MoneyRequest> = {}) => w.payments.record({
      key, principalId: MICHAEL, entityId: US, partyId: ANN, role: "employee", direction: "out", date: "2026-12-05", currency: "USD", amount: "100.00",
      via: { accountId: A.cash }, ...extra,
    });
    expect(codes(await advance("via-advances", { depositAccountId: ADVANCES }))).toEqual(["ACCOUNT_NOT_ALLOWED"]);
    expect(codes(await advance("own", { principalId: ANN_LOGIN }))).toEqual(["SELF_APPROVAL"]);
    const paid = posted(await advance("advance"));
    const d = saved(await w.claim([TAXI]));
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    posted(await w.payments.apply({ key: "apply", principalId: MICHAEL, targetItemId: await w.itemOf(d.documentId), sourceItemId: paid.itemIds[0]!, amount: "23.45", date: "2026-12-22" }));
    expect((await w.service.settlementState(d.documentId))!.state).toBe("paid");
    // 76.55 of the advance stays with Ann, for her next claim.
    expect(w.store.itemBalance(paid.itemIds[0]!).tx).toBe(7655n);
    tiesOut(w);
  });

  it("holds back a claim, and its payment, release and correction, while nobody has recorded whether its employee signs in (decision 1)", async () => {
    const w = await claims();
    const CY = "party-cy";
    await w.must({ type: "party.create", party: { id: CY, name: "Cy Park", roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14 }] } });
    const d = saved(await w.claim([TAXI], { partyId: CY }));
    const r = await w.service.approve(d.documentId, 1, CONTROLLER);
    expect(r.status === "refused" && r.errors.map((e) => [e.code, e.message])).toEqual([[
      "EMPLOYEE_SIGN_IN_UNKNOWN", "Cy Park's employee role doesn't say whether they sign in; record their login, or that they have none, before any claim of theirs is approved, paid or changed",
    ]]);
    await w.must({ type: "party.setSignIn", partyId: CY, noSignIn: true });
    expect(saved(await w.service.approve(d.documentId, 1, CONTROLLER)).record.number).toBe("EXP-000001");
    const item = await w.itemOf(d.documentId);
    const first = posted(await w.pay("cy-1", "10.00", item, { partyId: CY }));
    // Someone clears the record: the rest of the claim waits again.
    await w.must({ type: "party.setSignIn", partyId: CY });
    expect(codes(await w.pay("cy-2", "13.45", item, { partyId: CY }))).toEqual(["EMPLOYEE_SIGN_IN_UNKNOWN"]);
    expect(codes(await w.payments.release({ key: "cy-release", principalId: MICHAEL, settlementId: first.settlementIds[0]!, date: "2026-12-23" }))).toEqual(["EMPLOYEE_SIGN_IN_UNKNOWN"]);
    expect(codes(await w.correct(d.documentId, 1, [{ ...TAXI, receipt: "att-taxi-v2" }], CONTROLLER, { partyId: CY }))).toEqual(["EMPLOYEE_SIGN_IN_UNKNOWN"]);
    expect([(await w.service.settlementState(d.documentId))!.state, w.store.itemBalance(item).tx]).toEqual(["part_paid", -1345n]);
  });

  it("lets a processor payout through though one of its customers is an employee whose sign-in nobody has recorded (decision 1, the review's probe)", async () => {
    const w = await claims();
    const DEE = "party-dee", DEE_LOGIN = "p-dee";
    const customer = { role: "customer" as const, controlAccountId: A.receivables, termsDays: 0 };
    await w.must({ type: "party.create", party: { id: DEE, name: "Dee Fox", roles: [customer] } });
    const sale = async (partyId: string, amount: string) => {
      const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId, documentDate: "2026-12-01" }, lines: [{ accountId: A.software, description: "Order", quantity: "1", unitPrice: amount }] }));
      saved(await w.service.approve(d.documentId, 1, MICHAEL));
      return { documentId: d.documentId, item: await w.itemOf(d.documentId) };
    };
    /** A card receipt for a sale; the processor holds the money until it pays out. Returns the in-transit item. */
    const card = async (key: string, partyId: string, amount: string, itemId: string) => posted(await w.payments.record({
      key, principalId: MICHAEL, entityId: US, partyId, role: "customer", direction: "in", date: "2026-12-03", currency: "USD", amount,
      via: { accountId: RECEIPTS_TRANSIT }, applications: [{ itemId, amount }],
    })).itemIds[1]!;
    const payout = (key: string, principalId: string, itemIds: string[], bankAmount: string) => w.payments.payout({
      key, principalId, entityId: US, itemIds, bankAccountId: A.cash, bankAmount, date: "2026-12-05",
    });
    const inTransit = [await card("acme", ACME, "400.00", (await sale(ACME, "400.00")).item), await card("dee", DEE, "100.00", (await sale(DEE, "100.00")).item)];
    // A parties clerk makes Dee an employee too, and nobody records whether she signs in.
    await w.must({ type: "party.update", partyId: DEE, expectedVersion: 1, changes: { roles: [customer, { role: "employee", controlAccountId: CLAIMS, termsDays: 14 }] } });
    // The payout for every customer still clears, and her open invoice can still be corrected.
    posted(await payout("po1", MICHAEL, inTransit, "500.00"));
    expect(net(w, RECEIPTS_TRANSIT)).toBe(0n);
    const open = await sale(DEE, "60.00");
    saved(await w.service.correct({
      documentId: open.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: US, partyId: DEE, documentDate: "2026-12-01", memo: "Order 1061" }, lines: [{ accountId: A.software, description: "Order", quantity: "1", unitPrice: "60.00" }],
    }));
    // Only her claim waits.
    const claim = saved(await w.claim([TAXI], { partyId: DEE }));
    expect(codes(await w.service.approve(claim.documentId, 1, CONTROLLER))).toEqual(["EMPLOYEE_SIGN_IN_UNKNOWN"]);
    // With her login recorded, that login can't clear a payout that carries her own receipt; someone else can.
    await w.must({ type: "principal.create", principal: { id: DEE_LOGIN, kind: "person", name: "Dee Fox", roles: ["approve_journals"] } });
    await w.must({ type: "party.setSignIn", partyId: DEE, principalId: DEE_LOGIN });
    const again = await card("dee-2", DEE, "60.00", open.item);
    expect(codes(await payout("po2-own", DEE_LOGIN, [again], "60.00"))).toEqual(["SELF_APPROVAL"]);
    posted(await payout("po2", MICHAEL, [again], "60.00"));
    saved(await w.service.approve(claim.documentId, 1, CONTROLLER));
    expect(checkInvariants(w.store)).toEqual([]);
  });
});

describe("mileage, once more (S6, N1, N2)", () => {
  it("approves a trip only once it has happened, so a rate not yet in force has priced nothing posted", async () => {
    const w = await claims();
    const ahead: DraftLineInput = { ...DRIVE, mileage: { unit: "mi", tripDate: "2027-01-04" } };
    // A draft may plan a trip ahead.
    const d = saved(await w.claim([ahead]));
    const r = await w.service.approve(d.documentId, 1, CONTROLLER);
    expect(r.status === "refused" && r.errors.map((e) => [e.code, e.line])).toEqual([["MILEAGE_TRIP_AHEAD", 1]]);
    const ok = saved(await w.claim([DRIVE]));
    saved(await w.service.approve(ok.documentId, 1, CONTROLLER));
    expect(codes(await w.correct(ok.documentId, 1, [ahead]))).toEqual(["MILEAGE_TRIP_AHEAD"]);
  });

  it("reposts a distance that changes though the amount doesn't: 10.01 km to 10.02 km at 15 yen is 150 yen both ways (N1)", async () => {
    const w = await claims();
    await w.must({ type: "mileageRate.add", rate: { entityId: US, unit: "km", currency: "JPY", rate: "15", from: "2026-01-01" } });
    const trip = (quantity: string): DraftLineInput => ({ accountId: MILEAGE, description: "Hire car", quantity, mileage: { unit: "km", tripDate: "2026-12-10" } });
    const d = saved(await w.claim([trip("10.01")], { currency: "JPY" }));
    saved(await w.service.approve(d.documentId, 1, CONTROLLER));
    const c = saved(await w.correct(d.documentId, 1, [trip("10.02")], CONTROLLER, { currency: "JPY" }));
    expect([d.current.lines[0]!.amount, c.current.lines[0]!.amount]).toEqual([150n, 150n]);
    expect(w.store.allJournals().map((j) => j.type)).toEqual(["standard", "reversal", "standard"]);
    expect(w.store.journal(c.record.journalIds[0]!)!.lines.map((l) => [l.accountId, l.txAmount, l.quantity ?? null])).toEqual([[CLAIMS, -150n, null], [MILEAGE, 150n, 1002n]]);
  });

  it("tells a submitted claim priced before a rate change to go back to draft first (N2)", async () => {
    const w = await claims();
    const d = saved(await w.claim([{ ...DRIVE, mileage: { unit: "mi", tripDate: "2026-12-20" } }]));
    saved(await w.service.submit(d.documentId, 1));
    await w.must({ type: "mileageRate.add", rate: { entityId: US, unit: "mi", currency: "USD", rate: "0.72", from: "2026-12-16" } });
    const r = await w.service.approve(d.documentId, 1, CONTROLLER);
    expect(r.status === "refused" && r.errors.map((e) => e.message)).toEqual([
      "The mileage rate on 2026-12-20 is now 0.72 USD per mi, not the 0.7 this claim was priced at; withdraw it to draft and save it again to use it",
    ]);
  });
});

describe("random claims and payments: the claims account always equals its open items (CLS-11)", () => {
  const COUNT = Number(process.env.TIE_OUT_COUNT ?? 300);
  it(`holds over ${COUNT} random claims, approvals, payments, unapprovals and voids`, async () => {
    const w = await claims();
    let seed = 11;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const day = () => `2026-12-${String(1 + rnd(31)).padStart(2, "0")}`;
    const cents = (v: bigint) => `${v / 100n}.${String(v % 100n).padStart(2, "0")}`;
    const live: { id: string; party: string; item: string }[] = [];
    let approved = 0, paid = 0;
    for (let i = 0; i < COUNT; i++) {
      const roll = rnd(10);
      if (roll < 5 || live.length === 0) {
        const party = rnd(2) ? ANN : BOB;
        const lines = Array.from({ length: 1 + rnd(3) }, (): DraftLineInput => (rnd(3) === 0
          ? { accountId: MILEAGE, description: "Trip", quantity: `${rnd(400)}.${String(rnd(100)).padStart(2, "0")}`, mileage: { unit: "mi", tripDate: day() } }
          : { accountId: rnd(2) ? LODGING : FARES, description: "Expense", quantity: String(1 + rnd(3)), unitPrice: `${rnd(500)}.${String(rnd(100)).padStart(2, "0")}`, taxCode: ["VAT20", "HALF", undefined][rnd(3)] }));
        const d = await w.claim(lines, { partyId: party, documentDate: day() });
        if (d.status !== "saved") throw new Error(show(d));
        const a = await w.service.approve(d.documentId, 1, CONTROLLER);
        if (a.status !== "saved") continue; // a claim that comes to nothing
        approved++;
        live.push({ id: d.documentId, party, item: await w.itemOf(d.documentId) });
      } else {
        const pick = live[rnd(live.length)]!;
        if (roll < 8) {
          const open = -(await w.docs.openItems({ ids: [pick.item] }))[0]!.open;
          if (open <= 0n) continue;
          const amount = 1n + BigInt(rnd(Number(open)));
          posted(await w.pay(`pay-${i}`, cents(amount), pick.item, { partyId: pick.party, date: "2026-12-31" }));
          paid++;
        } else {
          live.splice(live.indexOf(pick), 1);
          // Unapprove is refused once something is paid; void releases the payments, which stay with the employee as credits.
          if (roll === 8) await w.service.unapprove(pick.id, 1, CONTROLLER);
          else saved(await w.service.void(pick.id, 1, CONTROLLER));
        }
      }
    }
    expect(approved).toBeGreaterThan(COUNT / 4);
    expect(paid).toBeGreaterThan(COUNT / 10);
    tiesOut(w);
  });
});
