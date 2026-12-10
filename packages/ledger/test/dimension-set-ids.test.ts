// A dimension set's ID is the hash of its members (docs/hash-spec.md). The
// journal hash covers the ID, not the members stored under it, so the checker
// recomputes each set's ID from its stored members (#116; LED-2, DIM-1).

import { describe, expect, it } from "vitest";
import { checkInvariants, dimensionSetId, verifyChains, type LedgerReader, type PostingResult } from "../src";
import { A, DEPT, FUND, GRANT, OPS_DEPT, SALES_DEPT, journal, line, post, setup } from "./fixtures";

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}`);
  return r;
}

/** One journal: rent for the sales department, paid from cash. */
async function ledger() {
  const { store, engine } = setup();
  const r = posted(await engine.submit(post("rent", [journal([
    line(A.rent, 700n, { dimensions: { [DEPT]: SALES_DEPT } }), line(A.cash, -700n),
  ])])));
  return { store, journalId: r.journalIds[0]! };
}

const salesSet = dimensionSetId({ [DEPT]: SALES_DEPT });

/** The store as a reader whose stored sets were edited behind the engine's back. */
function withSets(store: LedgerReader, edit: (sets: Map<string, Readonly<Record<string, string>>>) => void): LedgerReader {
  const sets = new Map(store.allDimensionSets!());
  edit(sets);
  return {
    allJournals: () => store.allJournals(), chainHeads: () => store.chainHeads(), balanceRows: () => store.balanceRows(),
    dimensionSet: (id) => sets.get(id), allDimensionSets: () => sets,
  };
}

describe("a dimension set's ID is checked against its stored members (#116)", () => {
  it("a ledger as the engine wrote it passes, and lists every set it stored", async () => {
    const { store } = await ledger();
    expect(Object.fromEntries(store.allDimensionSets())).toEqual({ [salesSet]: { [DEPT]: SALES_DEPT }, [dimensionSetId({})]: {} });
    expect(checkInvariants(store)).toEqual([]);
    expect(verifyChains(store.allJournals(), store.chainHeads()).ok).toBe(true);
  });

  it("the chain verifier reports a line whose dimensions no longer give its set ID: a member added", async () => {
    const { store, journalId } = await ledger();
    store.tamperForTest(journalId, (j) => ({ ...j, lines: j.lines.map((l) => (l.lineNo === 1 ? { ...l, dimensions: { ...l.dimensions, [FUND]: GRANT } } : l)) }));
    expect(verifyChains(store.allJournals(), store.chainHeads()).problems).toEqual([
      { entityId: "entity-us", sequenceNo: 1, problem: "line 1 carries dimensions that do not give its dimension set ID" },
    ]);
    expect(checkInvariants(store)).toContain("chain entity-us #1: line 1 carries dimensions that do not give its dimension set ID");
  });

  it("the chain verifier reports a changed value and a removed member too", async () => {
    for (const dimensions of [{ [DEPT]: OPS_DEPT }, {}]) {
      const { store, journalId } = await ledger();
      store.tamperForTest(journalId, (j) => ({ ...j, lines: j.lines.map((l) => (l.lineNo === 1 ? { ...l, dimensions } : l)) }));
      expect(verifyChains(store.allJournals(), store.chainHeads()).problems.map((p) => p.problem))
        .toEqual(["line 1 carries dimensions that do not give its dimension set ID"]);
    }
  });

  it("checkInvariants reports a stored set whose members do not give its ID", async () => {
    const { store } = await ledger();
    const added = withSets(store, (sets) => sets.set(salesSet, { [DEPT]: SALES_DEPT, [FUND]: GRANT }));
    expect(checkInvariants(added)).toEqual([`dimension set ${salesSet} does not match its stored members`]);
    const emptied = withSets(store, (sets) => sets.set(salesSet, {}));
    expect(checkInvariants(emptied)).toEqual([`dimension set ${salesSet} does not match its stored members`]);
    // The set no line uses yet is checked as well: a line could use it tomorrow.
    const unused = withSets(store, (sets) => sets.set("f".repeat(64), { [DEPT]: OPS_DEPT }));
    expect(checkInvariants(unused)).toEqual([`dimension set ${"f".repeat(64)} does not match its stored members`]);
  });

  it("checkInvariants reports a set a line or a cache row uses that isn't stored", async () => {
    const { store } = await ledger();
    const gone = withSets(store, (sets) => sets.delete(salesSet));
    expect(checkInvariants(gone)).toEqual([`dimension set ${salesSet} is used but not stored`]);
  });
});
