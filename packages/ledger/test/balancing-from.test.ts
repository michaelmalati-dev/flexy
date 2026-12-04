// Issue #60 and the review of #68: a balancing dimension balances from its
// balancingFrom date (ENT-4, invariant 3), in every step alike. Due-to and
// due-from lines only move value between funds of a journal that balances.
// An exact mirror of a posted journal may always post (LED-2).

import { describe, expect, it } from "vitest";
import { checkInvariants, type PostingResult } from "../src";
import { A, DEPT, FUND, GRANT, MICHAEL, OPERATING, OPS_DEPT, journal, line, post, setup } from "./fixtures";

const FROM = "2026-12-10";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}: ${JSON.stringify(codes(r))}`);
  return r;
}

/** Funds start balancing on Dec 10, 2026 (or the date given); December is open. */
function world(balancingFrom = FROM) {
  const w = setup({ withFunds: true });
  w.store.addDimension({ id: FUND, code: "FUND", name: "Fund", balancing: true, balancingFrom, dueFromAccountId: A.dueFrom, dueToAccountId: A.dueTo });
  return w;
}
const op = { dimensions: { [FUND]: OPERATING } };
const grant = { dimensions: { [FUND]: GRANT } };

/** Supplies in the operating fund, cash with no fund: uneven before the dimension balances. */
const uneven = (effectiveDate: string) => journal([line(A.supplies, 10000n, op), line(A.cash, -10000n)], { effectiveDate });
/** All euros, one fund on every line, needing a cent of rounding in a USD entity. */
const eurWithFund = (effectiveDate: string) => journal([
  line(A.software, 3333n, { currency: "EUR", ...op }), line(A.software, 3333n, { currency: "EUR", ...op }),
  line(A.software, 3334n, { currency: "EUR", ...op }), line(A.eurBank, -10000n, { currency: "EUR", ...op }),
], { effectiveDate });

describe("balancing dimensions start on balancingFrom (ENT-4, invariant 3)", () => {
  it("posts a journal dated before balancingFrom that carries a fund on only some lines, with no engine lines", async () => {
    const { store, engine } = world();
    const r = posted(await engine.submit(post("k1", [uneven("2026-12-03")])));
    const lines = store.journal(r.journalIds[0]!)!.lines;
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => l.engineLine !== undefined)).toBe(false);
    expect(checkInvariants(store, store.dimensions())).toEqual([]);
  });

  it("still refuses the same journal dated on or after balancingFrom", async () => {
    const { engine } = world();
    expect(codes(await engine.submit(post("k1", [uneven(FROM)])))).toContain("DIMENSION_REQUIRED");
  });

  it("the rounding step follows the same date: before it the fund is an ordinary dimension", async () => {
    const { store, engine } = world();
    const r = posted(await engine.submit(post("before", [eurWithFund("2026-12-03")])));
    expect(store.journal(r.journalIds[0]!)!.lines[4]).toMatchObject({ engineLine: "rounding", functionalAmount: -1n, dimensions: {} });
    // From the start date a rounding line per fund is needed, which isn't built: refused by name.
    expect(codes(await engine.submit(post("after", [eurWithFund(FROM)])))).toContain("ROUNDING_WITH_BALANCING_DIMENSION");
    expect(checkInvariants(store, store.dimensions())).toEqual([]);
  });
});

describe("due-to/due-from lines move value between funds; they never make up a difference (ENT-4)", () => {
  it("refuses a journal that is out by 10.00 inside one fund", async () => {
    const { store, engine } = world("2026-01-01");
    const r = await engine.submit(post("k", [journal([line(A.supplies, 10000n, op), line(A.cash, -9000n, op)])]));
    expect(codes(r)).toEqual(["UNBALANCED_FUNCTIONAL", "UNBALANCED_REPORTING", "UNBALANCED_TRANSACTION", "UNBALANCED_DIMENSION"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("refuses a journal that is out across two funds", async () => {
    const { store, engine } = world("2026-01-01");
    const r = await engine.submit(post("k", [journal([line(A.supplies, 10000n, op), line(A.cash, -9000n, grant)])]));
    expect(codes(r)).toContain("UNBALANCED_FUNCTIONAL");
    expect(codes(r)).toContain("UNBALANCED_DIMENSION");
    expect(store.allJournals()).toHaveLength(0);
  });

  it("refuses a currency difference inside one fund: EUR 100.00 against USD 105.00", async () => {
    const { store, engine } = world("2026-01-01");
    const r = await engine.submit(post("k", [journal([line(A.software, 10000n, { currency: "EUR", ...op }), line(A.cash, -10500n, op)])]));
    expect(codes(r)).toContain("UNBALANCED_FUNCTIONAL");
    expect(store.allJournals()).toHaveLength(0);
  });

  it("still adds due-to and due-from lines to a balanced journal that crosses funds", async () => {
    const { store, engine } = world("2026-01-01");
    const r = posted(await engine.submit(post("k", [journal([line(A.supplies, 10000n, op), line(A.cash, -10000n, grant)])])));
    const lines = store.journal(r.journalIds[0]!)!.lines;
    expect(lines.filter((l) => l.engineLine === "balancing").map((l) => [l.accountId, l.dimensions[FUND], l.functionalAmount]))
      .toEqual([[A.dueFrom, GRANT, 10000n], [A.dueTo, OPERATING, -10000n]]);
    expect(checkInvariants(store, store.dimensions())).toEqual([]);
  });
});

describe("an exact mirror of a posted journal may always post (LED-2)", () => {
  it("reverses a pre-balancingFrom journal with a reversal dated after balancingFrom, and reverses that", async () => {
    const { store, engine } = world();
    const r = posted(await engine.submit(post("k1", [uneven("2026-12-03")])));
    const rev = posted(await engine.reverse({ journalId: r.journalIds[0]!, key: "rev-1", principalId: MICHAEL, effectiveDate: "2026-12-15" }));
    const reversal = store.journal(rev.journalIds[0]!)!;
    expect(reversal.effectiveDate).toBe("2026-12-15");
    expect(reversal.lines.map((l) => l.functionalAmount)).toEqual([-10000n, 10000n]);
    expect(checkInvariants(store, store.dimensions())).toEqual([]);
    posted(await engine.reverse({ journalId: rev.journalIds[0]!, key: "rev-2", principalId: MICHAEL, effectiveDate: "2026-12-16" }));
    expect(checkInvariants(store, store.dimensions())).toEqual([]);
  });

  it("reverses a journal posted before the fund existed, when the fund's start date is backdated past it", async () => {
    const { store, engine } = setup({ withFunds: false });
    const r = posted(await engine.submit(post("o", [journal([line(A.supplies, 10000n), line(A.cash, -10000n)])])));
    // Funds are introduced later, balancing from Dec 1: before the journal's date.
    store.addDimension({ id: FUND, code: "FUND", name: "Fund", balancing: true, balancingFrom: "2026-12-01", dueFromAccountId: A.dueFrom, dueToAccountId: A.dueTo })
      .addDimensionValue({ id: OPERATING, dimensionId: FUND, code: "OPERATING", name: "Operating", activeFrom: "2020-01-01", acceptsPostings: true, version: 1 });
    posted(await engine.reverse({ journalId: r.journalIds[0]!, key: "rev", principalId: MICHAEL, effectiveDate: "2026-12-20" }));
    // A new journal with no fund is still refused.
    expect(codes(await engine.submit(post("n", [journal([line(A.supplies, 10000n), line(A.cash, -10000n)])])))).toContain("DIMENSION_REQUIRED");
  });

  it("keeps the mirror check strict: a reversal that changes a fund is refused", async () => {
    const { store, engine } = world();
    const r = posted(await engine.submit(post("k1", [uneven("2026-12-03")])));
    const original = store.journal(r.journalIds[0]!)!;
    const bad = await engine.submit(post("bad", [{
      entityId: original.entityId, effectiveDate: "2026-12-15", type: "reversal", reversesJournalId: original.id,
      lines: original.lines.map((l) => ({ accountId: l.accountId, amount: -l.txAmount, dimensions: { [FUND]: GRANT }, functionalAmount: -l.functionalAmount, reportingAmount: -l.reportingAmount })),
    }]));
    expect(codes(bad)).toContain("REVERSAL_MISMATCH");
  });
});

describe("the checker follows the engine's fund rule", () => {
  it("reports a fund imbalance dated on or after balancingFrom, and not one dated before", async () => {
    const { store, engine } = world();
    const balanced = (effectiveDate: string) => journal([line(A.supplies, 10000n, op), line(A.cash, -10000n, op)], { effectiveDate });
    const before = posted(await engine.submit(post("k0", [balanced("2026-12-03")])));
    const after = posted(await engine.submit(post("k1", [balanced("2026-12-12")])));
    const tamper = (id: string) => store.tamperForTest(id, (j) => ({ ...j, lines: j.lines.map((l, i) => (i === 1 ? { ...l, dimensions: { [FUND]: GRANT } } : l)) }));
    tamper(before.journalIds[0]!);
    expect(checkInvariants(store, store.dimensions()).filter((f) => f.includes("unbalanced by"))).toEqual([]);
    tamper(after.journalIds[0]!);
    expect(checkInvariants(store, store.dimensions()).filter((f) => f.includes("unbalanced by"))).toEqual([`journal ${after.journalIds[0]} unbalanced by ${FUND}`]);
    // The ID and date alone work the same.
    expect(checkInvariants(store, [{ id: FUND, balancingFrom: FROM }]).filter((f) => f.includes("unbalanced by"))).toHaveLength(1);
  });

  it("takes whole dimensions and skips the ones that don't balance", async () => {
    const { store, engine } = world();
    // A department on one line only: fine for the engine, and for the checker.
    posted(await engine.submit(post("k", [journal([line(A.supplies, 10000n, { dimensions: { [DEPT]: OPS_DEPT } }), line(A.cash, -10000n)])])));
    expect(store.dimensions().some((d) => d.id === DEPT && !d.balancing)).toBe(true);
    expect(checkInvariants(store, store.dimensions())).toEqual([]);
  });
});
