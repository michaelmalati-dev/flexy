// Issue #28 M4: amounts are capped (LED-9), so sums stay inside the
// database's 64-bit columns and the balance cache can't be pushed past them
// (LED-14). The memory store refuses what Postgres would refuse.

import { describe, expect, it } from "vitest";
import {
  AMOUNT_MAX, BALANCE_MAX, checkInvariants, type BalanceRow, type OpenItem, type PostedJournal, type PostedLine, type PostingRequest, type PostingResult,
  type SettlementDraft, type TaxEntryDraft, type TaxReturn,
} from "../src";
import { A, CLERK, MICHAEL, UK, US, journal, line, post, setup, simple } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
/** Each refusal as code@journal/line/field. */
function shape(r: PostingResult): string[] | string {
  return r.status === "refused" ? r.errors.map((e) => `${e.code}@${e.journal ?? ""}/${e.line ?? ""}/${e.field ?? ""}`) : r.status;
}
/** The smallest value a 64-bit column holds. */
const BIGINT_MIN = -BALANCE_MAX - 1n;

describe("amount caps (LED-9, LED-14)", () => {
  it("posts a line at the cap and refuses one minor unit more", async () => {
    const { store, engine } = setup();
    expect((await engine.submit(post("at", [simple(AMOUNT_MAX)]))).status).toBe("posted");
    const over = await engine.submit(post("over", [simple(AMOUNT_MAX + 1n)]));
    expect(over.status === "refused" ? over.errors.map((e) => [e.code, e.line, e.field]) : over.status)
      .toEqual([["AMOUNT_TOO_LARGE", 1, "amount"], ["AMOUNT_TOO_LARGE", 2, "amount"]]);
    expect(store.allJournals()).toHaveLength(1);
    expect(checkInvariants(store)).toEqual([]);
  });

  it("refuses a converted amount above the cap, though the stated amount is within it", async () => {
    const { store, engine } = setup();
    store.addRate({ from: "JPY", to: "USD", date: "2026-12-02", type: "daily", rate: "100", source: "test" });
    // JPY has no decimals: one yen at 100 is 10,000 US cents.
    const r = await engine.submit(post("k", [journal([
      line(A.supplies, AMOUNT_MAX, { currency: "JPY" }), line(A.cash, -AMOUNT_MAX, { currency: "JPY" }),
    ])]));
    expect(new Set(codes(r))).toEqual(new Set(["AMOUNT_TOO_LARGE"]));
    expect(r.status === "refused" ? r.errors[0]!.field : undefined).toBe("functionalAmount");
  });

  it("refuses a stated functional or reporting amount above the cap", async () => {
    const { engine } = setup();
    const big = AMOUNT_MAX + 1n;
    const r = await engine.submit(post("k", [journal([
      line(A.supplies, 100n, { currency: "EUR", functionalAmount: big, reportingAmount: big }),
      line(A.equity, -100n, { currency: "EUR", functionalAmount: -big, reportingAmount: -big }),
    ], { type: "opening" })], { source: { type: "opening_balances" } }));
    expect(r.status === "refused" ? r.errors.map((e) => [e.code, e.line, e.field]) : r.status)
      .toEqual([["AMOUNT_TOO_LARGE", 1, "functionalAmount"], ["AMOUNT_TOO_LARGE", 2, "functionalAmount"]]);
    const rep = await engine.submit(post("k2", [journal([
      line(A.supplies, 100n, { currency: "EUR", functionalAmount: 100n, reportingAmount: big }),
      line(A.equity, -100n, { currency: "EUR", functionalAmount: -100n, reportingAmount: -big }),
    ], { type: "opening", entityId: UK })], { source: { type: "opening_balances" } }));
    expect(rep.status === "refused" ? rep.errors.map((e) => [e.code, e.line, e.field]) : rep.status)
      .toEqual([["AMOUNT_TOO_LARGE", 1, "reportingAmount"], ["AMOUNT_TOO_LARGE", 2, "reportingAmount"]]);
  });

  it("refuses a quantity above the cap", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k", [journal([
      line(A.barrels, 0n, { quantity: { value: AMOUNT_MAX + 1n, scale: 0, unit: "bbl" } }),
    ])]));
    expect(r.status === "refused" ? r.errors.map((e) => [e.code, e.field]) : r.status).toEqual([["AMOUNT_TOO_LARGE", "quantity"]]);
  });

  it("the store itself refuses a line above the cap", async () => {
    const { store, engine } = setup();
    const r = await engine.submit(post("k", [simple(100n)]));
    if (r.status !== "posted") throw new Error("setup");
    const j = store.journal(r.journalIds[0]!)!;
    const head = store.chainHead(j.entityId);
    await expect(store.commit({ entityIds: [j.entityId], keys: [], journalIds: [] }, (tx) => tx.appendJournal({
      ...j, id: "j-big", sequenceNo: head.sequenceNo + 1, prevHash: head.hash,
      lines: j.lines.map((l, i) => ({ ...l, id: `big-${i}`, functionalAmount: l.functionalAmount > 0n ? AMOUNT_MAX + 1n : -AMOUNT_MAX - 1n })),
    }))).rejects.toThrow(/^Amount out of range/);
  });

  it("refuses the posting that would push a balance past 64 bits, and nothing is stuck afterwards", async () => {
    const { store, engine } = setup();
    // 9,223 full-size lines fit in one balance row; the 9,224th doesn't.
    const fits = Number(BALANCE_MAX / AMOUNT_MAX);
    expect(fits).toBe(9223);
    const many = (n: number) => journal([
      ...Array.from({ length: n }, () => line(A.supplies, AMOUNT_MAX)),
      ...Array.from({ length: n }, () => line(A.cash, -AMOUNT_MAX)),
    ]);
    expect((await engine.submit(post("fill", [many(fits)]))).status).toBe("posted");
    const over = await engine.submit(post("over", [simple(AMOUNT_MAX)]));
    expect(codes(over)).toEqual(["BALANCE_TOO_LARGE"]);
    // The refusal wrote nothing: a posting that fits still posts, and so does a correction the other way.
    expect((await engine.submit(post("small", [simple(1n)]))).status).toBe("posted");
    expect((await engine.submit(post("back", [simple(-AMOUNT_MAX)]))).status).toBe("posted");
    expect(store.allJournals()).toHaveLength(3);
    expect(checkInvariants(store)).toEqual([]);
    // The refused key isn't stored, so it can be sent again (invariant 9).
    expect(codes(await engine.submit(post("over", [simple(AMOUNT_MAX)])))).toEqual(["BALANCE_TOO_LARGE"]);
  });
});

