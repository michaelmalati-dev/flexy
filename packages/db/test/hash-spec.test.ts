// The journal hash covers what docs/hash-spec.md publishes, and that is what
// Postgres keeps (#28 L2, LED-2). A source is kept as its type, ID and
// version, so a journal posted with anything more on its source must still
// verify once it is read back.

import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, type PostingRequest } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase } from "./support";

if (!DATABASE_URL) {
  describe("Hash spec on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("the stored journal hashes as published (#28 L2, LED-2)", () => {
    it("a source with an extra member is stored and hashed as its type, ID and version", async () => {
      const o = await newOrg(db.pool);
      const r = await o.engine.submit({
        mode: "post", key: "k1", principalId: o.ids.michael!,
        source: { type: "manual_journal", id: "batch-7", note: "from the import" } as PostingRequest["source"],
        journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount: 500n }, { accountId: o.ids.cash!, amount: -500n }] }],
      });
      if (r.status !== "posted") throw new Error(r.status);
      const reader = await o.store.reader();
      expect(reader.allJournals()[0]!.source).toEqual({ type: "manual_journal", id: "batch-7" });
      expect(checkInvariants(reader)).toEqual([]);
    });
  });
}
