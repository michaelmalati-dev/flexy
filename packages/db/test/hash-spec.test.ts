// The journal hash covers what docs/hash-spec.md publishes, and that is what
// Postgres keeps (#28 L2, LED-2). A source is kept as its type, ID and
// version, so a journal posted with anything more on its source must still
// verify once it is read back. What Postgres would keep in another form (an
// ID that isn't text, a date that isn't YYYY-MM-DD) is refused instead
// (review of #108).

import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, type PostingRequest, type PostingResult } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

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

    const submit = (o: Org, key: string, source: unknown, effectiveDate = "2026-12-03"): Promise<PostingResult> => o.engine.submit({
      mode: "post", key, principalId: o.ids.michael!, source: source as PostingRequest["source"],
      journals: [{ entityId: o.ids.us!, effectiveDate, lines: [{ accountId: o.ids.supplies!, amount: 500n }, { accountId: o.ids.cash!, amount: -500n }] }],
    });
    const codesOf = (r: PostingResult) => (r.status === "refused" ? r.errors.map((e) => `${e.code} ${e.field}`) : [r.status]);

    it("refuses what Postgres would keep in another form, and stores nothing", async () => {
      const o = await newOrg(db.pool);
      // Before the review of #108 each of these posted, then read back changed and failed verification for good.
      expect(codesOf(await submit(o, "null-id", { type: "manual_journal", id: null }))).toEqual(["SOURCE_INVALID source.id"]);
      expect(codesOf(await submit(o, "number-id", { type: "manual_journal", id: 42 }))).toEqual(["SOURCE_INVALID source.id"]);
      expect(codesOf(await submit(o, "short-date", { type: "manual_journal" }, "2026-12-3"))).toEqual(["DATE_INVALID effectiveDate"]);
      expect(codesOf(await submit(o, "timestamp", { type: "manual_journal" }, "2026-12-03T10:00:00Z"))).toEqual(["DATE_INVALID effectiveDate"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
    });

    it("a source of a type alone, or with a text ID and a version, comes back as it was posted and verifies", async () => {
      const o = await newOrg(db.pool);
      const sources = [{ type: "manual_journal" }, { type: "invoice", id: "doc-1", version: 3 }];
      for (const [i, source] of sources.entries()) expect(codesOf(await submit(o, `k${i}`, source))).toEqual(["posted"]);
      const reader = await o.store.reader();
      expect(reader.allJournals().map((j) => j.source)).toEqual(sources);
      expect(reader.allJournals().map((j) => j.effectiveDate)).toEqual(["2026-12-03", "2026-12-03"]);
      expect(checkInvariants(reader)).toEqual([]);
    });
  });
}
