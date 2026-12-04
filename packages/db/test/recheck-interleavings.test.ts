// The setup and reversal rechecks under the commit's locks, on Postgres
// (#28 M6, LED-14): the change lands after validation and before the commit
// takes its locks, made the way it would be in production, by an audited
// command or a twin posting.

import { afterAll, describe, expect, it } from "vitest";
import type { PostingRequest, PostingResult } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
const req = (o: Org, key: string): PostingRequest => ({
  mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" },
  journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount: 100n }, { accountId: o.ids.cash!, amount: -100n }] }],
});

/** Runs `change` once, inside the next commit, before it takes its locks. */
function interleave(o: Org, change: () => Promise<unknown>) {
  const commit = o.store.commit.bind(o.store);
  let done = false;
  o.store.commit = async (plan, work) => {
    if (!done) { done = true; await change(); }
    return commit(plan, work);
  };
}

if (!DATABASE_URL) {
  describe("Postgres recheck interleavings", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: setup and reversals rechecked under the locks (#28 M6, LED-14)", () => {
    it("refuses a posting to an account locked after it was validated; sent again, it is told why", async () => {
      const o = await newOrg(db.pool);
      interleave(o, async () => {
        const r = await o.commands.execute({ key: "lock-supplies", principalId: o.ids.michael!, command: {
          type: "account.update", accountId: o.ids.supplies!, changes: { lockedFrom: "2026-12-01" },
        } });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      });
      const r = await o.engine.submit(req(o, "k1"));
      expect(r.status === "refused" && r.errors).toEqual([
        { code: "SNAPSHOT_STALE", message: `Setup changed while posting (account ${o.ids.supplies}); validate again` },
      ]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
      expect(codes(await o.engine.submit(req(o, "k1")))).toEqual(["ACCOUNT_LOCKED"]);
    });

    it("refuses a reversal whose original a twin reversed first, naming it", async () => {
      const o = await newOrg(db.pool);
      const original = await o.engine.submit(req(o, "k1"));
      if (original.status !== "posted") throw new Error(original.status);
      const id = original.journalIds[0]!;
      let twin: PostingResult | undefined;
      interleave(o, async () => { twin = await o.engine.reverse({ journalId: id, key: "rev-twin", principalId: o.ids.michael! }); });
      const r = await o.engine.reverse({ journalId: id, key: "rev", principalId: o.ids.michael! });
      expect(twin?.status).toBe("posted");
      // The unique key on reverses_journal_id refuses it too, but without naming the journal.
      expect(r.status === "refused" && r.errors).toEqual([
        { code: "JOURNAL_ALREADY_REVERSED", message: "That journal has already been reversed", journal: 0 },
      ]);
      expect((await o.store.reader()).allJournals()).toHaveLength(2);
    });
  });
}
