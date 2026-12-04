// A rate posts and hashes the same in Postgres as in memory: rates beyond
// numeric(30, 12) are refused before they reach a column (LED-2, LED-9, #27).

import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, verifyChains, type CommandResult, type DraftJournal, type PostingResult } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult | CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

const eurAt = (o: Org, rate: string): DraftJournal => ({
  entityId: o.ids.uk!, effectiveDate: "2026-12-03",
  lines: [
    { accountId: o.ids.software!, amount: 120000n, currency: "EUR", rate },
    { accountId: o.ids.eurBank!, amount: -120000n, currency: "EUR", rate },
  ],
});

if (!DATABASE_URL) {
  describe("Postgres rate limits", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres rate limits (#27)", () => {
    it("posts a 12-decimal stated rate that verifies after it is read back, and refuses 13 decimals", async () => {
      const o = await newOrg(db.pool);
      const post = (key: string, rate: string) => o.engine.submit({
        mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" }, journals: [eurAt(o, rate)],
      });
      expect(codes(await post("k13", "0.8350000000001"))).toEqual(["RATE_INVALID", "RATE_INVALID"]);
      const r = await post("k12", "0.835000000001");
      expect(r.status).toBe("posted");
      const reader = await o.store.reader();
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
      expect(checkInvariants(reader)).toEqual([]);
    });

    it("refuses rate.add beyond the limits, so both stores hold the same rate", async () => {
      const o = await newOrg(db.pool);
      const rate = { from: "EUR", to: "GBP", date: "2026-12-02", type: "daily" as const, rate: "0.8350000000001", source: "test" };
      const add = (key: string, r: string) => o.commands.execute({ key, principalId: o.ids.michael!, command: { type: "rate.add", rate: { ...rate, rate: r } } });
      expect(codes(await add("r1", "0.8350000000001"))).toEqual(["RATE_INVALID"]);
      expect(codes(await add("r2", "1000000000000000000"))).toEqual(["RATE_INVALID"]);
      expect((await add("r3", "0.835000000001")).status).toBe("done");
    });
  });
}
