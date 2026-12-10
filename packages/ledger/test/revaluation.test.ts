// Period-end revaluation of foreign-currency open items (LED-9): each run
// revalues every foreign item on a monetary control account at the closing
// rate, against the entity's unrealized currency account, and undoes it on
// the first day of the next period. Run numbers, natural keys, parts, reruns
// and the step-8 recheck of what the run read (SPEC_REVALUATION.md).

import { describe, expect, it } from "vitest";
import {
  CommandEngine, RevaluationService, checkInvariants, isMonetary, reversalDraft, revaluationJournals, revaluationPartKey, trialBalance, unclassified, verifyChains,
  type Account, type DraftJournal, type DraftLine, type Id, type PostingRequest, type PostingResult, type RevaluationResult, type SetupCommand,
} from "../src";
import {
  A, BASE, BOT, CLERK, CONTROLLER, DEC, DEPT, FUND, GRANT, MICHAEL, NOV, OPERATING, OPS_DEPT, SALES_DEPT, TAXADJ, UK, US, journal, line, post, setup,
} from "./fixtures";

const JAN = "cal:2027:1";
const AP = "acct-2000", CLAIMS = "acct-2100", TRANSIT = "acct-1050", RECEIPTS_TRANSIT = "acct-1060";
const DEPOSITS = "acct-2300", REFUNDABLE = "acct-2310", ADVANCES = "acct-1400", UNREALIZED = "acct-7910";
const PARTY = "party-1";
const JOB = "revaluation.open_items";

type World = ReturnType<typeof world>;

function account(id: string, code: string, name: string, type: Account["type"], extra: Partial<Account> = {}): Account {
  return { id, code, name, type, statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1, ...extra };
}

/** The fixture company with control accounts of every kind, the unrealized account set on both entities, January open, and a December closing rate. */
function world(options: { withFunds?: boolean; partSize?: number } = {}) {
  const s = setup({ withFunds: options.withFunds === true });
  s.store
    .addCurrency({ code: "KWD", minorScale: 3 })
    .addAccount(account(AP, "2000", "Accounts payable", "liability", { controlSubledger: "payables" }))
    .addAccount(account(CLAIMS, "2100", "Employee claims", "liability", { controlSubledger: "employee_claims" }))
    .addAccount(account(TRANSIT, "1050", "Payments in transit", "asset", { controlSubledger: "payments_in_transit" }))
    .addAccount(account(RECEIPTS_TRANSIT, "1060", "Receipts in transit", "asset", { controlSubledger: "receipts_in_transit" }))
    .addAccount(account(DEPOSITS, "2300", "Customer deposits", "liability", { controlSubledger: "customer_deposits" }))
    .addAccount(account(REFUNDABLE, "2310", "Refundable customer deposits", "liability", { controlSubledger: "customer_deposits_refundable" }))
    .addAccount(account(ADVANCES, "1400", "Supplier advances", "asset", { controlSubledger: "supplier_advances" }))
    .addAccount(account(UNREALIZED, "7910", "Unrealized currency gains and losses", "expense"))
    .addRate({ from: "EUR", to: "GBP", date: "2026-12-31", type: "daily", rate: "0.8420", source: "test" })
    .addRate({ from: "EUR", to: "USD", date: "2026-12-31", type: "daily", rate: "1.0700", source: "test" })
    .addRate({ from: "JPY", to: "GBP", date: "2026-12-01", type: "daily", rate: "0.0055", source: "test" })
    .addRate({ from: "JPY", to: "GBP", date: "2026-12-31", type: "daily", rate: "0.0056", source: "test" })
    .addRate({ from: "KWD", to: "GBP", date: "2026-12-01", type: "daily", rate: "2.6", source: "test" })
    .addRate({ from: "KWD", to: "GBP", date: "2026-12-31", type: "daily", rate: "2.55", source: "test" })
    .addRate({ from: "KWD", to: "USD", date: "2026-12-01", type: "daily", rate: "3.25", source: "test" });
  for (const e of [US, UK]) {
    s.store.addEntity({ ...s.store.entity(e)!, unrealizedFxAccountId: UNREALIZED });
    s.store.setPeriodStatus(e, JAN, "open");
  }
  const service = new RevaluationService(s.store, s.engine, { partSize: options.partSize });
  const commands = new CommandEngine(s.store);
  let n = 0;
  const cmd = (command: SetupCommand, principalId = MICHAEL) => commands.execute({ key: `c${n++}`, principalId, command });
  const run = (key: string, extra: { entityId?: Id; principalId?: Id; periodId?: Id } = {}) =>
    service.revalueOpenItems({ key, principalId: extra.principalId ?? MICHAEL, entityId: extra.entityId ?? UK, periodId: extra.periodId ?? DEC });
  return { ...s, service, cmd, run };
}

const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function codes(r: PostingResult | RevaluationResult | { status: string; errors?: { code: string }[] }): string[] {
  return r.status === "refused" ? (r as { errors: { code: string }[] }).errors.map((e) => e.code) : [];
}
function done(r: RevaluationResult): Extract<RevaluationResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
}
function posted(r: PostingResult): Extract<PostingResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
}

const SUBLEDGER: Record<string, string> = {
  [A.receivables]: "receivables", [AP]: "payables", [CLAIMS]: "employee_claims", [TRANSIT]: "payments_in_transit",
  [RECEIPTS_TRANSIT]: "receipts_in_transit", [DEPOSITS]: "customer_deposits", [REFUNDABLE]: "customer_deposits_refundable", [ADVANCES]: "supplier_advances",
};

/**
 * Opens an item with a document-like posting: the control line names the new
 * item and the other side goes to sales (or supplies for a credit item).
 * `lines` splits the control side over several funds.
 */
async function openItem(w: World, key: string, o: {
  account?: Id; currency?: string; amount: bigint; date?: string; entity?: Id; rate?: string;
  dims?: Record<Id, Id>; lines?: { amount: bigint; dims: Record<Id, Id> }[];
}): Promise<Id> {
  const id = `item-${key}`;
  const accountId = o.account ?? A.receivables;
  const currency = o.currency ?? "EUR";
  const date = o.date ?? "2026-12-03";
  const entity = o.entity ?? UK;
  const parts = o.lines ?? [{ amount: o.amount, dims: o.dims ?? {} }];
  const control: DraftLine[] = parts.map((p) => line(accountId, p.amount, { currency, partyId: PARTY, subledgerRecordId: id, rate: o.rate, dimensions: p.dims }));
  const other: DraftLine[] = parts.map((p) => line(p.amount > 0n ? A.sales : A.supplies, -p.amount, { currency, rate: o.rate, dimensions: p.dims }));
  posted(await w.engine.submit(post(key, [journal([...control, ...other], { entityId: entity, effectiveDate: date })], {
    source: { type: "test.document", id: key },
    openItems: [{ id, entityId: entity, partyId: PARTY, controlAccountId: accountId, subledger: SUBLEDGER[accountId]!, currency, openedOn: date }],
  })));
  return id;
}

/** A plain line on an item, such as part of a receipt, posted against the euro bank account at the item's own rate. */
async function moveItem(w: World, key: string, itemId: Id, amount: bigint, date: string, rate = "0.8350", accountId: Id = A.receivables) {
  return w.engine.submit(post(key, [journal([
    line(accountId, amount, { currency: "EUR", partyId: PARTY, subledgerRecordId: itemId, rate }),
    line(A.eurBank, -amount, { currency: "EUR", rate }),
  ], { entityId: UK, effectiveDate: date })], { source: { type: "test.receipt", id: key } }));
}

