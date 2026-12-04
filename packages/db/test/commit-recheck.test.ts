// The M2 interleavings on Postgres (#55, from the #47 review): a soft close
// or a role change that lands after validation and before the commit takes
// its locks is seen under the locks (CLS-1, AI-4).

import { afterAll, describe, expect, it } from "vitest";
import type { PostingRequest, PostingResult, SetupCommand } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
const req = (o: Org, key: string, principalId: string): PostingRequest => ({
  mode: "post", key, principalId, source: { type: "manual_journal" },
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

let n = 0;
async function command(o: Org, c: SetupCommand) {
  const r = await o.commands.execute({ key: `recheck-${n++}`, principalId: o.ids.michael!, command: c });
  if (r.status !== "done") throw new Error(JSON.stringify(r));
}
const softClose = (o: Org): SetupCommand => ({ type: "period.setStatus", entityId: o.ids.us!, periodId: o.ids.dec!, module: "gl", status: "soft_closed" });

if (!DATABASE_URL) {
  describe("Postgres commit rechecks", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: soft close rechecked under the locks (CLS-1)", () => {
    it("refuses a posting by someone without soft_close when the period soft-closes after validation", async () => {
      const o = await newOrg(db.pool);
      interleave(o, () => command(o, softClose(o)));
      expect(codes(await o.engine.submit(req(o, "k", o.ids.controller!)))).toEqual(["PERIOD_SOFT_CLOSED"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
    });

    it("still lets the soft-close role post when the period soft-closes after validation", async () => {
      const o = await newOrg(db.pool);
      interleave(o, () => command(o, softClose(o)));
      expect((await o.engine.submit(req(o, "k", o.ids.michael!))).status).toBe("posted");
    });

    it("refuses when the poster loses the soft-close role after validation", async () => {
      const o = await newOrg(db.pool);
      await command(o, softClose(o));
      interleave(o, () => command(o, { type: "principal.setRoles", principalId: o.ids.michael!, roles: ["admin"] }));
      expect(codes(await o.engine.submit(req(o, "k", o.ids.michael!)))).toEqual(["PERIOD_SOFT_CLOSED"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
    });
  });
}