describe("numbers kept in smaller columns are refused for their own reason (LED-9)", () => {
  // Each of these used to reach Postgres and come back as BALANCE_TOO_LARGE,
  // while the memory store posted it. The engine now refuses them first, the
  // same way on every store.
  it("refuses a quantity scale that isn't a whole number of decimals from 0 to 12", async () => {
    const { store, engine } = setup();
    const q = (key: string, scale: number) =>
      engine.submit(post(key, [journal([line(A.barrels, 0n, { quantity: { value: 1n, scale, unit: "bbl" } })])]));
    // 40,000 is past what a smallint column holds.
    for (const scale of [40000, 13, -3, 1.5]) expect(shape(await q(`bad${scale}`, scale))).toEqual(["QUANTITY_INVALID@0/1/quantity.scale"]);
    for (const scale of [0, 12]) expect((await q(`ok${scale}`, scale)).status).toBe("posted");
    expect(store.allJournals()).toHaveLength(2);
  });

  it("refuses a source version that isn't a whole number from 1 to 2^31 - 1", async () => {
    const { store, engine } = setup();
    const v = (key: string, version: number) =>
      engine.submit(post(key, [simple(100n)], { source: { type: "manual_journal", id: "doc-1", version } }));
    // 2^31 is past what an integer column holds.
    for (const version of [2 ** 31, 0, -1, 1.5]) expect(shape(await v(`bad${version}`, version))).toEqual(["SOURCE_INVALID@//source.version"]);
    for (const version of [1, 2 ** 31 - 1]) expect((await v(`ok${version}`, version)).status).toBe("posted");
    expect(store.allJournals()).toHaveLength(2);
  });

  it("refuses a tax return whose amount due is above the cap, either way", async () => {
    const { engine } = setup();
    let n = 0;
    const file = (amountDue: bigint) => {
      const taxReturn: TaxReturn = {
        id: `ret-${++n}`, entityId: US, authorities: ["State"], from: "2026-12-01", to: "2026-12-31", status: "filed",
        entryIds: [], amountDue, figures: {}, filedBy: MICHAEL, filedOn: "2026-12-20",
      };
      return engine.submit({ mode: "post", key: `ret-${n}`, principalId: MICHAEL, source: { type: "tax_return" }, journals: [], taxReturn: { action: "file", taxReturn } });
    };
    // 2^63 is past what a bigint column holds.
    for (const amountDue of [2n ** 63n, AMOUNT_MAX + 1n, -AMOUNT_MAX - 1n]) {
      expect(shape(await file(amountDue))).toEqual(["AMOUNT_TOO_LARGE@//taxReturn.amountDue"]);
    }
    for (const amountDue of [AMOUNT_MAX, -AMOUNT_MAX]) expect((await file(amountDue)).status).toBe("posted");
  });

  it("refuses a tax entry rate that isn't a fraction with at most 12 decimals, as a tax code's rates are", async () => {
    const { engine } = setup();
    const entry = (id: string, rate: string): TaxEntryDraft => ({
      id, entityId: US, taxCode: "OUT_OF_SCOPE", direction: "sales", kind: "out_of_scope", rate, currency: "USD", base: 100n, tax: 0n, taxDate: "2026-12-03",
    });
    const send = (key: string, rate: string) => engine.submit(post(key, [simple(100n)], { taxEntries: [entry(`e-${key}`, rate)] }));
    // 123456789 is past what the numeric(20, 12) column holds.
    for (const rate of ["123456789", "1.5", "0.0625000000001", "abc", ""]) expect(shape(await send(`bad-${rate}`, rate))).toEqual(["RATE_INVALID@//taxEntries.0"]);
    for (const rate of ["0", "0.0625", "1"]) expect((await send(`ok-${rate}`, rate)).status).toBe("posted");
  });
});

