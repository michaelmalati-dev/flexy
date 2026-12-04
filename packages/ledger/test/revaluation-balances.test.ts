// Period-end revaluation of balances with no open items (LED-9): a bank
// account, a loan or another monetary account in a foreign currency moves to
// its value at the closing rate, with no reversal. Cash and bank accounts
// revalue under banking, the rest under the general ledger. Tax accounts are
// left out: tax is owed at the amount fixed on the tax date. Non-monetary
// accounts (equipment, stock, prepaid expenses, deferred revenue) stay at
// their historical rate, and an account nobody has classified is reported,
// not revalued. Balances carry forward, so runs go in period order
// (SPEC_REVALUATION.md).

import { describe, expect, it } from "vitest";
import {
  RevaluationService, checkInvariants, revaluationPartKey, trialBalance,
  type Account, type DraftLine, type Id, type PostingRequest, type PostingResult, type RevaluationResult,
} from "../src";
import { A, BASE, CLERK, DEC, FUND, GRANT, MICHAEL, OPERATING, TAXADJ, UK, US, journal, line, post, setup } from "./fixtures";

const JAN = "cal:2027:1", FEB = "cal:2027:2";
const LOAN = "acct-2500", VAT = "acct-2200", DEPOSITS = "acct-2300", UNREALIZED = "acct-7910";
const JOB = "revaluation.balances";
type World = ReturnType<typeof world>;

function account(id: string, code: string, name: string, type: Account["type"], extra: Partial<Account> = {}): Account {
  return { id, code, name, type, statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1, ...extra };
}

/** The fixture company: the euro bank is a bank account, a euro loan, a VAT account, the unrealized account on both entities, and rates for Dec 31 and Jan 31. */
function world(options: { withFunds?: boolean; partSize?: number } = {}) {
  const s = setup({ withFunds: options.withFunds === true });
  s.store
    .updateAccount(A.eurBank, { detailType: "bank" })
    .addAccount(account(LOAN, "2500", "Euro loan", "liability", { fixedCurrency: "EUR", detailType: "loan" }))
    .addAccount(account(VAT, "2200", "VAT payable", "liability"))
    .addAccount(account(DEPOSITS, "2300", "Customer deposits", "liability", { controlSubledger: "customer_deposits" }))
    .addAccount(account(UNREALIZED, "7910", "Unrealized currency gains and losses", "expense"))
    .addTaxCode("VAT20", { name: "VAT 20%", kind: "taxable", components: [{ id: "vat", name: "VAT", authority: "HMRC", accountId: VAT, rates: [{ from: "2020-01-01", rate: "0.2" }] }] })
    .addRate({ from: "EUR", to: "USD", date: "2026-12-31", type: "daily", rate: "1.0700", source: "test" })
    .addRate({ from: "EUR", to: "USD", date: "2027-01-31", type: "daily", rate: "1.0800", source: "test" })
    .addRate({ from: "EUR", to: "GBP", date: "2026-12-31", type: "daily", rate: "0.8420", source: "test" });
  for (const e of [US, UK]) {
    s.store.addEntity({ ...s.store.entity(e)!, unrealizedFxAccountId: UNREALIZED });
    s.store.setPeriodStatus(e, JAN, "open");
  }
  const service = new RevaluationService(s.store, s.engine, { partSize: options.partSize });
  const run = (key: string, extra: { entityId?: Id; periodId?: Id; principalId?: Id } = {}) =>
    service.revalueBalances({ key, principalId: extra.principalId ?? MICHAEL, entityId: extra.entityId ?? US, periodId: extra.periodId ?? DEC });
  return { ...s, service, run };
}

const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function codes(r: PostingResult | RevaluationResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function done(r: RevaluationResult): Extract<RevaluationResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
}
function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
}
/** Euros into (or out of) an account, against equity, at the day's rate or a stated one. */
async function euros(w: World, key: string, accountId: Id, amount: bigint, date: string, extra: Partial<DraftLine> = {}, entityId: Id = US) {
  return posted(await w.engine.submit(post(key, [journal([
    line(accountId, amount, { currency: "EUR", ...extra }), line(A.equity, -amount, { currency: "EUR", ...extra }),
  ], { entityId, effectiveDate: date })])));
}
function net(w: World, accountId: Id, through?: string, entityId: Id = US) {
  let tx = 0n, functional = 0n;
  for (const j of w.store.allJournals()) {
    if (j.entityId !== entityId || (through && j.effectiveDate > through)) continue;
    for (const l of j.lines) if (l.accountId === accountId) { tx += l.txAmount; functional += l.functionalAmount; }
  }
  return { tx, functional };
}
const revaluations = (w: World) => w.store.allJournals().filter((j) => j.type === "revaluation");

