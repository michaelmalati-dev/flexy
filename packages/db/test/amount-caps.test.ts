// Amount caps on Postgres (issue #28 M4; LED-9, LED-14). Valid postings
// can't push the balance cache past bigint, and a refused posting leaves
// the row usable.

import { afterAll, describe, expect, it } from "vitest";
import { AMOUNT_MAX, BALANCE_MAX, checkInvariants, type DraftJournal, type PostingRequest, type PostingResult } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
const req = (o: Org, key: string, journals: DraftJournal[]): PostingRequest =>
  ({ mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" }, journals });
const simple = (o: Org, amount: bigint): DraftJournal =>
  ({ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount }, { accountId: o.ids.cash!, amount: -amount }] });

if (!DATABASE_URL) {
  describe("Postgres amount caps", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres amount caps (#28 M4)", () => {
    it("refuses a line above the cap with a coded error, and posts lines at the cap", async () => {
      const o = await newOrg(db.pool);
      // Before the cap this amount overflowed the bigint column: an unstructured database error.
      for (const [key, amount] of [["over", AMOUNT_MAX + 1n], ["huge", 2n ** 63n]] as const) {
        expect(codes(await o.engine.submit(req(o, key, [simple(o, amount)])))).toEqual(["AMOUNT_TOO_LARGE", "AMOUNT_TOO_LARGE"]);
      }
      // Two valid postings to one account and period: their totals add up in the cache.
      expect((await o.engine.submit(req(o, "a", [simple(o, AMOUNT_MAX)]))).status).toBe("posted");
      expect((await o.engine.submit(req(o, "b", [simple(o, AMOUNT_MAX)]))).status).toBe("posted");
      const reader = await o.store.reader();
      expect(reader.allJournals()).toHaveLength(2);
      expect(reader.balanceRows().find((r) => r.accountId === o.ids.supplies)!.functionalDebit).toBe(2n * AMOUNT_MAX);
      expect(checkInvariants(reader)).toEqual([]);
    });

    it("refuses the posting that would overflow a balance row, and later postings to that row still work", async () => {
      const o = await newOrg(db.pool);
      expect((await o.engine.submit(req(o, "first", [simple(o, AMOUNT_MAX)]))).status).toBe("posted");
      // Stand in for the 9,222 more full-size lines it takes to fill the row:
      // move the supplies row's debit totals to just under the bigint limit.
      const nearly = BALANCE_MAX - AMOUNT_MAX + 1n;
      const moved = await db.pool.query(
        `update balance_cache set tx_debit = $3, functional_debit = $3, reporting_debit = $3
          where org_id = $1 and account_id = $2`, [o.orgId, o.ids.supplies, String(nearly)]);
      expect((moved as unknown as { rowCount: number }).rowCount).toBe(1);

      const over = await o.engine.submit(req(o, "over", [simple(o, AMOUNT_MAX)]));
      expect(codes(over)).toEqual(["BALANCE_TOO_LARGE"]);
      // Nothing of the refused posting was kept: no journal, no key, no cache change.
      expect((await o.store.reader()).allJournals()).toHaveLength(1);
      expect(await o.store.loadPosting(o.ids.michael!, "over")).toBeUndefined();
      // The row isn't stuck: a posting that fits goes through, and so does one the other way.
      expect((await o.engine.submit(req(o, "fits", [simple(o, AMOUNT_MAX - 1n)]))).status).toBe("posted");
      expect((await o.engine.submit(req(o, "back", [simple(o, -AMOUNT_MAX)]))).status).toBe("posted");
      expect(codes(await o.engine.submit(req(o, "over", [simple(o, AMOUNT_MAX)])))).toEqual(["BALANCE_TOO_LARGE"]);
      const row = (await o.store.reader()).balanceRows().find((r) => r.accountId === o.ids.supplies)!;
      expect(row.functionalDebit).toBe(BALANCE_MAX);
      expect(row.functionalCredit).toBe(AMOUNT_MAX);
    });
  });
}