describe("settlements and tax entries are capped too (LED-9)", () => {
  const item = (id: string): OpenItem => ({ id, entityId: US, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" });
  const on = (itemId: string, amount: bigint) => line(A.receivables, amount, { subledgerRecordId: itemId, partyId: "party-1" });
  const req = (key: string, extra: Partial<PostingRequest>): PostingRequest => post(key, [], { principalId: CLERK, source: { type: "test" }, ...extra });

  it("refuses a settlement above the cap in either amount; an item holding twice the cap settles in two parts", async () => {
    const { store, engine } = setup();
    // Two items of twice the cap each, one debit and one credit.
    const open = journal([on("item-d", AMOUNT_MAX), on("item-d", AMOUNT_MAX), on("item-c", -AMOUNT_MAX), on("item-c", -AMOUNT_MAX)]);
    expect((await engine.submit(req("open", { journals: [open], openItems: [item("item-d"), item("item-c")] }))).status).toBe("posted");
    const st = (id: string, amount: bigint, functionalAmount = amount): SettlementDraft =>
      ({ id, entityId: US, type: "cash", debitItemId: "item-d", creditItemId: "item-c", amount, functionalAmount, date: "2026-12-03" });
    const over: [string, SettlementDraft][] = [
      ["all", st("st-all", 2n * AMOUNT_MAX)], ["amount", st("st-amount", AMOUNT_MAX + 1n, 100n)],
      ["functional", st("st-functional", 100n, AMOUNT_MAX + 1n)], ["negative", st("st-negative", -AMOUNT_MAX - 1n, -100n)],
    ];
    for (const [key, s] of over) expect(shape(await engine.submit(req(key, { settlements: [s] }))), key).toEqual(["AMOUNT_TOO_LARGE@//settlements.0"]);
    expect((await engine.submit(req("half", { settlements: [st("st-1", AMOUNT_MAX)] }))).status).toBe("posted");
    expect((await engine.submit(req("rest", { settlements: [st("st-2", AMOUNT_MAX)] }))).status).toBe("posted");
    expect(store.itemBalance("item-d").tx).toBe(0n);
    // A release negates its settlement: -cap is within the cap.
    const release: SettlementDraft = { ...st("st-2-r", -AMOUNT_MAX), releasesSettlementId: "st-2" };
    expect((await engine.submit(req("release", { settlements: [release] }))).status).toBe("posted");
    expect(checkInvariants(store)).toEqual([]);
  });

  it("refuses a tax entry whose base, tax or unrecovered tax is above the cap, either way", async () => {
    const { engine } = setup();
    const entry = (id: string, extra: Partial<TaxEntryDraft>): TaxEntryDraft => ({
      id, entityId: US, taxCode: "OUT_OF_SCOPE", direction: "sales", kind: "out_of_scope", currency: "USD", base: 100n, tax: 0n, taxDate: "2026-12-03", ...extra,
    });
    const over: [string, Partial<TaxEntryDraft>][] = [
      ["base", { base: AMOUNT_MAX + 1n }], ["base-negative", { base: -AMOUNT_MAX - 1n }], ["base-2^63", { base: 2n ** 63n }],
      ["tax", { tax: AMOUNT_MAX + 1n }], ["tax-negative", { tax: -AMOUNT_MAX - 1n }], ["unrecovered", { nonRecoverable: AMOUNT_MAX + 1n }],
    ];
    for (const [key, extra] of over) {
      expect(shape(await engine.submit(post(key, [simple(100n)], { taxEntries: [entry(`e-${key}`, extra)] }))), key).toEqual(["AMOUNT_TOO_LARGE@//taxEntries.0"]);
    }
    const at = entry("e-at", { base: AMOUNT_MAX, nonRecoverable: -AMOUNT_MAX });
    expect((await engine.submit(post("at", [simple(100n)], { taxEntries: [at] }))).status).toBe("posted");
  });
});

describe("each balance total stops where a 64-bit column does (LED-14)", () => {
  // A row keeps six gross money totals, which only grow, and a net quantity,
  // which goes both ways. Each case fills one total to one unit short of its
  // limit with lines written straight to the store (as the Postgres test
  // sets the row), the row's other totals staying small. One more unit lands
  // exactly on the limit and posts, as Postgres stores it; the next is refused.
  type Field = "txAmount" | "functionalAmount" | "reportingAmount" | "quantity";
  type Total = "txDebit" | "txCredit" | "functionalDebit" | "functionalCredit" | "reportingDebit" | "reportingCredit" | "quantity";
  const cases: { total: Total; field: Field; account: string; sign: bigint; limit: bigint }[] = [
    { total: "txDebit", field: "txAmount", account: A.supplies, sign: 1n, limit: BALANCE_MAX },
    { total: "txCredit", field: "txAmount", account: A.cash, sign: -1n, limit: BALANCE_MAX },
    { total: "functionalDebit", field: "functionalAmount", account: A.supplies, sign: 1n, limit: BALANCE_MAX },
    { total: "functionalCredit", field: "functionalAmount", account: A.cash, sign: -1n, limit: BALANCE_MAX },
    { total: "reportingDebit", field: "reportingAmount", account: A.supplies, sign: 1n, limit: BALANCE_MAX },
    { total: "reportingCredit", field: "reportingAmount", account: A.cash, sign: -1n, limit: BALANCE_MAX },
    { total: "quantity", field: "quantity", account: A.barrels, sign: 1n, limit: BALANCE_MAX },
    { total: "quantity", field: "quantity", account: A.barrels, sign: -1n, limit: BIGINT_MIN },
  ];
  type Store = ReturnType<typeof setup>["store"];
  const valueOf = (store: Store, account: string, total: Total) => (store.balanceRows().find((r) => r.accountId === account) as BalanceRow)[total];

  /**
   * Moves one total of an account's row to `target` with lines written
   * straight to the store: copies of that account's line in journal `j`, with
   * only `field` set, at most the cap each, signed `sign`.
   */
  async function fill(store: Store, j: PostedJournal, account: string, field: Field, sign: bigint, total: Total, target: bigint): Promise<void> {
    const pattern = j.lines.find((l) => l.accountId === account)!;
    const lines: PostedLine[] = [];
    const gap = target - valueOf(store, account, total);
    for (let left = gap < 0n ? -gap : gap; left > 0n;) {
      const step = left < AMOUNT_MAX ? left : AMOUNT_MAX;
      const amounts = { txAmount: 0n, functionalAmount: 0n, reportingAmount: 0n, quantity: field === "quantity" ? 0n : undefined, [field]: sign * step };
      lines.push({ ...pattern, ...amounts, id: `fill-${lines.length}`, lineNo: lines.length + 1 });
      left -= step;
    }
    const head = store.chainHead(US);
    await store.commit({ entityIds: [US], keys: [], journalIds: [] }, (tx) => tx.appendJournal({
      ...j, id: "fill", sequenceNo: head.sequenceNo + 1, prevHash: head.hash, hash: "f".repeat(64), lines,
    }));
    expect(valueOf(store, account, total)).toBe(target);
  }

  it.each(cases)("$total reaches $limit and goes no further", async ({ total, field, account, sign, limit }) => {
    const { store, engine } = setup();
    // One unit: a cent each way, or one barrel.
    const unit = (key: string) => engine.submit(post(key, [field === "quantity"
      ? journal([line(A.barrels, 0n, { quantity: { value: sign, scale: 0, unit: "bbl" } })])
      : simple(1n)]));
    const first = await unit("first");
    if (first.status !== "posted") throw new Error(JSON.stringify(first));
    const value = () => valueOf(store, account, total);
    // One unit short of the limit.
    await fill(store, store.journal(first.journalIds[0]!)!, account, field, sign, total, limit - (limit > 0n ? 1n : -1n));

    // Exactly the limit: Postgres stores it, and so does this store.
    expect((await unit("onto")).status).toBe("posted");
    expect(value()).toBe(limit);
    // One unit past it is refused, and nothing is written.
    const journals = store.allJournals().length;
    expect(codes(await unit("past"))).toEqual(["BALANCE_TOO_LARGE"]);
    expect(store.allJournals()).toHaveLength(journals);
    expect(value()).toBe(limit);
  });

  it("adds up a commit's lines on one row before checking: two units into a row one short of the limit are refused", async () => {
    const { store, engine } = setup();
    const first = await engine.submit(post("first", [simple(1n)]));
    if (first.status !== "posted") throw new Error(JSON.stringify(first));
    await fill(store, store.journal(first.journalIds[0]!)!, A.supplies, "txAmount", 1n, "txDebit", BALANCE_MAX - 1n);
    // Each line alone would land exactly on the limit; the two together pass it.
    const journals = store.allJournals().length;
    expect(codes(await engine.submit(post("two", [journal([line(A.supplies, 1n), line(A.supplies, 1n), line(A.cash, -2n)])])))).toEqual(["BALANCE_TOO_LARGE"]);
    expect(store.allJournals()).toHaveLength(journals);
    expect(valueOf(store, A.supplies, "txDebit")).toBe(BALANCE_MAX - 1n);
    // One of them alone still fits.
    expect((await engine.submit(post("one", [simple(1n)]))).status).toBe("posted");
    expect(valueOf(store, A.supplies, "txDebit")).toBe(BALANCE_MAX);
  });

  it("refuses a posting whose own quantity for a row is past 64 bits, though the row's total would come back in range", async () => {
    // Postgres adds each row's sum of a commit's lines to the stored total as
    // one bigint, so that sum has to fit on its own.
    const { store, engine } = setup();
    const q = (value: bigint) => line(A.barrels, 0n, { quantity: { value, scale: 0, unit: "bbl" } });
    const many = (n: number, value: bigint) => journal(Array.from({ length: n }, () => q(value)));
    expect((await engine.submit(post("down", [many(4612, -AMOUNT_MAX)]))).status).toBe("posted");
    // 9,224 lines of the cap come to more than 2^63 - 1, though the total would end near 4.6 * 10^18.
    expect(codes(await engine.submit(post("up", [many(9224, AMOUNT_MAX)])))).toEqual(["BALANCE_TOO_LARGE"]);
    // The same lines in two postings fit: each one's sum, and the total, are in range.
    expect((await engine.submit(post("up-1", [many(4612, AMOUNT_MAX)]))).status).toBe("posted");
    expect((await engine.submit(post("up-2", [many(4612, AMOUNT_MAX)]))).status).toBe("posted");
    expect(store.balanceRows().find((r) => r.accountId === A.barrels)!.quantity).toBe(4612n * AMOUNT_MAX);
    expect(checkInvariants(store)).toEqual([]);
  });
});
