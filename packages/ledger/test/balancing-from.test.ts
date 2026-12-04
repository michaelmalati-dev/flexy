// Issue #60: a balancing dimension balances from its balancingFrom date
// (ENT-4, invariant 3). Before it, a journal may carry fund values unevenly;
// a reversal follows the rule in force on its original's date (LED-2).

import { describe, expect, it } from "vitest";
import { checkInvariants, type PostingResult } from "../src";
import { A, FUND, GRANT, MICHAEL, OPERATING, journal, line, post, setup } from "./fixtures";

const FROM = "2026-12-10";
const FUNDS = [{ id: FUND, balancingFrom: FROM }];

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}: ${JSON.stringify(codes(r))}`);
  return r;
}

/** Funds start balancing on Dec 10, 2026; December is open. */
function world() {
  const w = setup({ withFunds: true });
  w.store.addDimension({ id: FUND, code: "FUND", name: "Fund", balancing: true, balancingFrom: FROM, dueFromAccountId: A.dueFrom, dueToAccountId: A.dueTo });
  return w;
}

/** Supplies in the operating fund, cash with no fund: uneven before the dimension balances. */
const uneven = (effectiveDate: string) => journal([
  line(A.supplies, 10000n, { dimensions: { [FUND]: OPERATING } }),
  line(A.cash, -10000n),
], { effectiveDate });

describe("balancing dimensions start on balancingFrom (ENT-4, invariant 3)", () => {
  it("posts a journal dated before balancingFrom that carries a fund on only some lines, with no engine lines", async () => {
    const { store, engine } = world();
    const r = posted(await engine.submit(post("k1", [uneven("2026-12-03")])));
    const lines = store.journal(r.journalIds[0]!)!.lines;
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => l.engineLine !== undefined)).toBe(false);
    expect(checkInvariants(store, FUNDS)).toEqual([]);
  });

  it("still refuses the same journal dated on or after balancingFrom", async () => {
    const { engine } = world();
    expect(codes(await engine.submit(post("k1", [uneven(FROM)])))).toContain("DIMENSION_REQUIRED");
    const r = await engine.submit(post("k2", [journal([
      line(A.supplies, 10000n, { dimensions: { [FUND]: OPERATING } }),
      line(A.cash, -10000n, { dimensions: { [FUND]: GRANT } }),
    ], { effectiveDate: FROM })]));
    // Balanced by the engine's due-to/due-from lines, as before.
    expect(posted(r).journalIds).toHaveLength(1);
  });

  it("reverses a pre-balancingFrom journal with a reversal dated after balancingFrom", async () => {
    const { store, engine } = world();
    const r = posted(await engine.submit(post("k1", [uneven("2026-12-03")])));
    const rev = posted(await engine.reverse({ journalId: r.journalIds[0]!, key: "rev-1", principalId: MICHAEL, effectiveDate: "2026-12-15" }));
    const reversal = store.journal(rev.journalIds[0]!)!;
    expect(reversal.effectiveDate).toBe("2026-12-15");
    expect(reversal.lines.map((l) => l.functionalAmount)).toEqual([-10000n, 10000n]);
    expect(checkInvariants(store, FUNDS)).toEqual([]);
    // And the reversal of that reversal follows the same original.
    posted(await engine.reverse({ journalId: rev.journalIds[0]!, key: "rev-2", principalId: MICHAEL, effectiveDate: "2026-12-16" }));
    expect(checkInvariants(store, FUNDS)).toEqual([]);
  });

  it("the checker still reports a fund imbalance dated on or after balancingFrom", async () => {
    const { store, engine } = world();
    const r = posted(await engine.submit(post("k1", [journal([
      line(A.supplies, 10000n, { dimensions: { [FUND]: OPERATING } }),
      line(A.cash, -10000n, { dimensions: { [FUND]: OPERATING } }),
    ], { effectiveDate: "2026-12-12" })])));
    store.tamperForTest(r.journalIds[0]!, (j) => ({ ...j, lines: j.lines.map((l, i) => (i === 1 ? { ...l, dimensions: { [FUND]: GRANT } } : l)) }));
    expect(checkInvariants(store, FUNDS).some((f) => f.includes(`unbalanced by ${FUND}`))).toBe(true);
    // A bare ID has no date, so it is checked on every journal, as before.
    expect(checkInvariants(store, [FUND]).some((f) => f.includes(`unbalanced by ${FUND}`))).toBe(true);
  });
});