/** An item's balance from every posted line naming it, in its own currency and in home currency. */
function itemBalance(w: World, itemId: Id, through?: string) {
  let tx = 0n, functional = 0n;
  for (const j of w.store.allJournals()) {
    if (through && j.effectiveDate > through) continue;
    for (const l of j.lines) if (l.subledgerRecordId === itemId) { tx += l.txAmount; functional += l.functionalAmount; }
  }
  return { tx, functional };
}
function net(w: World, accountId: Id, periodId?: Id, entityId: Id = UK): bigint {
  const r = trialBalance(w.store, { entityIds: [entityId], periodIds: periodId ? [periodId] : undefined }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
const revaluations = (w: World) => w.store.allJournals().filter((j) => j.type === "revaluation");
/** Runs `change` once, inside the commit whose plan satisfies `when`, before its locked work. */
function interleave(w: World, when: (key: string) => boolean, change: () => Promise<unknown>) {
  const commit = w.store.commit.bind(w.store);
  let fired = false;
  w.store.commit = async (plan, work) => {
    if (!fired && plan.keys.some((k) => when(k.key))) { fired = true; await change(); }
    return commit(plan, work);
  };
}

describe("the monetary flag on accounts (LED-9)", () => {
  it("unset, the account's kind decides, as IAS 21 and ASC 830 define monetary items; a kind the lists don't name isn't monetary, and is unclassified", async () => {
    const w = world();
    // id, type, kind; then whether it is monetary, and whether it is unclassified.
    const cases: [string, Account["type"], Partial<Account>, boolean, boolean][] = [
      ["d1", "liability", { controlSubledger: "customer_deposits" }, false, false],
      ["d2", "asset", { controlSubledger: "supplier_advances" }, false, false],
      ["d3", "liability", { controlSubledger: "customer_deposits_refundable" }, true, false],
      ["d4", "asset", { controlSubledger: "receivables" }, true, false],
      ["d5", "liability", { controlSubledger: "payables" }, true, false],
      ["d6", "liability", { controlSubledger: "employee_claims" }, true, false],
      ["d7", "asset", { controlSubledger: "payments_in_transit" }, true, false],
      ["d8", "asset", { controlSubledger: "staff_loans" }, false, true],
      ["b1", "asset", { detailType: "Bank" }, true, false],
      ["b2", "asset", { detailType: "savings" }, true, false],
      ["b3", "asset", { detailType: "Petty cash" }, true, false],
      ["b4", "liability", { detailType: "Credit Card" }, true, false],
      ["b5", "liability", { detailType: "notes_payable" }, true, false],
      ["b6", "liability", { detailType: "Accrued liabilities" }, true, false],
      ["b7", "asset", { detailType: "refundable_deposit" }, true, false],
      ["n1", "asset", { detailType: "fixed_asset" }, false, false],
      ["n2", "asset", { detailType: "Accumulated depreciation" }, false, false],
      ["n3", "asset", { detailType: "inventory" }, false, false],
      ["n4", "asset", { detailType: "Prepaid expenses" }, false, false],
      ["n5", "liability", { detailType: "deferred_revenue" }, false, false],
      ["n6", "asset", { detailType: "intangible_assets" }, false, false],
      ["n7", "asset", { detailType: "advances" }, false, false],
      ["u1", "asset", {}, false, true],
      ["u2", "liability", { detailType: "something else" }, false, true],
      ["e1", "equity", {}, false, false],
      ["e2", "revenue", { detailType: "bank" }, false, false],
      ["e3", "expense", {}, false, false],
    ];
    for (const [id, type, kind] of cases) {
      const r = await w.cmd({ type: "account.create", account: { id, code: `9${id}`, name: id, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...kind } });
      expect(r.status).toBe("done");
    }
    // Nothing is stored for it, so a later change of the defaults applies to it.
    expect(cases.map(([id]) => w.store.account(id)!.monetary)).toEqual(cases.map(() => undefined));
    expect(cases.map(([id]) => [id, isMonetary(w.store.account(id)!), unclassified(w.store.account(id)!)])).toEqual(cases.map(([id, , , m, u]) => [id, m, u]));
    // Set on purpose, it wins over the kind either way, and is kept as set; account.update sets it, logged.
    const create = (id: string, extra: Partial<Account>) =>
      w.cmd({ type: "account.create", account: { id, code: `9${id}`, name: id, type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } });
    expect((await create("c1", { controlSubledger: "customer_deposits", monetary: true })).status).toBe("done");
    expect([w.store.account("c1")!.monetary, isMonetary(w.store.account("c1")!)]).toEqual([true, true]);
    expect((await w.cmd({ type: "account.update", accountId: "b1", changes: { monetary: false } })).status).toBe("done");
    expect([w.store.account("b1")!.monetary, isMonetary(w.store.account("b1")!), unclassified(w.store.account("b1")!)]).toEqual([false, false, false]);
    expect(w.store.allAuditEntries().at(-1)).toMatchObject({ newValue: { monetary: false } });
    expect((await w.cmd({ type: "account.update", accountId: "u1", changes: { monetary: true } })).status).toBe("done");
    expect([isMonetary(w.store.account("u1")!), unclassified(w.store.account("u1")!)]).toEqual([true, false]);
  });
});

describe("the entity's unrealized currency gain and loss account (LED-9)", () => {
  it("is set at entity.create and by entity.update, checked like the realized one", async () => {
    const w = world();
    const entity = { id: "entity-fr", code: "FR", name: "FR SARL", kind: "legal" as const, functionalCurrency: "EUR", calendarId: "cal", roundingAccountId: A.rounding };
    expect(codes(await w.cmd({ type: "entity.create", entity: { ...entity, unrealizedFxAccountId: "acct-nope" } }))).toEqual(["ACCOUNT_UNKNOWN"]);
    expect(codes(await w.cmd({ type: "entity.create", entity: { ...entity, unrealizedFxAccountId: A.receivables } }))).toEqual(["ACCOUNT_INVALID"]);
    expect(codes(await w.cmd({ type: "entity.create", entity: { ...entity, unrealizedFxAccountId: A.cash } }))).toEqual(["ACCOUNT_INVALID"]);
    expect((await w.cmd({ type: "entity.create", entity: { ...entity, unrealizedFxAccountId: UNREALIZED } })).status).toBe("done");
    expect(w.store.entity("entity-fr")!.unrealizedFxAccountId).toBe(UNREALIZED);
    expect(codes(await w.cmd({ type: "entity.update", entityId: UK, changes: { unrealizedFxAccountId: A.barrels } }))).toEqual(["ACCOUNT_INVALID"]);
    expect(codes(await w.cmd({ type: "entity.update", entityId: UK, changes: { unrealizedFxAccountId: A.supplies } }, CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { unrealizedFxAccountId: A.supplies } })).status).toBe("done");
    expect(w.store.entity(UK)).toMatchObject({ unrealizedFxAccountId: A.supplies, realizedFxAccountId: A.realizedFx, roundingAccountId: A.rounding });
    expect(w.store.allAuditEntries().at(-1)).toMatchObject({ oldValue: { unrealizedFxAccountId: UNREALIZED }, newValue: { unrealizedFxAccountId: A.supplies } });
  });

  it("an entity without one can't revalue: refused with a code, nothing posted", async () => {
    const w = world();
    await openItem(w, "inv", { amount: 100000n });
    expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { unrealizedFxAccountId: undefined } })).status).toBe("done");
    const before = w.store.allJournals().length;
    const r = await w.run("dec");
    expect(codes(r)).toEqual(["REVALUATION_ACCOUNT_MISSING"]);
    expect(w.store.allJournals()).toHaveLength(before);
    expect(await w.store.loadRevaluationRuns(JOB, UK, DEC)).toEqual([]);
  });
});

