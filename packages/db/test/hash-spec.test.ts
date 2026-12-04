// The journal hash covers what docs/hash-spec.md publishes, and that is what
// Postgres keeps (#28 L2, LED-2). A source is kept as its type, ID and
// version, so a journal posted with anything more on its source must still
// verify once it is read back. What Postgres would keep in another form (an
// ID that isn't text, a date that isn't YYYY-MM-DD) is refused instead
// (review of #108).

import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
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

    /** A statistical account for quantities, made by an audited command. */
    async function withBarrels(o: Org): Promise<string> {
      const id = randomUUID();
      const r = await o.commands.execute({ key: `barrels-${id}`, principalId: o.ids.michael!, command: {
        type: "account.create", account: { id, code: "9000", name: "Barrels", type: "asset", statistical: true, activeFrom: "2020-01-01", dimensionRules: {} },
      } });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
      return id;
    }
    const barrels = (o: Org, key: string, account: string, unit: string): Promise<PostingResult> => o.engine.submit({
      mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" },
      journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: account, amount: 0n, quantity: { value: 5n, scale: 0, unit } }] }],
    });

    it("refuses source and unit text Postgres can't keep as sent, without throwing, and stores nothing (review of #108)", async () => {
      const o = await newOrg(db.pool);
      const account = await withBarrels(o);
      // Before: a lone surrogate posted and read back as U+FFFD, failing verification for good; a NUL made Postgres throw.
      expect(codesOf(await submit(o, "surrogate-id", { type: "manual_journal", id: "x\ud800y" }))).toEqual(["SOURCE_INVALID source.id"]);
      expect(codesOf(await submit(o, "nul-type", { type: "manual\u0000journal" }))).toEqual(["SOURCE_INVALID source.type"]);
      expect(codesOf(await submit(o, "nul-id", { type: "manual_journal", id: "x\u0000y" }))).toEqual(["SOURCE_INVALID source.id"]);
      expect(codesOf(await barrels(o, "surrogate-unit", account, "b\ud800l"))).toEqual(["QUANTITY_INVALID quantity.unit"]);
      expect(codesOf(await barrels(o, "nul-unit", account, "b\u0000l"))).toEqual(["QUANTITY_INVALID quantity.unit"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
    });

    it("keeps source and unit text outside ASCII exactly as sent, and it verifies", async () => {
      const o = await newOrg(db.pool);
      const account = await withBarrels(o);
      expect(codesOf(await submit(o, "emoji", { type: "import", id: "café-😀-1" }))).toEqual(["posted"]);
      expect(codesOf(await barrels(o, "cubic", account, "m³"))).toEqual(["posted"]);
      const reader = await o.store.reader();
      expect(reader.allJournals().map((j) => j.source)).toContainEqual({ type: "import", id: "café-😀-1" });
      expect(reader.allJournals().flatMap((j) => j.lines.map((l) => l.unit)).filter((u) => u !== undefined)).toEqual(["m³"]);
      expect(checkInvariants(reader)).toEqual([]);
    });

    it("reverses a journal whose stored source has an empty ID, as one posted before these checks (review of #108)", async () => {
      const o = await newOrg(db.pool);
      const posted = await submit(o, "old", { type: "manual_journal", id: "batch-7" });
      if (posted.status !== "posted") throw new Error(posted.status);
      const id = posted.journalIds[0]!;
      const c = await db.owner.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role = replica");
        await c.query("update journal set source_id = '' where id = $1", [id]);
        await c.query("commit");
      } finally {
        c.release();
      }
      const r = await o.engine.reverse({ journalId: id, key: "rev", principalId: o.ids.michael! });
      expect(codesOf(r)).toEqual(["posted"]);
      if (r.status !== "posted") return;
      expect((await o.store.loadJournal(r.journalIds[0]!))!.source).toEqual({ type: "manual_journal", id: "" });
    });
  });
}
