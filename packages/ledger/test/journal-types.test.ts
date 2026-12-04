// Who may choose a journal's type, and what a reversal must be (LED-2, LED-9,
// ENT-4). Review findings #25 (a reversal mirrors its original) and #26 (the
// caller's journal type unlocks stated amounts and skips fund balancing).

import { describe, expect, it } from "vitest";
import { checkInvariants, reversalDraft, type DraftJournal, type OpenItem, type PostingRequest, type PostingResult, type SettlementDraft } from "../src";
import { A, CLERK, DEPT, FUND, GRANT, MICHAEL, OPERATING, OPS_DEPT, SALES_DEPT, TAXADJ, UK, US, journal, line, post, setup, simple } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}: ${JSON.stringify(codes(r))}`);
  return r;
}

async function postedOriginal() {
  const s = setup();
  const r = posted(await s.engine.submit(post("orig", [simple(10000n)])));
  const id = r.journalIds[0]!;
  return { ...s, id, original: s.store.journal(id)! };
}

describe("a reversal mirrors its original exactly (LED-2, invariant 4, #25)", () => {
  it("refuses a 'reversal' with other content, and the original can still be reversed for real", async () => {
    const { engine, id } = await postedOriginal();
    const fake: DraftJournal = journal(
      [line(A.software, 1n, { functionalAmount: 1n, reportingAmount: 1n }), line(A.cash, -1n, { functionalAmount: -1n, reportingAmount: -1n })],
      { reversesJournalId: id },
    );
    const r = await engine.submit(post("fake", [fake], { principalId: CLERK }));
    expect(codes(r)).toContain("REVERSAL_MISMATCH");
    posted(await engine.reverse({ journalId: id, key: "real", principalId: MICHAEL }));
  });

  it("refuses a reversal whose amounts aren't negated", async () => {
    const { engine, original } = await postedOriginal();
    const draft = reversalDraft(original);
    const same = { ...draft, lines: draft.lines.map((l) => ({ ...l, amount: -l.amount, functionalAmount: -l.functionalAmount!, reportingAmount: -l.reportingAmount! })) };
    expect(codes(await engine.submit(post("same", [same])))).toContain("REVERSAL_MISMATCH");
  });

  it("refuses a reversal on another account, with an extra line, or with a line missing", async () => {
    const { engine, original } = await postedOriginal();
    const draft = reversalDraft(original);
    const recoded = { ...draft, lines: draft.lines.map((l, i) => (i === 0 ? { ...l, accountId: A.software } : l)) };
    expect(codes(await engine.submit(post("recoded", [recoded])))).toEqual(["REVERSAL_MISMATCH"]);
    const extra = { ...draft, lines: [...draft.lines, line(A.software, 0n, { functionalAmount: 0n, reportingAmount: 0n })] };
    expect(codes(await engine.submit(post("extra", [extra])))).toEqual(["REVERSAL_MISMATCH"]);
    const missing = { ...draft, lines: [draft.lines[0]!, line(A.software, 10000n, { functionalAmount: 10000n, reportingAmount: 10000n })] };
    expect(codes(await engine.submit(post("missing", [missing])))).toEqual(["REVERSAL_MISMATCH"]);
  });

  it("refuses a reversal in another entity or another book layer", async () => {
    const { engine, original } = await postedOriginal();
    const draft = reversalDraft(original);
    expect(codes(await engine.submit(post("entity", [{ ...draft, entityId: UK, periodId: undefined }])))).toContain("REVERSAL_MISMATCH");
    expect(codes(await engine.submit(post("layer", [{ ...draft, layerId: TAXADJ }])))).toContain("REVERSAL_MISMATCH");
  });

  it("still reverses at a later date, as documents do", async () => {
    const { store, engine, original } = await postedOriginal();
    posted(await engine.submit(post("later", [reversalDraft(original, "2026-12-20")])));
    expect(checkInvariants(store)).toEqual([]);
  });

  it("reverses a journal with a rounding line and a foreign-currency line", async () => {
    const { store, engine } = setup();
    // Three euro lines at 0.8350 leave a residual for the rounding line.
    const r = posted(await engine.submit(post("fx", [journal([
      line(A.software, 101n, { currency: "EUR" }), line(A.supplies, 101n, { currency: "EUR" }), line(A.eurBank, -202n, { currency: "EUR" }),
    ], { entityId: UK })])));
    posted(await engine.reverse({ journalId: r.journalIds[0]!, key: "rev", principalId: MICHAEL }));
    expect(checkInvariants(store)).toEqual([]);
  });

  it("the checker reports a stored reversal that doesn't mirror its original", async () => {
    const { store, engine, id } = await postedOriginal();
    const rev = posted(await engine.reverse({ journalId: id, key: "rev", principalId: MICHAEL }));
    store.tamperForTest(rev.journalIds[0]!, (j) => ({ ...j, lines: j.lines.map((l) => ({ ...l, accountId: l.accountId === A.supplies ? A.software : l.accountId })) }));
    expect(checkInvariants(store).some((f) => f.includes("does not mirror"))).toBe(true);
  });
});

describe("the caller doesn't choose what a journal type unlocks (LED-9, ENT-4, #26)", () => {
  it("refuses type reversal without a journal to reverse (the review's scenario)", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k", [journal([
      line(A.supplies, 100000n, { functionalAmount: 1n, reportingAmount: 1n }),
      line(A.cash, -100000n, { functionalAmount: -1n, reportingAmount: -1n }),
    ], { type: "reversal" })], { principalId: CLERK }));
    expect(codes(r)).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });

  it("refuses a journal that names an original but isn't typed as a reversal", async () => {
    const { engine, original } = await postedOriginal();
    expect(codes(await engine.submit(post("k", [{ ...reversalDraft(original), type: "standard" }])))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });

  it("refuses opening and migration journals from a manual journal or without the role", async () => {
    const { engine } = setup();
    const opening = journal([line(A.cash, 5000n), line(A.equity, -5000n)], { type: "opening" });
    expect(codes(await engine.submit(post("o1", [opening], { principalId: CLERK })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(codes(await engine.submit(post("o2", [opening])))).toContain("JOURNAL_TYPE_NOT_ALLOWED"); // admin, but a manual journal
    expect(codes(await engine.submit(post("o3", [opening], { principalId: CLERK, source: { type: "opening_balances" } })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    posted(await engine.submit(post("o4", [opening], { source: { type: "opening_balances" } })));

    const migration = journal([line(A.cash, 5000n), line(A.equity, -5000n)], { type: "migration" });
    expect(codes(await engine.submit(post("m1", [migration], { principalId: CLERK })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(codes(await engine.submit(post("m2", [migration], { source: { type: "opening_balances" } })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    posted(await engine.submit(post("m3", [migration], { source: { type: "migration" } })));
  });

  it("doesn't let a clerk skip fund balancing by calling a journal a migration", async () => {
    const { engine } = setup({ withFunds: true });
    const r = await engine.submit(post("k", [journal([
      line(A.supplies, 100n, { dimensions: { [FUND]: GRANT } }), line(A.cash, -100n, { dimensions: { [FUND]: OPERATING } }),
    ], { type: "migration" })], { principalId: CLERK }));
    expect(codes(r)).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });

  it("refuses a settlement journal outside a settlement request", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k", [journal([
      line(A.software, 0n, { functionalAmount: 5n }), line(A.cash, 0n, { functionalAmount: -5n }),
    ], { type: "settlement" })], { principalId: CLERK }));
    expect(codes(r)).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });

  it("refuses a stated amount that differs from the transaction amount in the same currency", async () => {
    const { engine } = setup();
    const src = { source: { type: "opening_balances" } };
    // US entity: USD is functional and reporting.
    const fn = journal([line(A.cash, 100000n, { functionalAmount: 1n }), line(A.equity, -100000n, { functionalAmount: -1n })], { type: "opening" });
    expect(codes(await engine.submit(post("fn", [fn], src)))).toEqual(["STATED_AMOUNT_MISMATCH", "STATED_AMOUNT_MISMATCH"]);
    const rp = journal([line(A.cash, 100000n, { reportingAmount: 1n }), line(A.equity, -100000n, { reportingAmount: -1n })], { type: "opening" });
    expect(codes(await engine.submit(post("rp", [rp], src)))).toEqual(["STATED_AMOUNT_MISMATCH", "STATED_AMOUNT_MISMATCH"]);
    // UK entity, USD line: USD is the reporting currency, so its reporting amount is the transaction amount.
    const uk = journal([
      line(A.cash, 1000n, { currency: "USD", functionalAmount: 787n, reportingAmount: 999n }),
      line(A.equity, -1000n, { currency: "USD", functionalAmount: -787n, reportingAmount: -999n }),
    ], { type: "opening", entityId: UK });
    expect(codes(await engine.submit(post("uk", [uk], src)))).toEqual(["STATED_AMOUNT_MISMATCH", "STATED_AMOUNT_MISMATCH"]);
    // A euro line in the UK entity may state both: neither currency matches.
    const eur = journal([
      line(A.eurBank, 1000n, { currency: "EUR", functionalAmount: 835n, reportingAmount: 1060n }),
      line(A.equity, -835n, { reportingAmount: -1060n }),
    ], { type: "opening", entityId: UK });
    posted(await engine.submit(post("eur", [eur], src)));
  });

  it("the checker reports a stored line whose functional amount differs from its same-currency transaction amount", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k", [simple(100000n)])));
    store.tamperForTest(r.journalIds[0]!, (j) => ({ ...j, lines: j.lines.map((l) => ({ ...l, functionalAmount: l.txAmount > 0n ? 1n : -1n, reportingAmount: l.txAmount > 0n ? 1n : -1n })) }));
    const failures = checkInvariants(store);
    expect(failures.some((f) => f.includes("functional amount differs from its transaction amount"))).toBe(true);
  });
});

describe("review of #43: reversal edge cases", () => {
  it("reverses a fund-imbalanced migration journal, which inherits the migration's exemption", async () => {
    const { store, engine } = setup({ withFunds: true });
    const m = posted(await engine.submit(post("m", [journal([
      line(A.supplies, 100n, { dimensions: { [FUND]: GRANT } }), line(A.cash, -100n, { dimensions: { [FUND]: OPERATING } }),
    ], { type: "migration" })], { source: { type: "migration" } })));
    posted(await engine.reverse({ journalId: m.journalIds[0]!, key: "rev", principalId: MICHAEL }));
    expect(checkInvariants(store, store.dimensions())).toEqual([]);
  });

  it("names the field that differs: party, dimension set, tax code, quantity", async () => {
    const { store, engine } = setup();
    const o = posted(await engine.submit(post("o", [journal([
      line(A.supplies, 100n, { partyId: "party-1", dimensions: { [DEPT]: SALES_DEPT }, taxCode: "EXEMPT" }), line(A.cash, -100n),
      line(A.barrels, 0n, { quantity: { value: 5n, scale: 0, unit: "bbl" } }),
    ])])));
    const draft = reversalDraft(store.journal(o.journalIds[0]!)!);
    const variant = (i: number, change: object) => ({ ...draft, lines: draft.lines.map((l, k) => (k === i ? { ...l, ...change } : l)) });
    const fields = async (key: string, d: DraftJournal) => {
      const r = await engine.submit(post(key, [d]));
      return r.status === "refused" ? r.errors.filter((e) => e.code === "REVERSAL_MISMATCH").map((e) => [e.line, e.field]) : [];
    };
    expect(await fields("party", variant(0, { partyId: "party-2" }))).toEqual([[1, "partyId"]]);
    expect(await fields("dims", variant(0, { dimensions: { [DEPT]: OPS_DEPT } }))).toEqual([[1, "dimensionSetId"]]);
    expect(await fields("tax", variant(0, { taxCode: "OUT_OF_SCOPE" }))).toEqual([[1, "taxCode"]]);
    expect(await fields("qty", variant(2, { quantity: { value: -4n, scale: 0, unit: "bbl" } }))).toEqual([[3, "quantity"]]);
    expect(await fields("unit", variant(2, { quantity: { value: -5n, scale: 0, unit: "m3" } }))).toEqual([[3, "unit"]]);
  });

  it("reports a wrong functional and a wrong reporting amount on one line as two errors", async () => {
    const { engine } = setup();
    // In the US entity USD is functional and reporting, so both stated amounts must equal the transaction amount.
    const r = await engine.submit(post("both", [journal([
      line(A.cash, 1000n, { functionalAmount: 1n, reportingAmount: 2n }), line(A.equity, -1000n, { functionalAmount: -1n, reportingAmount: -2n }),
    ], { type: "opening" })], { source: { type: "opening_balances" } }));
    expect(r.status === "refused" ? r.errors.map((e) => [e.line, e.field]) : []).toEqual([
      [1, "functionalAmount"], [1, "reportingAmount"], [2, "functionalAmount"], [2, "reportingAmount"],
    ]);
  });
});

describe("review of #43: a settlement journal belongs to one settlement", () => {
  const item = (id: string): OpenItem => ({
    id, entityId: US, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "USD", openedOn: "2026-12-01",
  });
  const settle: SettlementDraft = { id: "st-1", entityId: US, type: "cash", debitItemId: "item-d", creditItemId: "item-c", amount: 100n, functionalAmount: 100n, date: "2026-12-03" };
  const items = journal([line(A.receivables, 100n, { subledgerRecordId: "item-d", partyId: "party-1" }), line(A.receivables, -100n, { subledgerRecordId: "item-c", partyId: "party-1" })]);
  const request = (key: string, extra: DraftJournal, st: SettlementDraft[] = [settle]): PostingRequest =>
    post(key, [items, extra], { principalId: CLERK, source: { type: "money.in" }, openItems: [item("item-d"), item("item-c")], settlements: st });
  const revenue = journal([line(A.cash, 0n, { functionalAmount: 500000n }), line(A.sales, 0n, { functionalAmount: -500000n })], { type: "settlement" });

  it("refuses an unlinked settlement journal riding along with a real settlement (the review's scenario)", async () => {
    const { store, engine } = setup();
    expect(codes(await engine.submit(request("ride", revenue)))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(store.allJournals()).toHaveLength(0);
  });

  it("refuses a linked settlement journal that doesn't move one of its settlement's items", async () => {
    const { engine } = setup();
    expect(codes(await engine.submit(request("linked", revenue, [{ ...settle, differenceJournal: 1 }])))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });

  it("refuses a settlement journal named by two settlements", async () => {
    const { engine } = setup();
    const diff = journal([
      line(A.rounding, 0n, { functionalAmount: 0n }), line(A.receivables, 0n, { functionalAmount: 0n, subledgerRecordId: "item-d", partyId: "party-1" }),
    ], { type: "settlement" });
    const twice = [{ ...settle, amount: 50n, functionalAmount: 50n, differenceJournal: 1 }, { ...settle, id: "st-2", amount: 50n, functionalAmount: 50n, differenceJournal: 1 }];
    expect(codes(await engine.submit(request("twice", diff, twice)))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });
});

describe("re-review of #43: a settlement journal posts exactly its settlement's currency difference", () => {
  // The reviewer's probes (rev43b), as regression tests. Each ran as a clerk
  // with source money.in and a real settlement naming the journal, and posted.
  const usd = (id: string): OpenItem => ({ id, entityId: US, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" });
  const settle: SettlementDraft = { id: "st-1", entityId: US, type: "cash", debitItemId: "item-d", creditItemId: "item-c", amount: 100n, functionalAmount: 100n, date: "2026-12-03" };
  const items = journal([line(A.receivables, 100n, { subledgerRecordId: "item-d", partyId: "party-1" }), line(A.receivables, -100n, { subledgerRecordId: "item-c", partyId: "party-1" })]);
  const usdRequest = (key: string, extra: DraftJournal, st: SettlementDraft[], first: DraftJournal = items): PostingRequest =>
    post(key, [first, extra], { principalId: CLERK, source: { type: "money.in" }, openItems: [usd("item-d"), usd("item-c")], settlements: st });
  const onItem = (fn: bigint, id = "item-d") => line(A.receivables, 0n, { functionalAmount: fn, subledgerRecordId: id, partyId: "party-1" });
  const refusedWithNothingPosted = async (s: ReturnType<typeof setup>, r: Promise<PostingResult>) => {
    expect((await r).status).toBe("refused");
    expect(s.store.allJournals()).toHaveLength(0);
  };

  it("P1: refuses an item line of 0 with cash and sales lines riding along", async () => {
    const s = setup();
    const j = journal([onItem(0n), line(A.cash, 0n, { functionalAmount: 500000n }), line(A.sales, 0n, { functionalAmount: -500000n })], { type: "settlement" });
    await refusedWithNothingPosted(s, s.engine.submit(usdRequest("p1", j, [{ ...settle, differenceJournal: 1 }])));
  });

  it("P1b: refuses a currency difference on an item in the entity's own currency", async () => {
    const s = setup();
    const j = journal([onItem(0n), line(A.sales, 0n, { functionalAmount: 0n })], { type: "settlement" });
    const r = await s.engine.submit(usdRequest("p1b", j, [{ ...settle, differenceJournal: 1 }]));
    expect(codes(r)).toContain("SETTLEMENT_DIFFERENCE_INVALID");
  });

  it("P2: refuses two offsetting lines on the item plus cash and sales", async () => {
    const s = setup();
    const j = journal([onItem(500000n), onItem(-500000n), line(A.cash, 0n, { functionalAmount: 500000n }), line(A.sales, 0n, { functionalAmount: -500000n })], { type: "settlement" });
    await refusedWithNothingPosted(s, s.engine.submit(usdRequest("p2", j, [{ ...settle, differenceJournal: 1 }])));
  });

  it("P3: refuses an inflated difference on a partial settlement", async () => {
    const s = setup();
    const j = journal([onItem(500000n), line(A.sales, 0n, { functionalAmount: -500000n })], { type: "settlement" });
    await refusedWithNothingPosted(s, s.engine.submit(usdRequest("p3", j, [{ ...settle, amount: 1n, functionalAmount: 1n, differenceJournal: 1 }])));
  });

  it("P4: refuses a settlement whose functional amount isn't the source item's carrying value", async () => {
    const s = setup();
    const big = journal([line(A.receivables, 100n, { subledgerRecordId: "item-d", partyId: "party-1" }), line(A.receivables, -200n, { subledgerRecordId: "item-c", partyId: "party-1" }), line(A.cash, 100n)]);
    const r = await s.engine.submit(usdRequest("p4", journal([line(A.cash, 1n), line(A.cash, -1n)]), [{ ...settle, functionalAmount: 500100n }], big));
    expect(codes(r)).toContain("SETTLEMENT_VALUE_MISMATCH");
    expect(s.store.allJournals()).toHaveLength(0);
  });

  it("P5/P6: refuses a settlement-type journal named as a tax journal", async () => {
    const s = setup();
    const j = journal([onItem(500000n), line(A.sales, 0n, { functionalAmount: -500000n })], { type: "settlement" });
    expect(codes(await s.engine.submit(usdRequest("p5", j, [{ ...settle, taxJournal: 1 }])))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(codes(await s.engine.submit(usdRequest("p6", j, [{ ...settle, amount: 1n, functionalAmount: 1n, taxJournal: 1 }])))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(s.store.allJournals()).toHaveLength(0);
  });

  // A real currency difference: a EUR invoice at 0.8350 (GBP 83.50) paid by a EUR receipt at 0.8333 (GBP 83.33).
  const FX = "acct-7900";
  const eur = (id: string): OpenItem => ({ id, entityId: UK, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "EUR", openedOn: "2026-12-01" });
  const eurLine = (amount: bigint, extra: object = {}) => line(A.receivables, amount, { currency: "EUR", partyId: "party-1", ...extra });
  const fxWorld = () => {
    const s = setup();
    s.store.addAccount({ id: FX, code: "7900", name: "Realized currency gains and losses", type: "expense", statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1 });
    return s;
  };
  const fxRequest = (key: string, diff: DraftJournal, st: Partial<SettlementDraft> = {}): PostingRequest => post(key, [
    journal([eurLine(10000n, { subledgerRecordId: "eur-d" }), line(A.sales, -10000n, { currency: "EUR" })], { entityId: UK }),
    journal([line(A.eurBank, 10000n, { currency: "EUR", rate: "0.8333" }), eurLine(-10000n, { subledgerRecordId: "eur-c", rate: "0.8333" })], { entityId: UK }),
    diff,
  ], {
    principalId: CLERK, source: { type: "money.in" }, openItems: [eur("eur-d"), eur("eur-c")],
    settlements: [{ id: "st-fx", entityId: UK, type: "cash", debitItemId: "eur-d", creditItemId: "eur-c", amount: 10000n, functionalAmount: 8333n, date: "2026-12-03", differenceJournal: 2, ...st }],
  });
  const fxDiff = (onItemFn: bigint, other = FX, otherFn = -onItemFn) => journal([
    line(other, 0n, { functionalAmount: otherFn, partyId: "party-1" }), eurLine(0n, { functionalAmount: onItemFn, subledgerRecordId: "eur-d" }),
  ], { type: "settlement", entityId: UK });

  it("posts the true difference on the FX account, and the items end at zero", async () => {
    const { store, engine } = fxWorld();
    const r = await engine.submit(fxRequest("ok", fxDiff(-17n)));
    expect(codes(r)).toEqual([]);
    expect([store.itemBalance("eur-d"), store.itemBalance("eur-c")]).toEqual([{ tx: 0n, functional: 0n }, { tx: 0n, functional: 0n }]);
    expect(checkInvariants(store)).toEqual([]);
  });

  it("refuses a difference other than the one the items' carrying values give", async () => {
    const { store, engine } = fxWorld();
    expect(codes(await engine.submit(fxRequest("big", fxDiff(-500017n))))).toContain("SETTLEMENT_DIFFERENCE_INVALID");
    expect(codes(await engine.submit(fxRequest("moved", fxDiff(-17n), { functionalAmount: 8350n })))).toContain("SETTLEMENT_VALUE_MISMATCH");
    expect(store.allJournals()).toHaveLength(0);
  });

  it("refuses a difference that goes to a balance-sheet account, or whose two lines don't offset", async () => {
    const { engine } = fxWorld();
    expect(codes(await engine.submit(fxRequest("cash", fxDiff(-17n, A.cash))))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(codes(await engine.submit(fxRequest("uneven", fxDiff(-17n, FX, 500017n))))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });
});

describe("re-review 3 of #43: a release posts no currency difference of its own", () => {
  const FX = "acct-7900";
  const eur = (id: string): OpenItem => ({ id, entityId: UK, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "EUR", openedOn: "2026-12-01" });
  const eurLine = (amount: bigint, extra: object = {}) => line(A.receivables, amount, { currency: "EUR", partyId: "party-1", ...extra });
  const diffJ = (itemId: string, fn: bigint, other = FX) => journal([
    line(other, 0n, { functionalAmount: -fn, partyId: "party-1" }), eurLine(0n, { functionalAmount: fn, subledgerRecordId: itemId }),
  ], { type: "settlement", entityId: UK });
  const st = (o: Partial<SettlementDraft>): SettlementDraft => ({ id: "st", entityId: UK, type: "cash", debitItemId: "d", creditItemId: "c", amount: 10000n, functionalAmount: 8333n, date: "2026-12-03", ...o });

  it("N1: refuses a release that carries a settlement journal, on sales or on the FX account", async () => {
    const s = setup();
    s.store.addAccount({ id: FX, code: "7900", name: "FX", type: "expense", statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1 });
    // A correct EUR settlement first: invoice at 0.8350, receipt at 0.8333, difference 0.17.
    posted(await s.engine.submit(post("a", [
      journal([eurLine(10000n, { subledgerRecordId: "d" }), line(A.sales, -10000n, { currency: "EUR" })], { entityId: UK }),
      journal([line(A.eurBank, 10000n, { currency: "EUR", rate: "0.8333" }), eurLine(-10000n, { subledgerRecordId: "c", rate: "0.8333" })], { entityId: UK }),
      diffJ("d", -17n),
    ], { principalId: CLERK, source: { type: "money.in" }, openItems: [eur("d"), eur("c")], settlements: [st({ id: "st1", differenceJournal: 2 })] })));
    const count = s.store.allJournals().length;
    const release = (key: string, other: string) => s.engine.submit(post(key, [diffJ("d", 500000n, other)], {
      principalId: CLERK, source: { type: "settlement.release" },
      settlements: [st({ id: `rel-${key}`, amount: -10000n, functionalAmount: -8333n, releasesSettlementId: "st1", differenceJournal: 0 })],
    }));
    expect(codes(await release("sales", A.sales))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(codes(await release("fx", FX))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(s.store.allJournals()).toHaveLength(count);
    expect(checkInvariants(s.store)).toEqual([]);
  });

  it("refuses a release that names a difference or tax journal, even a standard one", async () => {
    const s = setup();
    const usd = (id: string): OpenItem => ({ id, entityId: US, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" });
    posted(await s.engine.submit(post("a", [journal([
      line(A.receivables, 100n, { subledgerRecordId: "d", partyId: "party-1" }), line(A.receivables, -100n, { subledgerRecordId: "c", partyId: "party-1" }),
    ])], { principalId: CLERK, source: { type: "money.in" }, openItems: [usd("d"), usd("c")],
      settlements: [{ id: "st1", entityId: US, type: "cash", debitItemId: "d", creditItemId: "c", amount: 100n, functionalAmount: 100n, date: "2026-12-03" }] })));
    const rel = { id: "rel", entityId: US, type: "cash" as const, debitItemId: "d", creditItemId: "c", amount: -100n, functionalAmount: -100n, date: "2026-12-03", releasesSettlementId: "st1" };
    const other = journal([line(A.supplies, 5n), line(A.cash, -5n)]);
    for (const extra of [{ taxJournal: 0 }, { differenceJournal: 0 }]) {
      const r = await s.engine.submit(post(`rel-${Object.keys(extra)[0]}`, [other], { principalId: CLERK, source: { type: "settlement.release" }, settlements: [{ ...rel, ...extra }] }));
      expect(codes(r)).toContain("SETTLEMENT_RELEASE_INVALID");
    }
  });
});

describe("re-review of #43: reversal chains", () => {
  it("a reversal of a reversal of a migration is fund-exempt too", async () => {
    const { store, engine } = setup({ withFunds: true });
    const m = posted(await engine.submit(post("m", [journal([
      line(A.supplies, 100n, { dimensions: { [FUND]: GRANT } }), line(A.cash, -100n, { dimensions: { [FUND]: OPERATING } }),
    ], { type: "migration" })], { source: { type: "migration" } })));
    const v = posted(await engine.reverse({ journalId: m.journalIds[0]!, key: "rv", principalId: MICHAEL }));
    posted(await engine.reverse({ journalId: v.journalIds[0]!, key: "rvv", principalId: MICHAEL }));
    expect(checkInvariants(store, store.dimensions())).toEqual([]);
  });
});

describe("re-review of #43: the checker", () => {
  it("reports a control-account line in the functional currency whose functional amount isn't its transaction amount", async () => {
    const { store, engine } = setup();
    const it0: OpenItem = { id: "item-x", entityId: US, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" };
    const r = posted(await engine.submit(post("inv", [journal([line(A.receivables, 0n, { subledgerRecordId: "item-x", partyId: "party-1" }), line(A.sales, 0n)])], { source: { type: "test" }, openItems: [it0] })));
    store.tamperForTest(r.journalIds[0]!, (j) => ({ ...j, lines: j.lines.map((l) => ({ ...l, functionalAmount: l.subledgerRecordId ? 500000n : -500000n, reportingAmount: l.subledgerRecordId ? 500000n : -500000n })) }));
    expect(checkInvariants(store).some((f) => f.includes("control-account line in its functional currency"))).toBe(true);
  });
});
