// Rechecks under the commit's locks that no test reached (#28 M6, LED-14):
// the setup a posting was validated against changes, or a twin reverses the
// same journal, after validation and before the commit. Each change lands
// inside store.commit, before the work runs.

import { describe, expect, it } from "vitest";
import type { PostingResult } from "../src";
import { A, DEPT, MICHAEL, SALES_DEPT, journal, line, post, setup, simple } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

/** Runs `change` once, inside the next commit, after validation and before the work. */
function interleave(store: ReturnType<typeof setup>["store"], change: () => unknown) {
  const commit = store.commit.bind(store);
  let done = false;
  store.commit = async (plan, work) => {
    if (!done) { done = true; await change(); }
    return commit(plan, work);
  };
}

describe("setup changed after validation (#28 M6, LED-14)", () => {
  it("refuses a posting to an account locked after it was validated; sent again, it is told why", async () => {
    const { store, engine } = setup();
    interleave(store, () => store.updateAccount(A.supplies, { lockedFrom: "2026-12-01" }));
    const r = await engine.submit(post("k1", [simple()]));
    expect(r.status === "refused" && r.errors).toEqual([
      { code: "SNAPSHOT_STALE", message: `Setup changed while posting (account ${A.supplies}); validate again` },
    ]);
    expect(store.allJournals()).toHaveLength(0);
    expect(codes(await engine.submit(post("k1", [simple()])))).toEqual(["ACCOUNT_LOCKED"]);
  });

  it("refuses a posting whose dimension value was retired after it was validated", async () => {
    const { store, engine } = setup();
    const sales = store.dimensionValue(SALES_DEPT)!;
    interleave(store, () => store.addDimensionValue({ ...sales, activeTo: "2026-11-30", version: sales.version + 1 }));
    const rent = journal([line(A.rent, 100n, { dimensions: { [DEPT]: SALES_DEPT } }), line(A.cash, -100n)]);
    const r = await engine.submit(post("k1", [rent]));
    expect(r.status === "refused" && r.errors).toEqual([
      { code: "SNAPSHOT_STALE", message: `Setup changed while posting (dimensionValue ${SALES_DEPT}); validate again` },
    ]);
    expect(store.allJournals()).toHaveLength(0);
  });
});

describe("a twin reverses the same journal first (#28 M6, LED-2)", () => {
  it("is refused under the locks, naming the reversal that can't post", async () => {
    const { store, engine } = setup();
    const original = await engine.submit(post("k1", [simple()]));
    if (original.status !== "posted") throw new Error(original.status);
    const id = original.journalIds[0]!;
    let twin: PostingResult | undefined;
    interleave(store, async () => { twin = await engine.reverse({ journalId: id, key: "rev-twin", principalId: MICHAEL }); });
    const r = await engine.reverse({ journalId: id, key: "rev", principalId: MICHAEL });
    expect(twin?.status).toBe("posted");
    // The store's unique key refuses it too, but without naming the journal.
    expect(r.status === "refused" && r.errors).toEqual([
      { code: "JOURNAL_ALREADY_REVERSED", message: "That journal has already been reversed", journal: 0 },
    ]);
    expect(store.allJournals()).toHaveLength(2);
  });
});
