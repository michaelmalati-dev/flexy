// Issue #28 M1: the rounding line absorbs only real rounding (LED-9,
// invariant 1). A residual is rounding when the journal balances once each
// set of lines converted at one rate is converted as a whole.

import { describe, expect, it } from "vitest";
import { checkInvariants, type PostingResult } from "../src";
import { A, UK, journal, line, post, setup } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}: ${JSON.stringify(codes(r))}`);
  return r;
}

describe("the rounding line absorbs only rounding (LED-9)", () => {
  it("refuses one cent of real imbalance beside a zero foreign line", async () => {
    const { store, engine } = setup();
    const r = await engine.submit(post("k1", [journal([
      line(A.supplies, 1n),
      line(A.software, 0n, { currency: "EUR" }),
    ])]));
    expect(codes(r)).toEqual(["UNBALANCED_FUNCTIONAL", "UNBALANCED_REPORTING"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("refuses fifty cents of real imbalance beside 99 zero foreign lines", async () => {
    const { store, engine } = setup();
    const r = await engine.submit(post("k1", [journal([
      line(A.supplies, 50n),
      ...Array.from({ length: 99 }, () => line(A.software, 0n, { currency: "EUR" })),
    ])]));
    expect(codes(r)).toEqual(["UNBALANCED_FUNCTIONAL", "UNBALANCED_REPORTING"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("refuses a real cent beside lines that were converted", async () => {
    // EUR 100.00 at 1.0599 is USD 105.99. Paying 105.98 or 106.00 is a real difference, not rounding.
    const { engine } = setup();
    for (const [k, usd] of [["a", -10598n], ["b", -10600n]] as const) {
      const r = await engine.submit(post(k, [journal([line(A.software, 10000n, { currency: "EUR" }), line(A.cash, usd)])]));
      expect(codes(r)).toEqual(["UNBALANCED_FUNCTIONAL", "UNBALANCED_REPORTING"]);
    }
  });

  it("refuses a real cent hidden among euro lines that would round by a cent", async () => {
    // Three euro lines convert to USD 35.33 + 35.33 + 35.34 = 106.00; EUR 100.00 as a whole is 105.99.
    // Paid with USD 105.98: the old allowance (2 minor units for 4 lines) plugged the extra cent.
    const { engine } = setup();
    const r = await engine.submit(post("k1", [journal([
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3334n, { currency: "EUR" }),
      line(A.cash, -10598n),
    ])]));
    expect(codes(r)).toEqual(["UNBALANCED_FUNCTIONAL", "UNBALANCED_REPORTING"]);
  });

  it("posts a cross-currency journal to the cent, with a rounding line only for rounding", async () => {
    const { store, engine } = setup();
    // One euro line against dollars: nothing to round.
    const one = posted(await engine.submit(post("k1", [journal([line(A.software, 10000n, { currency: "EUR" }), line(A.cash, -10599n)])])));
    expect(store.journal(one.journalIds[0]!)!.lines).toHaveLength(2);
    // Three euro lines against the dollars EUR 100.00 is worth: one cent of rounding.
    const three = posted(await engine.submit(post("k2", [journal([
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3334n, { currency: "EUR" }),
      line(A.cash, -10599n),
    ])])));
    const lines = store.journal(three.journalIds[0]!)!.lines;
    expect(lines).toHaveLength(5);
    expect(lines[4]).toMatchObject({ engineLine: "rounding", accountId: A.rounding, functionalAmount: -1n, reportingAmount: -1n });
    expect(checkInvariants(store)).toEqual([]);
  });

  it("still rounds a single-currency foreign journal that balances in its own currency", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [journal([
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3334n, { currency: "EUR" }),
      line(A.eurBank, -10000n, { currency: "EUR" }),
    ], { entityId: UK, effectiveDate: "2026-12-15" })])));
    const rounding = store.journal(r.journalIds[0]!)!.lines[4]!;
    expect([rounding.engineLine, rounding.functionalAmount, rounding.reportingAmount]).toEqual(["rounding", 1n, -1n]);
  });

  it("the checker reports a rounding line larger than the converted lines allow", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [journal([
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3334n, { currency: "EUR" }),
      line(A.cash, -10599n),
    ])])));
    expect(checkInvariants(store)).toEqual([]);
    // Someone moves five dollars from cash to the rounding line behind the engine's back.
    store.tamperForTest(r.journalIds[0]!, (j) => ({ ...j, lines: j.lines.map((l) => (
      l.engineLine === "rounding" ? { ...l, functionalAmount: l.functionalAmount - 500n, reportingAmount: l.reportingAmount - 500n }
        : l.accountId === A.cash ? { ...l, txAmount: l.txAmount + 500n, functionalAmount: l.functionalAmount + 500n, reportingAmount: l.reportingAmount + 500n } : l)) }));
    expect(checkInvariants(store).some((f) => f.includes("rounding line"))).toBe(true);
  });
});
