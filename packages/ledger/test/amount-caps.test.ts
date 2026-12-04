// Issue #28 M4: amounts are capped (LED-9), so sums stay inside the
// database's 64-bit columns and the balance cache can't be pushed past them
// (LED-14). The memory store refuses what Postgres would refuse.

import { describe, expect, it } from "vitest";
import { AMOUNT_MAX, BALANCE_MAX, checkInvariants, type PostingResult } from "../src";
import { A, UK, journal, line, post, setup, simple } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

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