describe("a run revalues foreign open items at the closing rate and undoes it on day one (LED-9)", () => {
  it("a euro receivable in a sterling entity: 835.00 becomes 842.00 on Dec 31, and back on Jan 1", async () => {
    const w = world();
    const item = await openItem(w, "inv", { amount: 100000n });
    expect(itemBalance(w, item)).toEqual({ tx: 100000n, functional: 83500n });
    const r = done(await w.run("dec"));
    expect([r.runNumber, r.parts, r.journalIds.length, r.replay]).toEqual([1, 1, 2, false]);
    const [rev, back] = r.journalIds.map((id) => w.store.journal(id)!);
    expect([rev!.type, rev!.effectiveDate, rev!.periodId, rev!.module, rev!.source]).toEqual(["revaluation", "2026-12-31", DEC, "receivables", { type: JOB, id: r.runId, version: 1 }]);
    expect([back!.type, back!.effectiveDate, back!.periodId]).toEqual(["revaluation", "2027-01-01", JAN]);
    // A line on the item, with no transaction amount, and its other side on the unrealized account.
    expect(rev!.lines.map((l) => [l.accountId, l.txCurrency, l.txAmount, l.functionalAmount, l.reportingAmount, l.subledgerRecordId, l.partyId])).toEqual([
      [A.receivables, "EUR", 0n, 700n, 0n, item, PARTY],
      [UNREALIZED, "GBP", 0n, -700n, 0n, undefined, PARTY],
    ]);
    expect(back!.lines.map((l) => [l.accountId, l.functionalAmount, l.reportingAmount, l.subledgerRecordId])).toEqual([
      [A.receivables, -700n, 0n, item], [UNREALIZED, 700n, 0n, undefined],
    ]);
    // On Dec 31 the item stands at the closing rate; from Jan 1 at its own rate again.
    expect(itemBalance(w, item, "2026-12-31")).toEqual({ tx: 100000n, functional: 84200n });
    expect(itemBalance(w, item)).toEqual({ tx: 100000n, functional: 83500n });
    expect([net(w, UNREALIZED, DEC), net(w, UNREALIZED, JAN)]).toEqual([-700n, 700n]);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
    expect(verifyChains(w.store.allJournals(), w.store.chainHeads()).ok).toBe(true);
    // The run is kept with what it read.
    const [run] = await w.store.loadRevaluationRuns(JOB, UK, DEC);
    expect(run).toMatchObject({ id: r.runId, runNumber: 1, parts: 1, principalId: MICHAEL, rates: { EUR: { rate: "0.8420", date: "2026-12-31", type: "daily" } } });
    expect(run!.positions).toEqual([{ itemId: item, accountId: A.receivables, partyId: PARTY, dimensions: {}, currency: "EUR", tx: 100000n, functional: 83500n, part: 1 }]);
  });

  it("a reporting currency that is the entity's own carries the functional amount; another carries none", async () => {
    const w = world();
    const us = await openItem(w, "us", { amount: 100000n, entity: US });
    const r = done(await w.run("us-dec", { entityId: US }));
    // EUR 1,000.00 at 1.0599 is 1,059.90; at 1.0700 it is 1,070.00.
    expect(w.store.journal(r.journalIds[0]!)!.lines.map((l) => [l.subledgerRecordId, l.functionalAmount, l.reportingAmount])).toEqual([[us, 1010n, 1010n], [undefined, -1010n, -1010n]]);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("each subledger revalues under its own module: receivables, payables, and banking for money in transit", async () => {
    const w = world();
    const ar = await openItem(w, "ar", { amount: 100000n });
    const bill = await openItem(w, "bill", { account: AP, amount: -120000n });
    const claim = await openItem(w, "claim", { account: CLAIMS, amount: -10000n });
    const transit = await openItem(w, "transit", { account: TRANSIT, amount: -50000n });
    const refundable = await openItem(w, "refundable", { account: REFUNDABLE, amount: -20000n });
    const r = done(await w.run("dec"));
    const byItem = new Map(revaluations(w).filter((j) => j.effectiveDate === "2026-12-31").flatMap((j) => j.lines.filter((l) => l.subledgerRecordId).map((l) => [l.subledgerRecordId!, [j.module, l.functionalAmount]] as const)));
    // The euro bill from the worked example: EUR 1,200.00 at 0.8350 is 1,002.00; at 0.8420, 1,010.40, a loss of 8.40.
    expect(byItem.get(bill)).toEqual(["payables", -840n]);
    expect(byItem.get(ar)).toEqual(["receivables", 700n]);
    expect(byItem.get(claim)).toEqual(["payables", -70n]);
    expect(byItem.get(transit)).toEqual(["bank", -350n]);
    expect(byItem.get(refundable)).toEqual(["receivables", -140n]);
    // One posting per module, each with its journal and its day-one journal.
    expect(r.parts).toBe(3);
    expect(net(w, UNREALIZED, DEC)).toBe(-(700n - 840n - 70n - 350n - 140n));
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("leaves out home-currency items, advances, non-refundable deposits, accounts flagged not monetary, and items with nothing open", async () => {
    const w = world();
    await openItem(w, "gbp", { amount: 100000n, currency: "GBP" });
    await openItem(w, "deposit", { account: DEPOSITS, amount: -20000n });
    await openItem(w, "advance", { account: ADVANCES, amount: 20000n });
    const paid = await openItem(w, "paid", { amount: 30000n });
    posted(await moveItem(w, "paid-in-full", paid, -30000n, "2026-12-10"));
    w.store.updateAccount(TRANSIT, { monetary: false });
    await openItem(w, "transit", { account: TRANSIT, amount: -50000n });
    // Paid after the period end: open on Dec 31, so it revalues.
    const later = await openItem(w, "later", { amount: 10000n });
    posted(await moveItem(w, "paid-in-jan", later, -10000n, "2027-01-05"));
    const r = done(await w.run("dec"));
    const [run] = await w.store.loadRevaluationRuns(JOB, UK, DEC);
    expect(run!.positions.map((p) => p.itemId)).toEqual([later]);
    expect(r.parts).toBe(1);
  });

  it("a rate that hasn't moved posts nothing, but the run is kept with what it read", async () => {
    const w = world();
    await openItem(w, "inv", { amount: 100000n, date: "2026-12-31" });
    const r = done(await w.run("dec"));
    expect([r.parts, r.journalIds]).toEqual([0, []]);
    const [run] = await w.store.loadRevaluationRuns(JOB, UK, DEC);
    expect(run!.positions).toHaveLength(1);
    expect(run!.positions[0]!.part).toBe(0);
  });

  it("a part-paid item revalues only what is still open", async () => {
    const w = world();
    const item = await openItem(w, "inv", { amount: 100000n });
    posted(await moveItem(w, "part", item, -40000n, "2026-12-10"));
    expect(itemBalance(w, item)).toEqual({ tx: 60000n, functional: 50100n });
    done(await w.run("dec"));
    // EUR 600.00 at 0.8420 is 505.20: 4.20 more than its 501.00.
    expect(itemBalance(w, item, "2026-12-31")).toEqual({ tx: 60000n, functional: 50520n });
    expect(itemBalance(w, item)).toEqual({ tx: 60000n, functional: 50100n });
  });

  it("revalues an item part-settled by a settlement, from what the settlement left open", async () => {
    const w = world();
    const inv = await openItem(w, "inv", { amount: 100000n });
    // A credit of EUR 250.00 at the invoice's rate, settled against it: no currency difference.
    const credit = await openItem(w, "credit", { amount: -25000n });
    posted(await w.engine.submit(post("settle", [], {
      source: { type: "test.settlement" },
      settlements: [{ id: "st-1", entityId: UK, type: "credit_note", debitItemId: inv, creditItemId: credit, amount: 25000n, functionalAmount: 20875n, date: "2026-12-05" }],
    })));
    done(await w.run("dec"));
    const [run] = await w.store.loadRevaluationRuns(JOB, UK, DEC);
    expect(run!.positions.map((p) => [p.itemId, p.tx, p.functional])).toEqual([[inv, 75000n, 62625n]]);
    // EUR 750.00 at 0.8420 is 631.50.
    expect(itemBalance(w, inv, "2026-12-31").functional - 20875n).toBe(63150n);
  });

  it("works in each currency's own decimals: yen with none, dinars with three", async () => {
    const w = world();
    // JPY 100,000 at 0.0055 is 550.00; at 0.0056, 560.00.
    const yen = await openItem(w, "yen", { amount: 100000n, currency: "JPY" });
    // KWD 1.234 at 2.6 is 3.21 (3.2084); at 2.55, 3.15 (3.1467).
    const dinar = await openItem(w, "dinar", { amount: 1234n, currency: "KWD" });
    done(await w.run("dec"));
    const lines = revaluations(w)[0]!.lines.filter((l) => l.subledgerRecordId);
    // Positions come in the order the items opened, then by ID.
    expect(lines.map((l) => [l.subledgerRecordId, l.txCurrency, l.txScale, l.functionalAmount])).toEqual([[dinar, "KWD", 3, -6n], [yen, "JPY", 0, 1000n]]);
    expect(itemBalance(w, yen, "2026-12-31").functional).toBe(56000n);
    expect(itemBalance(w, dinar, "2026-12-31").functional).toBe(315n);
  });

  it("refuses when an item's currency has no closing rate, naming it, and posts nothing", async () => {
    const w = world();
    await openItem(w, "inv", { amount: 100000n });
    await openItem(w, "usd", { amount: 10000n, currency: "USD", rate: "0.79" });
    const r = await w.run("dec");
    expect(codes(r)).toEqual(["RATE_MISSING"]);
    expect(r.status === "refused" && r.errors[0]!.message).toContain("USD");
    expect(revaluations(w)).toEqual([]);
  });

  it("uses the latest spot, daily or manual rate on or before the period end; monthly averages and contract rates aren't closing rates", async () => {
    const w = world();
    const item = await openItem(w, "inv", { amount: 100000n });
    w.store.addRate({ from: "EUR", to: "GBP", date: "2026-12-31", type: "monthly_average", rate: "0.8300", source: "test" });
    w.store.addRate({ from: "EUR", to: "GBP", date: "2026-12-31", type: "contract", rate: "0.9000", source: "test" });
    w.store.addRate({ from: "EUR", to: "GBP", date: "2026-12-31", type: "spot", rate: "0.8430", source: "test" });
    done(await w.run("dec"));
    expect(itemBalance(w, item, "2026-12-31").functional).toBe(84300n);
  });

  it("balances every fund: an item in a fund revalues in that fund, and an item split over two funds in each", async () => {
    const w = world({ withFunds: true });
    const op = { [FUND]: OPERATING }, grant = { [FUND]: GRANT };
    const one = await openItem(w, "one", { amount: 100000n, dims: grant });
    const split = await openItem(w, "split", { amount: 0n, lines: [{ amount: 60000n, dims: op }, { amount: 40000n, dims: grant }] });
    done(await w.run("dec"));
    const [rev, back] = revaluations(w);
    expect(rev!.lines.map((l) => [l.accountId, l.subledgerRecordId, l.dimensions[FUND], l.functionalAmount])).toEqual([
      [A.receivables, one, GRANT, 700n], [UNREALIZED, undefined, GRANT, -700n],
      [A.receivables, split, GRANT, 280n], [UNREALIZED, undefined, GRANT, -280n],
      [A.receivables, split, OPERATING, 420n], [UNREALIZED, undefined, OPERATING, -420n],
    ]);
    expect(back!.lines.map((l) => l.dimensions[FUND])).toEqual([GRANT, GRANT, GRANT, GRANT, OPERATING, OPERATING]);
    expect(rev!.lines.some((l) => l.engineLine !== undefined)).toBe(false);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("carries only the dimension values its lines need: a department retired since stays off, one the control account requires stays on", async () => {
    const w = world();
    const sales = await openItem(w, "sales", { amount: 100000n, dims: { [DEPT]: SALES_DEPT } });
    w.store.addAccount(account("acct-1110", "1110", "Receivables by department", "asset", { controlSubledger: "receivables", dimensionRules: { [DEPT]: "required" } }));
    SUBLEDGER["acct-1110"] = "receivables";
    const ops = await openItem(w, "ops", { account: "acct-1110", amount: 50000n, dims: { [DEPT]: OPS_DEPT } });
    // The sales department is retired after the invoice and before the month end.
    w.store.addDimensionValue({ id: SALES_DEPT, dimensionId: DEPT, code: "SALES", name: "Sales", activeFrom: "2020-01-01", activeTo: "2026-12-15", acceptsPostings: true, version: 2 });
    done(await w.run("dec"));
    const rev = revaluations(w).filter((j) => j.effectiveDate === "2026-12-31");
    const byItem = new Map(rev.flatMap((j) => j.lines.filter((l) => l.subledgerRecordId).map((l) => [l.subledgerRecordId!, l.dimensions] as const)));
    expect([byItem.get(sales), byItem.get(ops)]).toEqual([{}, { [DEPT]: OPS_DEPT }]);
    expect(rev.flatMap((j) => j.lines.filter((l) => l.accountId === UNREALIZED).map((l) => l.dimensions))).toEqual([{}, {}]);
  });

  it("an item recoded to another department revalues in the department that holds it now (review S6)", async () => {
    const w = world();
    w.store.addAccount(account("acct-1110", "1110", "Receivables by department", "asset", { controlSubledger: "receivables", dimensionRules: { [DEPT]: "required" } }));
    SUBLEDGER["acct-1110"] = "receivables";
    const item = await openItem(w, "inv", { account: "acct-1110", amount: 100000n, dims: { [DEPT]: SALES_DEPT } });
    // Recoded from sales to operations, both lines naming the item, at its own rate.
    posted(await w.engine.submit(post("recode", [journal([
      line("acct-1110", -100000n, { currency: "EUR", partyId: PARTY, subledgerRecordId: item, rate: "0.8350", dimensions: { [DEPT]: SALES_DEPT } }),
      line("acct-1110", 100000n, { currency: "EUR", partyId: PARTY, subledgerRecordId: item, rate: "0.8350", dimensions: { [DEPT]: OPS_DEPT } }),
    ], { entityId: UK, effectiveDate: "2026-12-10" })], { source: { type: "test.recode" } })));
    const r = done(await w.run("dec"));
    expect(w.store.journal(r.journalIds[0]!)!.lines.map((l) => [l.subledgerRecordId, l.dimensions, l.functionalAmount])).toEqual([
      [item, { [DEPT]: OPS_DEPT }, 700n], [undefined, {}, -700n],
    ]);
    expect(r.leftAlone).toEqual([]);
  });

  it("an item whose lines don't carry a value its account now requires is left alone and reported; the rest of the run posts", async () => {
    const w = world();
    const plain = await openItem(w, "plain", { amount: 100000n });
    w.store.addAccount(account("acct-1110", "1110", "Receivables by department", "asset", { controlSubledger: "receivables" }));
    SUBLEDGER["acct-1110"] = "receivables";
    const undept = await openItem(w, "undept", { account: "acct-1110", amount: 50000n });
    // The department becomes required after the item opened.
    w.store.updateAccount("acct-1110", { dimensionRules: { [DEPT]: "required" } });
    const r = done(await w.run("dec"));
    expect(w.store.journal(r.journalIds[0]!)!.lines.map((l) => l.subledgerRecordId)).toEqual([plain, undefined]);
    expect(r.leftAlone.map((x) => [x.reason, x.itemId, x.accountId, x.currency, x.tx, x.functional])).toEqual([["dimensions", undept, "acct-1110", "EUR", 50000n, 41750n]]);
    expect(r.leftAlone[0]!.message).toContain("DEPT");
  });

  it("reports what it leaves alone: balances on accounts nobody has classified, and balances in other book layers; the base layer revalues as if they weren't there (review S3)", async () => {
    const w = world();
    const inv = await openItem(w, "inv", { amount: 100000n });
    // A control account whose subledger the lists don't name, and that nobody has marked.
    w.store.addAccount(account("acct-1500", "1500", "Staff loans", "asset", { controlSubledger: "staff_loans" }));
    SUBLEDGER["acct-1500"] = "staff_loans";
    await openItem(w, "loan", { account: "acct-1500", amount: 30000n });
    // A tax-layer adjustment naming the invoice: EUR 500.00.
    posted(await w.engine.submit(post("tax-adj", [journal([
      line(A.receivables, 50000n, { currency: "EUR", partyId: PARTY, subledgerRecordId: inv, rate: "0.8350" }),
      line(A.sales, -50000n, { currency: "EUR", rate: "0.8350" }),
    ], { entityId: UK, effectiveDate: "2026-12-15", layerId: TAXADJ })], { source: { type: "test.adjustment" } })));
    const r = done(await w.run("dec"));
    // The base layer's EUR 1,000.00: +7.00, not +10.50 on EUR 1,500.00.
    expect(w.store.journal(r.journalIds[0]!)!.lines.map((l) => [l.subledgerRecordId, l.functionalAmount])).toEqual([[inv, 700n], [undefined, -700n]]);
    expect(w.store.journal(r.journalIds[0]!)!.layerId).toBe(BASE);
    expect(r.leftAlone.map((x) => [x.reason, x.accountId, x.layerId, x.currency, x.tx, x.functional])).toEqual([
      ["unclassified", "acct-1500", BASE, "EUR", 30000n, 25050n],
      ["layer", A.receivables, TAXADJ, "EUR", 50000n, 41750n],
    ]);
    expect(r.leftAlone.map((x) => x.message)).toEqual([expect.stringContaining("1500"), expect.stringContaining("TAX")]);
    // Marked monetary, the staff loan revalues on a rerun; the retry of that rerun reports the same.
    w.store.updateAccount("acct-1500", { monetary: true });
    const again = done(await w.run("dec-2"));
    expect(again.leftAlone.map((x) => x.reason)).toEqual(["layer"]);
    expect(done(await w.run("dec-2")).leftAlone).toEqual(again.leftAlone);
    expect(itemBalance(w, "item-loan", "2026-12-31").functional).toBe(25260n);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("refuses an item split over two funds with a settlement on it: which fund was paid isn't known", async () => {
    const w = world({ withFunds: true });
    const op = { [FUND]: OPERATING }, grant = { [FUND]: GRANT };
    const split = await openItem(w, "split", { amount: 0n, lines: [{ amount: 60000n, dims: op }, { amount: 40000n, dims: grant }] });
    const credit = await openItem(w, "credit", { amount: -10000n, dims: op });
    posted(await w.engine.submit(post("settle", [], {
      source: { type: "test.settlement" },
      settlements: [{ id: "st-1", entityId: UK, type: "credit_note", debitItemId: split, creditItemId: credit, amount: 10000n, functionalAmount: 8350n, date: "2026-12-05" }],
    })));
    const r = await w.run("dec");
    expect(codes(r)).toEqual(["REVALUATION_POSITION_SPLIT"]);
    expect(r.status === "refused" && r.errors[0]!.message).toContain(split);
    expect(revaluations(w)).toEqual([]);
  });

  it("refuses when the next period isn't open, and posts nothing: the engine never moves a date", async () => {
    const w = world();
    await openItem(w, "inv", { amount: 100000n });
    w.store.setPeriodStatus(UK, JAN, "closed");
    expect(codes(await w.run("closed"))).toEqual(["PERIOD_CLOSED"]);
    w.store.setPeriodStatus(UK, JAN, "not_yet_open");
    expect(codes(await w.run("not-open"))).toEqual(["PERIOD_NOT_OPEN"]);
    expect(revaluations(w)).toEqual([]);
    expect(await w.store.loadRevaluationRuns(JOB, UK, DEC)).toEqual([]);
    // A closed receivables module refuses its own part too.
    w.store.setPeriodStatus(UK, JAN, "open");
    w.store.setPeriodStatus(UK, DEC, "closed", "receivables");
    expect(codes(await w.run("ar-closed"))).toEqual(["PERIOD_CLOSED"]);
    expect(revaluations(w)).toEqual([]);
  });

  it("only close_periods or admin may run it; never an AI agent", async () => {
    const w = world();
    await openItem(w, "inv", { amount: 100000n });
    w.store.addPrincipal({ id: "p-closer", kind: "person", name: "Closer", roles: ["close_periods"] });
    expect(codes(await w.run("clerk", { principalId: CLERK }))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await w.run("controller", { principalId: CONTROLLER }))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await w.run("bot", { principalId: BOT }))).toEqual(["NOT_AUTHORIZED"]);
    expect(revaluations(w)).toEqual([]);
    expect(done(await w.run("closer", { principalId: "p-closer" })).runNumber).toBe(1);
  });

  it("refuses an adjustment period, and a period with no next period", async () => {
    const w = world();
    await openItem(w, "inv", { amount: 100000n });
    expect(codes(await w.run("adj", { periodId: "cal:2026:13" }))).toEqual(["REVALUATION_INVALID"]);
    expect(codes(await w.run("dec27", { periodId: "cal:2027:12" }))).toEqual(["PERIOD_NOT_FOUND"]);
  });
});

describe("runs: numbers, keys, parts, retries and reruns (LED-9, LED-12)", () => {
  it("a retry with the same key replays the same run and posts nothing new", async () => {
    const w = world();
    await openItem(w, "inv", { amount: 100000n });
    const first = done(await w.run("dec"));
    const count = w.store.allJournals().length;
    const again = done(await w.run("dec"));
    expect([again.runId, again.runNumber, again.journalIds, again.replay]).toEqual([first.runId, 1, first.journalIds, true]);
    expect(w.store.allJournals()).toHaveLength(count);
    expect(await w.store.loadRevaluationRuns(JOB, UK, DEC)).toHaveLength(1);
    // The parts sit under natural keys of job, entity, period, run and part, in the organization's scope.
    expect(w.store.findPosting("natural", revaluationPartKey(JOB, UK, DEC, 1, 1))?.journalIds).toEqual(first.journalIds);
  });

  it("a rerun after a late posting reverses the earlier run, its day-one journal too, and posts a new one", async () => {
    const w = world();
    const inv = await openItem(w, "inv", { amount: 100000n });
    const first = done(await w.run("dec"));
    // A bill dated in December arrives after the run.
    const bill = await openItem(w, "bill", { account: AP, amount: -120000n, date: "2026-12-10" });
    const second = done(await w.run("dec-again"));
    expect(second.runNumber).toBe(2);
    // Both of the first run's journals are reversed, each on its own date.
    expect(second.reversalJournalIds).toHaveLength(2);
    for (const id of first.journalIds) expect(w.store.isReversed(id)).toBe(true);
    const reversals = second.reversalJournalIds.map((id) => w.store.journal(id)!);
    expect(reversals.map((j) => [j.type, j.effectiveDate, j.reversesJournalId])).toEqual([
      ["reversal", "2026-12-31", first.journalIds[0]], ["reversal", "2027-01-01", first.journalIds[1]],
    ]);
    // Only the second run stands: the invoice and the bill at the closing rate on Dec 31, at their own rates from Jan 1.
    expect(itemBalance(w, inv, "2026-12-31").functional).toBe(84200n);
    expect(itemBalance(w, bill, "2026-12-31").functional).toBe(-101040n);
    expect([itemBalance(w, inv).functional, itemBalance(w, bill).functional]).toEqual([83500n, -100200n]);
    expect([net(w, UNREALIZED, DEC), net(w, UNREALIZED, JAN)]).toEqual([-700n + 840n, 700n - 840n]);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
    // A retry of the first run's key replays it as it was; it doesn't post again.
    const retry = done(await w.run("dec"));
    expect([retry.runNumber, retry.replay, retry.journalIds]).toEqual([1, true, first.journalIds]);
    expect(itemBalance(w, inv, "2026-12-31").functional).toBe(84200n);
  });

  it("splits a run into parts of bounded size, each its own posting under its natural key", async () => {
    const w = world({ partSize: 2 });
    const items = [];
    for (let i = 0; i < 5; i++) items.push(await openItem(w, `inv${i}`, { amount: 10000n * BigInt(i + 1) }));
    const r = done(await w.run("dec"));
    expect(r.parts).toBe(3);
    for (let k = 1; k <= 3; k++) {
      const p = w.store.findPosting("natural", revaluationPartKey(JOB, UK, DEC, 1, k))!;
      expect(p.journalIds).toHaveLength(2);
      expect(w.store.journal(p.journalIds[0]!)!.lines).toHaveLength(k === 3 ? 2 : 4);
    }
    for (const id of items) expect(itemBalance(w, id, "2026-12-31").tx).toBeGreaterThan(0n);
    expect(net(w, UNREALIZED, DEC)).toBe(-(70n + 140n + 210n + 280n + 350n));
  });

  it("a back-dated journal on an item the run read, landing before a part commits, refuses that part; one dated later doesn't", async () => {
    const w = world({ partSize: 1 });
    const a = await openItem(w, "a", { amount: 100000n });
    const b = await openItem(w, "b", { amount: 50000n });
    // Dated after the period end: the run didn't read it, so it doesn't matter.
    interleave(w, (k) => k === revaluationPartKey(JOB, UK, DEC, 1, 1), () => moveItem(w, "jan", a, -10000n, "2027-01-04"));
    done(await w.run("first"));
    // Dated on or before the period end, on an item the run read: the run is stale.
    interleave(w, (k) => k === revaluationPartKey(JOB, UK, DEC, 2, 2), () => moveItem(w, "dec", b, -10000n, "2026-12-20"));
    const r = await w.run("second");
    expect(codes(r)).toEqual(["REVALUATION_STALE"]);
    // Part 1 posted, part 2 didn't. A new run reverses part 1 and posts both again.
    expect(w.store.findPosting("natural", revaluationPartKey(JOB, UK, DEC, 2, 1))).toBeDefined();
    expect(w.store.findPosting("natural", revaluationPartKey(JOB, UK, DEC, 2, 2))).toBeUndefined();
    const third = done(await w.run("third"));
    expect(third.runNumber).toBe(3);
    expect(itemBalance(w, b, "2026-12-31")).toEqual({ tx: 40000n, functional: 33680n });
    expect(itemBalance(w, a, "2026-12-31")).toEqual({ tx: 100000n, functional: 84200n });
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("a posting that lands between the read and the start makes the run read again, so the run holds it", async () => {
    const w = world();
    await openItem(w, "a", { amount: 100000n });
    let late = "";
    // The run starts under the caller's key; just before that commit, a December item arrives.
    interleave(w, (k) => k === "dec", async () => { late = await openItem(w, "late", { amount: 5000n, date: "2026-12-30" }); });
    const r = done(await w.run("dec"));
    const [run] = await w.store.loadRevaluationRuns(JOB, UK, DEC);
    expect([r.runNumber, run!.positions.map((p) => p.itemId)]).toEqual([1, ["item-a", late]]);
    // EUR 50.00 at 0.8420 is 42.10; it opened at the day's 0.8333, for 41.67.
    expect(itemBalance(w, late, "2026-12-31").functional).toBe(4210n);
  });

  it("a new item dated in the period, landing before a part commits, refuses that part: the run read its account", async () => {
    const w = world();
    await openItem(w, "a", { amount: 100000n });
    interleave(w, (k) => k === revaluationPartKey(JOB, UK, DEC, 1, 1), () => openItem(w, "late", { amount: 5000n, date: "2026-12-30" }));
    expect(codes(await w.run("dec"))).toEqual(["REVALUATION_STALE"]);
    expect(revaluations(w)).toEqual([]);
  });

  it("a rerun that can't reverse the earlier run is refused whole: no run is kept, and the earlier run stands (review S4)", async () => {
    const w = world();
    const inv = await openItem(w, "inv", { amount: 100000n });
    const first = done(await w.run("dec"));
    // Settled in full by a credit dated in December: a rerun has nothing to revalue, so no part of its own to check.
    const credit = await openItem(w, "credit", { amount: -100000n, date: "2026-12-20", rate: "0.8350" });
    posted(await w.engine.submit(post("settle", [], {
      source: { type: "test.settlement" },
      settlements: [{ id: "st-1", entityId: UK, type: "credit_note", debitItemId: inv, creditItemId: credit, amount: 100000n, functionalAmount: 83500n, date: "2026-12-20" }],
    })));
    w.store.setPeriodStatus(UK, JAN, "closed");
    const count = w.store.allJournals().length;
    expect(codes(await w.run("dec-again"))).toEqual(["PERIOD_CLOSED"]);
    expect(w.store.allJournals()).toHaveLength(count);
    expect((await w.store.loadRevaluationRuns(JOB, UK, DEC)).map((x) => x.runNumber)).toEqual([1]);
    for (const id of first.journalIds) expect(w.store.isReversed(id)).toBe(false);
    // With January open again, the same request replaces the first run: nothing is left to revalue.
    w.store.setPeriodStatus(UK, JAN, "open");
    const again = done(await w.run("dec-again"));
    expect([again.runNumber, again.parts, again.journalIds, again.reversalJournalIds.length]).toEqual([2, 0, [], 2]);
    expect([net(w, UNREALIZED, DEC), net(w, UNREALIZED, JAN)]).toEqual([0n, 0n]);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("a rerun reverses every part of the earlier run in one posting with its start, or nothing: a closed payables January refuses it whole", async () => {
    const w = world();
    await openItem(w, "inv", { amount: 100000n });
    await openItem(w, "bill", { account: AP, amount: -120000n, date: "2026-12-10" });
    const first = done(await w.run("dec"));
    expect(first.parts).toBe(2);
    w.store.setPeriodStatus(UK, JAN, "closed", "payables");
    expect(codes(await w.run("dec-again"))).toEqual(["PERIOD_CLOSED"]);
    for (const id of first.journalIds) expect(w.store.isReversed(id)).toBe(false);
    expect(await w.store.loadRevaluationRuns(JOB, UK, DEC)).toHaveLength(1);
    w.store.setPeriodStatus(UK, JAN, "open", "payables");
    const again = done(await w.run("dec-again"));
    const [run2] = (await w.store.loadRevaluationRuns(JOB, UK, DEC)).filter((x) => x.runNumber === 2);
    // The four reversals are the journals of the posting that started run 2.
    expect(new Set(again.reversalJournalIds.map((id) => w.store.journal(id)!.postingId))).toEqual(new Set([run2!.postingId]));
    expect(again.reversalJournalIds.map((id) => w.store.journal(id)!.reversesJournalId).sort()).toEqual([...first.journalIds].sort());
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("two reruns at once: the second built its start before the first finished; as it commits, the engine builds it again and it reverses the first's journals (#124)", async () => {
    const w = world();
    const inv = await openItem(w, "inv", { amount: 100000n });
    const first = done(await w.run("one"));
    let second: RevaluationResult | undefined;
    // Run "two" starts and finishes after run "three" built its start from what stood (run 1), before that start commits.
    interleave(w, (k) => k === "three", async () => { second = await w.run("two"); });
    const third = done(await w.run("three"));
    const two = done(second!);
    expect([two.runNumber, third.runNumber]).toEqual([2, 3]);
    expect(two.reversalJournalIds.map((id) => w.store.journal(id)!.reversesJournalId)).toEqual(first.journalIds);
    expect(third.reversalJournalIds.map((id) => w.store.journal(id)!.reversesJournalId)).toEqual(two.journalIds);
    expect(revaluations(w).filter((j) => !w.store.isReversed(j.id)).map((j) => j.id)).toEqual(third.journalIds);
    expect(itemBalance(w, inv, "2026-12-31").functional).toBe(84200n);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("two reruns at once: one that read what stands before the other finished, and checks its start after, is built again and reverses the other's journals; both succeed (#124)", async () => {
    const w = world();
    const inv = await openItem(w, "inv", { amount: 100000n });
    const first = done(await w.run("one"));
    let second: RevaluationResult | undefined;
    // The gate: the engine has read what stands for run "three" (run 1's journals). Run "two" starts and finishes
    // before run "three" checks its start against that read.
    const load = w.store.loadStandingRevaluationJournals.bind(w.store);
    let armed = false;
    w.store.loadStandingRevaluationJournals = async (job, entityId, periodId) => {
      const found = await load(job, entityId, periodId);
      if (armed) { armed = false; second = await w.run("two"); }
      return found;
    };
    armed = true;
    const third = done(await w.run("three"));
    const two = done(second!);
    expect([two.runNumber, third.runNumber]).toEqual([2, 3]);
    expect(two.reversalJournalIds.map((id) => w.store.journal(id)!.reversesJournalId)).toEqual(first.journalIds);
    expect(third.reversalJournalIds.map((id) => w.store.journal(id)!.reversesJournalId)).toEqual(two.journalIds);
    expect(revaluations(w).filter((j) => !w.store.isReversed(j.id)).map((j) => j.id)).toEqual(third.journalIds);
    expect(itemBalance(w, inv, "2026-12-31").functional).toBe(84200n);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("a rerun that finds, each time it commits, that another rerun changed what stands is refused with one clear reason, and keeps nothing (#124)", async () => {
    const w = world();
    await openItem(w, "inv", { amount: 100000n });
    done(await w.run("one"));
    // Each time run "late" commits its start, another rerun has just finished.
    let others = 0;
    const commit = w.store.commit.bind(w.store);
    w.store.commit = async (plan, work) => {
      if (others < 10 && plan.keys.some((k) => k.key === "late")) { others++; done(await w.run(`other-${others}`)); }
      return commit(plan, work);
    };
    const r = await w.run("late");
    expect(codes(r)).toEqual(["REVALUATION_BUSY"]);
    expect(r.status === "refused" && r.errors[0]!.message).toMatch(/changed what stands each time .* may still be posting\. Run this one again when it has finished/);
    // Its start never committed: the runs are run 1 and the others, and the last of them stands.
    expect((await w.store.loadRevaluationRuns(JOB, UK, DEC)).map((x) => x.runNumber)).toEqual(Array.from({ length: others + 1 }, (_, i) => i + 1));
    expect(revaluations(w).filter((j) => !w.store.isReversed(j.id))).toHaveLength(2);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  /**
   * Run "two" is a rerun of five parts, one item each, that posts a part only when given a turn. Run "three"
   * then reruns. Each time its start reaches its commit, run "two" posts one more part first, `turns` times
   * in all. After that, run "two" posts the rest freely (review of #128, P1 and P3).
   */
  async function rerunWhileAnotherPosts(turns: number) {
    const w = world({ partSize: 1 });
    const items: Id[] = [];
    for (let i = 0; i < 5; i++) items.push(await openItem(w, `inv${i}`, { amount: 10000n * BigInt(i + 1) }));
    done(await w.run("one"));
    const queue: { go: () => void; posted: Promise<unknown> }[] = [];
    let queued: () => void = () => {};
    let free = false;
    const submit = w.engine.submit.bind(w.engine);
    w.engine.submit = async (req: PostingRequest): Promise<PostingResult> => {
      if (free || req.mode !== "post" || !req.key.startsWith(`${JOB}:${UK}:${DEC}:run:2:part:`)) return submit(req);
      let go!: () => void;
      let done!: (r: PostingResult) => void;
      const turn = new Promise<void>((r) => { go = r; });
      queue.push({ go, posted: new Promise<PostingResult>((r) => { done = r; }) });
      queued();
      await turn;
      const r = await submit(req);
      done(r);
      return r;
    };
    const waitQueued = async () => { while (!queue.length) await new Promise<void>((r) => { queued = r; }); };
    const two = w.run("two");
    await waitQueued();
    let given = 0;
    const commit = w.store.commit.bind(w.store);
    w.store.commit = async (plan, work) => {
      if (given < turns && plan.keys.some((k) => k.key === "three")) {
        given++;
        await waitQueued();
        const t = queue.shift()!;
        t.go();
        await t.posted;
      }
      return commit(plan, work);
    };
    const three = await w.run("three");
    free = true;
    while (queue.length) queue.shift()!.go();
    return { w, items, two: await two, three, given };
  }

  it("a rerun that starts while another posts its parts, one part landing each time it reaches its commit, is told the other may still be posting; the other finishes and stands (review of #128, P1)", async () => {
    const { w, items, two, three, given } = await rerunWhileAnotherPosts(3);
    expect(given).toBe(3);
    expect(codes(three)).toEqual(["REVALUATION_BUSY"]);
    const message = three.status === "refused" ? three.errors[0]!.message : "";
    expect(message).toContain("may still be posting");
    expect(message).not.toContain("finished first");
    // Run 3's start never committed; run 2 posted all five parts and stands alone.
    const run2 = done(two);
    expect([run2.runNumber, run2.parts, run2.journalIds.length]).toEqual([2, 5, 10]);
    expect((await w.store.loadRevaluationRuns(JOB, UK, DEC)).map((x) => x.runNumber)).toEqual([1, 2]);
    expect(revaluations(w).filter((j) => !w.store.isReversed(j.id)).map((j) => j.id)).toEqual(run2.journalIds);
    // EUR 100.00 to 500.00 at 0.8420.
    expect(items.map((id) => itemBalance(w, id, "2026-12-31").functional)).toEqual([8420n, 16840n, 25260n, 33680n, 42100n]);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("a rerun whose commit finds that one more part of another run has landed checks again under the locks, reverses that part too and wins; the other's next part is refused (review of #128, P3)", async () => {
    const { w, items, two, three, given } = await rerunWhileAnotherPosts(1);
    expect(given).toBe(1);
    const run3 = done(three);
    expect(run3.runNumber).toBe(3);
    // Run 2's part 1 landed before run 3's start committed: the start reverses it, in the same commit.
    const part1 = w.store.findPosting("natural", revaluationPartKey(JOB, UK, DEC, 2, 1))!;
    expect(run3.reversalJournalIds.map((id) => w.store.journal(id)!.reversesJournalId)).toEqual(part1.journalIds);
    expect(codes(two)).toEqual(["REVALUATION_SUPERSEDED"]);
    expect(two.status === "refused" && two.errors[0]!.message).toContain("Run 3");
    expect(w.store.findPosting("natural", revaluationPartKey(JOB, UK, DEC, 2, 2))).toBeUndefined();
    expect(revaluations(w).filter((j) => !w.store.isReversed(j.id)).map((j) => j.id)).toEqual(run3.journalIds);
    expect(items.map((id) => itemBalance(w, id, "2026-12-31").functional)).toEqual([8420n, 16840n, 25260n, 33680n, 42100n]);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("two runs at once: the later one wins, the earlier one's remaining parts are refused, and only one run's journals stand", async () => {
    const w = world({ partSize: 1 });
    const a = await openItem(w, "a", { amount: 100000n });
    const b = await openItem(w, "b", { amount: 50000n });
    let second: RevaluationResult | undefined;
    // The second run starts and finishes between the first run's two parts.
    interleave(w, (k) => k === revaluationPartKey(JOB, UK, DEC, 1, 2), async () => { second = await w.run("two"); });
    const first = await w.run("one");
    expect(codes(first)).toEqual(["REVALUATION_SUPERSEDED"]);
    expect(done(second!).runNumber).toBe(2);
    // Run 1's part 1 is reversed; its part 2 never posted.
    const part1 = w.store.findPosting("natural", revaluationPartKey(JOB, UK, DEC, 1, 1))!;
    for (const id of part1.journalIds) expect(w.store.isReversed(id)).toBe(true);
    expect(w.store.findPosting("natural", revaluationPartKey(JOB, UK, DEC, 1, 2))).toBeUndefined();
    expect(itemBalance(w, a, "2026-12-31").functional).toBe(84200n);
    expect(itemBalance(w, b, "2026-12-31").functional).toBe(42100n);
    expect(net(w, UNREALIZED, DEC)).toBe(-1050n);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });
});

describe("the engine holds revaluation journals to their run (LED-9)", () => {
  /** A hand-built part 1 of run 1, posting `lines` on Dec 31 and their mirror on Jan 1. */
  function handBuilt(runId: Id, lines: DraftLine[], extra: Partial<PostingRequest> = {}): PostingRequest {
    const neg = (l: DraftLine): DraftLine => ({ ...l, functionalAmount: -(l.functionalAmount ?? 0n) });
    return {
      mode: "post", key: revaluationPartKey(JOB, UK, DEC, 1, 1), keyScope: "natural", principalId: MICHAEL,
      source: { type: JOB, id: runId, version: 1 }, module: "receivables",
      revaluation: { job: JOB, entityId: UK, periodId: DEC, runId, part: 1 },
      journals: [
        { entityId: UK, effectiveDate: "2026-12-31", type: "revaluation", lines },
        { entityId: UK, effectiveDate: "2027-01-01", type: "revaluation", lines: lines.map(neg) },
      ],
      ...extra,
    };
  }

  it("refuses a revaluation journal outside a run, from another flow, or by someone without the role", async () => {
    const w = world();
    const item = await openItem(w, "inv", { amount: 100000n });
    const lines = [
      line(A.receivables, 0n, { currency: "EUR", functionalAmount: 700n, partyId: PARTY, subledgerRecordId: item }),
      line(UNREALIZED, 0n, { functionalAmount: -700n, partyId: PARTY }),
    ];
    // Not part of a run.
    expect(codes(await w.engine.submit(post("manual", [journal(lines, { entityId: UK, effectiveDate: "2026-12-31", type: "revaluation" })], { source: { type: "test.document" } }))))
      .toContain("JOURNAL_TYPE_NOT_ALLOWED");
    // A run that doesn't exist.
    expect(codes(await w.engine.submit(handBuilt("run-nope", lines)))).toEqual(["REVALUATION_INVALID"]);
    // Another source.
    expect(codes(await w.engine.submit(handBuilt("run-nope", lines, { source: { type: "manual_journal" } })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    // A clerk.
    expect(codes(await w.engine.submit(handBuilt("run-nope", lines, { principalId: CLERK })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    // A transaction amount on a revaluation line.
    expect(codes(await w.engine.submit(handBuilt("run-nope", [line(A.receivables, 100n, { currency: "EUR", partyId: PARTY, subledgerRecordId: item }), line(UNREALIZED, -100n, { currency: "EUR" })]))))
      .toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(revaluations(w)).toEqual([]);
  });

  it("refuses a part that posts anything but what its run computed, or posts it under another key", async () => {
    const w = world();
    const item = await openItem(w, "inv", { amount: 100000n });
    const lines = (n: bigint, account: Id = UNREALIZED) => [
      line(A.receivables, 0n, { currency: "EUR", functionalAmount: n, partyId: PARTY, subledgerRecordId: item }),
      line(account, 0n, { functionalAmount: -n, partyId: PARTY }),
    ];
    const outcomes: string[][] = [];
    // Before the run's own part 1 commits, hand-built ones try its key with other lines.
    interleave(w, (k) => k === revaluationPartKey(JOB, UK, DEC, 1, 1), async () => {
      const [run] = await w.store.loadRevaluationRuns(JOB, UK, DEC);
      outcomes.push(codes(await w.engine.submit(handBuilt(run!.id, lines(800n)))));
      outcomes.push(codes(await w.engine.submit(handBuilt(run!.id, lines(700n, A.supplies)))));
      // Exactly what the run computed, under a key of the caller's own.
      const exact = revaluationJournals(w.store, run!, 1);
      if ("error" in exact) throw new Error(show(exact));
      outcomes.push(codes(await w.engine.submit({ ...handBuilt(run!.id, []), key: "mine", keyScope: undefined, journals: exact.journals })));
    });
    const r = done(await w.run("dec"));
    expect(outcomes).toEqual([["REVALUATION_INVALID"], ["REVALUATION_INVALID"], ["REVALUATION_INVALID"]]);
    // Only the run's own part posted.
    expect(revaluations(w).map((j) => j.id)).toEqual(r.journalIds);
    expect(itemBalance(w, item, "2026-12-31").functional).toBe(84200n);
  });

  it("never reverses a revaluation journal or its day-one journal by hand, not even for an admin: only a later run's start does (review S1)", async () => {
    const w = world();
    const item = await openItem(w, "inv", { amount: 100000n });
    const r = done(await w.run("dec"));
    for (const id of r.journalIds) {
      for (const who of [MICHAEL, CLERK]) {
        expect(codes(await w.engine.reverse({ journalId: id, key: `undo-${who}-${id}`, principalId: who }))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
      }
      expect(w.store.isReversed(id)).toBe(false);
    }
    // Nor in a part's posting.
    const [run] = await w.store.loadRevaluationRuns(JOB, UK, DEC);
    const asPart = { ...handBuilt(run!.id, []), key: "as-part", keyScope: undefined, journals: r.journalIds.map((id) => reversalDraft(w.store.journal(id)!)) };
    expect(codes(await w.engine.submit(asPart))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    // The day-one promise holds: the item is back at its own rate from Jan 1.
    expect(itemBalance(w, item)).toEqual({ tx: 100000n, functional: 83500n });
  });

  it("a run's start reverses what earlier runs of its period left standing, which the engine works out; reads through a journal the entity has; and splits into proper parts", async () => {
    const w = world();
    const item = await openItem(w, "inv", { amount: 100000n });
    const first = done(await w.run("dec"));
    const [run1] = await w.store.loadRevaluationRuns(JOB, UK, DEC);
    const [rev, back] = first.journalIds.map((id) => w.store.journal(id)!);
    /** A start of a new run by hand, with what run 1 read (nothing has changed since). */
    const start = (key: string, journals: DraftJournal[], over: Partial<NonNullable<NonNullable<PostingRequest["revaluation"]>["start"]>> = {}, periodId = DEC): PostingRequest => ({
      mode: "post", key, principalId: MICHAEL, source: { type: JOB, id: `run-${key}` }, journals,
      revaluation: { job: JOB, entityId: UK, periodId, runId: `run-${key}`, start: { readThrough: run1!.readThrough, rates: run1!.rates, positions: run1!.positions, parts: run1!.parts, ...over } },
    });
    // A start brings no journals of its own, not even the reversals: the engine works those out (#124).
    for (const journals of [[reversalDraft(back!)], [reversalDraft(rev!), reversalDraft(back!)]]) {
      const r = await w.engine.submit(start(`own-${journals.length}`, journals));
      expect(codes(r)).toEqual(["REVALUATION_INVALID"]);
      expect(r.status === "refused" && r.errors[0]!.field).toBe("journals");
    }
    // Nothing a journal hasn't been posted through, and parts as the closing rate splits them (review N2).
    expect(codes(await w.engine.submit(start("far", [], { readThrough: run1!.readThrough + 100 })))).toEqual(["REVALUATION_INVALID"]);
    expect(codes(await w.engine.submit(start("parts", [], { parts: 2 })))).toEqual(["REVALUATION_INVALID"]);
    expect(codes(await w.engine.submit(start("unparted", [], { positions: run1!.positions.map((p) => ({ ...p, part: 0 })) })))).toEqual(["REVALUATION_INVALID"]);
    // Nothing rides along on a revaluation posting (review N1).
    expect(codes(await w.engine.submit({ ...start("extra", []), settlements: [{ id: "st-x", entityId: UK, type: "credit_note", debitItemId: item, creditItemId: item, amount: 1n, functionalAmount: 1n, date: "2026-12-31" }] })))
      .toContain("REVALUATION_INVALID");
    expect(await w.store.loadRevaluationRuns(JOB, UK, DEC)).toHaveLength(1);
    for (const j of [rev!, back!]) expect(w.store.isReversed(j.id)).toBe(false);
    // November's start reverses nothing of December's.
    expect(posted(await w.engine.submit(start("nov", [], { positions: [], rates: {}, parts: 0 }, NOV))).journalIds).toEqual([]);
    for (const j of [rev!, back!]) expect(w.store.isReversed(j.id)).toBe(false);
    // December's starts run 2, and run 1 is reversed in the same commit, each journal on its own date.
    const started = posted(await w.engine.submit(start("exact", [])));
    expect(started.journalIds.map((id) => w.store.journal(id)!.reversesJournalId)).toEqual([rev!.id, back!.id]);
    expect(started.journalIds.map((id) => w.store.journal(id)!.effectiveDate)).toEqual(["2026-12-31", "2027-01-01"]);
    expect((await w.store.loadRevaluationRuns(JOB, UK, DEC)).map((x) => x.runNumber)).toEqual([1, 2]);
    // Its parts never posted; the next run stands alone.
    expect(done(await w.run("dec-3")).reversalJournalIds).toEqual([]);
    expect(itemBalance(w, item, "2026-12-31").functional).toBe(84200n);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });
});
