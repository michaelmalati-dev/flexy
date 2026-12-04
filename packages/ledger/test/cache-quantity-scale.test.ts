// The balance cache keeps one unit's quantities apart by scale, and the
// checker compares every total it holds (#28 L5; LED-14, invariant 11).
// Before, 1,250 bbl at scale 0 and 1.5 bbl at scale 1 (15 tenths) were added
// into one total of 1,265, and a row whose debits and credits were both
// inflated by the same amount passed the checker.

import { describe, expect, it } from "vitest";
import { checkInvariants, type BalanceRow, type LedgerReader, type PostingResult } from "../src";
import { A, MICHAEL, journal, line, post, setup, simple } from "./fixtures";

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}`);
  return r;
}

const barrels = (value: bigint, scale: number) => journal([line(A.barrels, 0n, { quantity: { value, scale, unit: "bbl" } })]);

/** The store's own reader, with its cache rows replaced. */
function withRows(store: ReturnType<typeof setup>["store"], rows: readonly BalanceRow[]): LedgerReader {
  return Object.assign(Object.create(store) as typeof store, { balanceRows: () => rows });
}

describe("quantities in the balance cache (#28 L5, LED-14)", () => {
  it("keeps a unit's quantities apart by scale, so each row's total is exact", async () => {
    const { store, engine } = setup();
    posted(await engine.submit(post("whole", [barrels(1250n, 0)])));
    const tenths = posted(await engine.submit(post("tenths", [barrels(15n, 1)])));
    const rows = () => store.balanceRows().filter((r) => r.accountId === A.barrels)
      .map((r) => ({ unit: r.unit, quantityScale: r.quantityScale, quantity: r.quantity, lineCount: r.lineCount }))
      .sort((a, b) => a.quantityScale - b.quantityScale);
    expect(rows()).toEqual([
      { unit: "bbl", quantityScale: 0, quantity: 1250n, lineCount: 1 },
      { unit: "bbl", quantityScale: 1, quantity: 15n, lineCount: 1 },
    ]);
    // A reversal carries its original's scale, so it lands in the same row.
    posted(await engine.reverse({ journalId: tenths.journalIds[0]!, key: "undo-tenths", principalId: MICHAEL }));
    expect(rows()).toEqual([
      { unit: "bbl", quantityScale: 0, quantity: 1250n, lineCount: 1 },
      { unit: "bbl", quantityScale: 1, quantity: 0n, lineCount: 2 },
    ]);
    expect(checkInvariants(store)).toEqual([]);
  });

  it("puts a line with no quantity in the row at scale 0", async () => {
    const { store, engine } = setup();
    posted(await engine.submit(post("k1", [simple(500n)])));
    expect(store.balanceRows().map((r) => [r.unit, r.quantityScale, r.quantity])).toEqual([["", 0, 0n], ["", 0, 0n]]);
  });

  it("the checker finds quantities of two scales added into one row", async () => {
    const { store, engine } = setup();
    posted(await engine.submit(post("whole", [barrels(1250n, 0)])));
    posted(await engine.submit(post("tenths", [barrels(15n, 1)])));
    // What the cache held before: one row per unit, its total adding whole barrels and tenths.
    const rows = store.balanceRows();
    const [whole, tenths] = [rows.find((r) => r.quantityScale === 0 && r.accountId === A.barrels)!, rows.find((r) => r.quantityScale === 1)!];
    const merged = { ...whole, quantity: whole.quantity + tenths.quantity, lineCount: whole.lineCount + tenths.lineCount };
    const failures = checkInvariants(withRows(store, [...rows.filter((r) => r !== whole && r !== tenths), merged]));
    expect(failures).toContain("cache has 1 rows, lines imply 2");
    expect(failures.some((f) => f.startsWith("cache row ") && f.includes(A.barrels))).toBe(true);
  });

  it("the checker compares gross debits and credits, not only their difference", async () => {
    const { store, engine } = setup();
    posted(await engine.submit(post("k1", [simple(500n)])));
    const rows = store.balanceRows();
    for (const [debit, credit] of [["txDebit", "txCredit"], ["functionalDebit", "functionalCredit"], ["reportingDebit", "reportingCredit"]] as const) {
      // Both sides inflated by the same amount: the net is unchanged.
      const inflated = rows.map((r, i) => (i === 0 ? { ...r, [debit]: r[debit] + 700n, [credit]: r[credit] + 700n } : r));
      expect(checkInvariants(withRows(store, inflated)), debit).toEqual([`cache row ${cacheKeyOf(rows[0]!)} disagrees with the lines`]);
    }
    const quantity = rows.map((r, i) => (i === 0 ? { ...r, quantity: r.quantity + 1n } : r));
    expect(checkInvariants(withRows(store, quantity))).toEqual([`cache row ${cacheKeyOf(rows[0]!)} disagrees with the lines`]);
    expect(checkInvariants(store)).toEqual([]);
  });
});

/** The key the checker names a cache row by. */
function cacheKeyOf(r: BalanceRow): string {
  return [r.entityId, r.layerId, r.accountId, r.dimensionSetId, r.txCurrency, r.unit, r.quantityScale, r.periodId].join("|");
}