describe("balances with no open items revalue at the closing rate, with no reversal (LED-9)", () => {
  it("a euro bank account in a US entity: 1,059.90 becomes 1,070.00 on Dec 31, and stays", async () => {
    const w = world();
    await euros(w, "in", A.eurBank, 100000n, "2026-12-03");
    expect(net(w, A.eurBank)).toEqual({ tx: 100000n, functional: 105990n });
    const r = done(await w.run("dec"));
    expect([r.runNumber, r.parts, r.journalIds.length]).toEqual([1, 1, 1]);
    const j = w.store.journal(r.journalIds[0]!)!;
    expect([j.type, j.effectiveDate, j.module, j.source]).toEqual(["revaluation", "2026-12-31", "bank", { type: JOB, id: r.runId, version: 1 }]);
    // The line names the account it revalues; its other side is the unrealized account. USD is the reporting currency too.
    expect(j.lines.map((l) => [l.accountId, l.txCurrency, l.txAmount, l.functionalAmount, l.reportingAmount, l.subledgerRecordId])).toEqual([
      [A.eurBank, "EUR", 0n, 1010n, 1010n, undefined], [UNREALIZED, "USD", 0n, -1010n, -1010n, undefined],
    ]);
    // No day-one journal: the bank stays at its closing-rate value.
    expect(net(w, A.eurBank)).toEqual({ tx: 100000n, functional: 107000n });
    expect(revaluations(w)).toHaveLength(1);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("the next month starts from the revalued balance", async () => {
    const w = world();
    await euros(w, "in", A.eurBank, 100000n, "2026-12-03");
    done(await w.run("dec"));
    w.store.setPeriodStatus(US, FEB, "open");
    const jan = done(await w.run("jan", { periodId: JAN }));
    // 1,070.00 to 1,080.00: 10.00, not 20.10.
    expect(w.store.journal(jan.journalIds[0]!)!.lines.map((l) => l.functionalAmount)).toEqual([1000n, -1000n]);
    expect(net(w, A.eurBank)).toEqual({ tx: 100000n, functional: 108000n });
  });

  it("clears the residue that money in and out at different rates leaves: nothing in euros, something in dollars", async () => {
    const w = world();
    await euros(w, "in", A.eurBank, 100000n, "2026-12-03");
    await euros(w, "out", A.eurBank, -100000n, "2026-12-20", { rate: "1.08" });
    expect(net(w, A.eurBank)).toEqual({ tx: 0n, functional: -2010n });
    done(await w.run("dec"));
    expect(net(w, A.eurBank)).toEqual({ tx: 0n, functional: 0n });
  });

  it("a euro loan revalues under the general ledger; the next period need not be open", async () => {
    const w = world();
    await euros(w, "loan", LOAN, -500000n, "2026-12-03");
    w.store.setPeriodStatus(US, JAN, "not_yet_open");
    const r = done(await w.run("dec"));
    const j = w.store.journal(r.journalIds[0]!)!;
    // EUR 5,000.00: 5,299.50 owed, 5,350.00 at the closing rate, a 50.50 loss.
    expect([j.module, j.lines.map((l) => [l.accountId, l.functionalAmount])]).toEqual(["gl", [[LOAN, -5050n], [UNREALIZED, 5050n]]]);
  });

  it("leaves out tax accounts, income, expense and equity, accounts flagged not monetary, control accounts, and home-currency balances", async () => {
    const w = world();
    // Tax charged in euros: owed at the amount fixed on the tax date, so not revalued.
    // EUR 10.00 at 1.0599 is 10.60.
    posted(await w.engine.submit(post("vat", [journal([line(VAT, -1000n, { currency: "EUR", taxCode: "VAT20" }), line(A.cash, 1060n)], { entityId: US })])));
    await euros(w, "sales", A.sales, -20000n, "2026-12-03");
    w.store.updateAccount(LOAN, { monetary: false });
    await euros(w, "loan", LOAN, -500000n, "2026-12-03");
    posted(await w.engine.submit(post("usd", [journal([line(A.cash, 10000n), line(A.equity, -10000n)], { entityId: US })])));
    const r = done(await w.run("dec"));
    expect([r.parts, r.journalIds]).toEqual([0, []]);
    const [run] = await w.store.loadRevaluationRuns(JOB, US, DEC);
    expect(run!.positions).toEqual([]);
  });

  it("leaves out a registration's not-yet-due account too, which no component names (LED-15)", async () => {
    const w = world();
    const PENDING = "acct-2201";
    // Flagged monetary, so only its being a tax account keeps it out.
    w.store.addAccount(account(PENDING, "2201", "VAT not yet due", "liability", { monetary: true }))
      .addTaxRegistration({ id: "reg-us-hmrc", entityId: US, authority: "HMRC", validFrom: "2020-01-01", dueOn: "payment", notYetDueAccountId: PENDING, version: 1 });
    // EUR 10.00 of VAT waiting for its payment, at 1.0599: owed at the amount fixed on the tax date when it falls due.
    posted(await w.engine.submit(post("pending", [journal([line(PENDING, -1000n, { currency: "EUR", taxCode: "VAT20" }), line(A.cash, 1060n)], { entityId: US })])));
    const r = done(await w.run("dec"));
    expect([r.parts, r.journalIds]).toEqual([0, []]);
    expect(net(w, PENDING)).toEqual({ tx: -1000n, functional: -1060n });
  });

  it("a rerun reverses the earlier run and posts again", async () => {
    const w = world();
    await euros(w, "in", A.eurBank, 100000n, "2026-12-03");
    const first = done(await w.run("dec"));
    await euros(w, "late", A.eurBank, 50000n, "2026-12-28");
    const second = done(await w.run("dec-again"));
    expect(second.runNumber).toBe(2);
    expect(second.reversalJournalIds.map((id) => [w.store.journal(id)!.type, w.store.journal(id)!.effectiveDate, w.store.journal(id)!.reversesJournalId]))
      .toEqual([["reversal", "2026-12-31", first.journalIds[0]]]);
    // EUR 1,500.00 at 1.0700 is 1,605.00.
    expect(net(w, A.eurBank)).toEqual({ tx: 150000n, functional: 160500n });
    expect(w.store.findPosting("natural", revaluationPartKey(JOB, US, DEC, 2, 1))?.journalIds).toEqual(second.journalIds);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("revalues each fund's balance in that fund", async () => {
    const w = world({ withFunds: true });
    const op = { dimensions: { [FUND]: OPERATING } }, grant = { dimensions: { [FUND]: GRANT } };
    await euros(w, "op", A.eurBank, 60000n, "2026-12-03", op);
    await euros(w, "grant", A.eurBank, 40000n, "2026-12-03", grant);
    const r = done(await w.run("dec"));
    expect(w.store.journal(r.journalIds[0]!)!.lines.map((l) => [l.accountId, l.dimensions[FUND], l.functionalAmount])).toEqual([
      [A.eurBank, GRANT, 404n], [UNREALIZED, GRANT, -404n], [A.eurBank, OPERATING, 606n], [UNREALIZED, OPERATING, -606n],
    ]);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("a closed banking module refuses its part; the general ledger's status is checked too", async () => {
    const w = world();
    await euros(w, "in", A.eurBank, 100000n, "2026-12-03");
    w.store.setPeriodStatus(US, DEC, "closed", "bank");
    expect(codes(await w.run("bank-closed"))).toEqual(["PERIOD_CLOSED"]);
    expect(revaluations(w)).toEqual([]);
    w.store.setPeriodStatus(US, DEC, "open", "bank");
    w.store.setPeriodStatus(US, DEC, "soft_closed");
    expect(codes(await w.run("gl-soft", { principalId: "p-closer" }))).toEqual(["PRINCIPAL_UNKNOWN"]);
    w.store.addPrincipal({ id: "p-closer", kind: "person", name: "Closer", roles: ["close_periods"] });
    expect(codes(await w.run("gl-soft-2", { principalId: "p-closer" }))).toEqual(["PERIOD_SOFT_CLOSED"]);
    expect(codes(await w.run("clerk", { principalId: CLERK }))).toEqual(["NOT_AUTHORIZED"]);
  });

  it("a sterling entity's euro bank revalues too, and both jobs run for one period without touching each other's journals", async () => {
    const w = world();
    await euros(w, "uk-in", A.eurBank, 100000n, "2026-12-03", {}, UK);
    const balances = done(await w.run("uk-bank", { entityId: UK }));
    const items = done(await w.service.revalueOpenItems({ key: "uk-items", principalId: MICHAEL, entityId: UK, periodId: DEC }));
    expect(items.parts).toBe(0);
    // EUR 1,000.00: 835.00 at 0.8350, 842.00 at 0.8420.
    expect(net(w, A.eurBank, undefined, UK)).toEqual({ tx: 100000n, functional: 84200n });
    expect(balances.runNumber).toBe(1);
    expect(trialBalance(w.store, { entityIds: [UK] }).find((x) => x.accountId === UNREALIZED)).toEqual({ accountId: UNREALIZED, debit: 0n, credit: 700n });
  });
});

describe("what the balances job leaves alone, and the order its runs go in (review of #104)", () => {
  it("keeps equipment, stock, prepaid expenses and deferred revenue at their historical rate; reports an account nobody classified; revalues one marked monetary (B1)", async () => {
    const w = world();
    const kinds: [Id, Account["type"], Partial<Account>][] = [
      ["acct-1600", "asset", { detailType: "Fixed asset" }], ["acct-1300", "asset", { detailType: "inventory" }],
      ["acct-1450", "asset", { detailType: "Prepaid expenses" }], ["acct-2400", "liability", { detailType: "deferred_revenue" }],
      ["acct-1700", "asset", {}], ["acct-1650", "asset", { detailType: "fixed_asset", monetary: true }],
    ];
    for (const [id, type, extra] of kinds) w.store.addAccount(account(id, id.slice(5), id, type, extra));
    // Equipment EUR 10,000.00, stock EUR 2,000.00, a prepaid EUR 1,200.00, EUR 3,000.00 billed in advance; something unclassified; equipment marked monetary.
    for (const [id, amount] of [["acct-1600", 1000000n], ["acct-1300", 200000n], ["acct-1450", 120000n], ["acct-2400", -300000n], ["acct-1700", 50000n], ["acct-1650", 100000n]] as const) {
      await euros(w, `in-${id}`, id, amount, "2026-12-03");
    }
    const r = done(await w.run("dec"));
    expect(w.store.journal(r.journalIds[0]!)!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([["acct-1650", 1010n], [UNREALIZED, -1010n]]);
    // EUR 500.00 at 1.0599 is 529.95.
    expect(r.leftAlone.map((x) => [x.reason, x.accountId, x.currency, x.tx, x.functional])).toEqual([["unclassified", "acct-1700", "EUR", 50000n, 52995n]]);
    for (const id of ["acct-1600", "acct-1300", "acct-1450", "acct-2400"]) expect(net(w, id).functional).toBe(net(w, id, "2026-12-30").functional);
  });

  it("refuses a run for a period once a later period has run, and leaves both as they were (S1)", async () => {
    const w = world();
    await euros(w, "in", A.eurBank, 100000n, "2026-12-03");
    const dec = done(await w.run("dec"));
    w.store.setPeriodStatus(US, FEB, "open");
    const jan = done(await w.run("jan", { periodId: JAN }));
    // A December rate arrives late: rerunning December would leave January's closing value off.
    w.store.addRate({ from: "EUR", to: "USD", date: "2026-12-31", type: "manual", rate: "1.0750", source: "test" });
    const count = w.store.allJournals().length;
    const r = await w.run("dec-again");
    expect(codes(r)).toEqual(["REVALUATION_OUT_OF_ORDER"]);
    expect(r.status === "refused" && r.errors[0]!.message).toContain("2027-01-31");
    expect(w.store.allJournals()).toHaveLength(count);
    expect((await w.store.loadRevaluationRuns(JOB, US, DEC)).map((x) => x.runNumber)).toEqual([1]);
    for (const id of [...dec.journalIds, ...jan.journalIds]) expect(w.store.isReversed(id)).toBe(false);
    // January's closing value holds: EUR 1,000.00 at 1.0800.
    expect(net(w, A.eurBank)).toEqual({ tx: 100000n, functional: 108000n });
    // January itself can run again.
    expect(done(await w.run("jan-again", { periodId: JAN })).runNumber).toBe(2);
  });

  it("refuses to start a run while an earlier period's run has parts still to post; once that period runs again, it goes ahead (S1)", async () => {
    const w = world({ partSize: 1 });
    await euros(w, "in", A.eurBank, 100000n, "2026-12-03");
    await euros(w, "loan", LOAN, -500000n, "2026-12-03");
    // December's part 2 meets a back-dated posting and is refused: December is half done.
    const submit = w.engine.submit.bind(w.engine);
    let fired = false;
    w.engine.submit = async (req: PostingRequest) => {
      if (!fired && req.mode === "post" && req.key === revaluationPartKey(JOB, US, DEC, 1, 2)) { fired = true; await euros(w, "late", LOAN, -10000n, "2026-12-20"); }
      return submit(req);
    };
    expect(codes(await w.run("dec"))).toEqual(["REVALUATION_STALE"]);
    w.store.setPeriodStatus(US, FEB, "open");
    const early = await w.run("jan", { periodId: JAN });
    expect(codes(early)).toEqual(["REVALUATION_OUT_OF_ORDER"]);
    expect(early.status === "refused" && early.errors[0]!.message).toContain("2026-12-31");
    expect(await w.store.loadRevaluationRuns(JOB, US, JAN)).toEqual([]);
    // December again, whole; then January.
    done(await w.run("dec-again"));
    expect(done(await w.run("jan", { periodId: JAN })).runNumber).toBe(1);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("revalues the base layer only, and reports a balance in another layer (S2)", async () => {
    const w = world();
    await euros(w, "in", A.eurBank, 100000n, "2026-12-03");
    w.store.setPeriodStatus(US, DEC, "open", "gl", TAXADJ);
    posted(await w.engine.submit(post("tax-adj", [journal([
      line(A.eurBank, 50000n, { currency: "EUR" }), line(A.equity, -50000n, { currency: "EUR" }),
    ], { entityId: US, layerId: TAXADJ })])));
    const r = done(await w.run("dec"));
    const j = w.store.journal(r.journalIds[0]!)!;
    expect([j.layerId, j.lines.map((l) => [l.accountId, l.functionalAmount])]).toEqual([BASE, [[A.eurBank, 1010n], [UNREALIZED, -1010n]]]);
    expect(r.leftAlone.map((x) => [x.reason, x.accountId, x.layerId, x.tx, x.functional])).toEqual([["layer", A.eurBank, TAXADJ, 50000n, 52995n]]);
  });

  it("clears a residue with nothing left in its currency without a closing rate for it (S3)", async () => {
    const w = world();
    w.store.addAccount(account("acct-1020", "1020", "Yen cash", "asset", { detailType: "cash" }));
    // JPY 100,000 in at 0.0055 (550.00) and out at 0.0056 (560.00): nothing in yen, 10.00 in sterling. There is no JPY to GBP rate at all.
    for (const [key, amount, rate] of [["in", 100000n, "0.0055"], ["out", -100000n, "0.0056"]] as const) {
      posted(await w.engine.submit(post(`yen-${key}`, [journal([
        line("acct-1020", amount, { currency: "JPY", rate }), line(A.equity, -amount, { currency: "JPY", rate }),
      ], { entityId: UK, effectiveDate: "2026-12-10" })])));
    }
    expect(net(w, "acct-1020", undefined, UK)).toEqual({ tx: 0n, functional: -1000n });
    const r = done(await w.run("dec", { entityId: UK }));
    const [run] = await w.store.loadRevaluationRuns(JOB, UK, DEC);
    expect(run!.rates).toEqual({});
    expect(w.store.journal(r.journalIds[0]!)!.module).toBe("bank");
    expect(net(w, "acct-1020", undefined, UK)).toEqual({ tx: 0n, functional: 0n });
  });

  it("revalues every cash and bank account under banking: savings, credit card, petty cash (S4)", async () => {
    const w = world();
    for (const [id, type, detailType] of [["acct-1030", "asset", "Savings"], ["acct-2050", "liability", "Credit card"], ["acct-1040", "asset", "petty_cash"]] as const) {
      w.store.addAccount(account(id, id.slice(5), id, type, { detailType }));
      await euros(w, `in-${id}`, id, type === "asset" ? 10000n : -10000n, "2026-12-03");
    }
    const r = done(await w.run("dec"));
    expect(r.journalIds.map((id) => w.store.journal(id)!.module)).toEqual(["bank"]);
    expect(w.store.journal(r.journalIds[0]!)!.lines.filter((l) => l.accountId !== UNREALIZED).map((l) => l.accountId)).toEqual(["acct-1030", "acct-1040", "acct-2050"]);
    // A closed banking module refuses them all.
    w.store.setPeriodStatus(US, DEC, "closed", "bank");
    w.store.addRate({ from: "EUR", to: "USD", date: "2026-12-31", type: "manual", rate: "1.0750", source: "test" });
    expect(codes(await w.run("dec-again"))).toEqual(["PERIOD_CLOSED"]);
  });
});
