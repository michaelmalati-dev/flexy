// Dates read back from Postgres as YYYY-MM-DD whatever the server's default
// DateStyle (review of #108; LED-2, LED-11). The stores read every date as
// text, and Postgres writes a date as text in the session's DateStyle: under
// 'SQL, DMY', 2026-12-03 comes back as 03/12/2026, which would change every
// journal's hash and every period lookup. Each app transaction pins it, like
// app.org_id, for that transaction only, so it holds through a transaction
// pooler (Supabase's), where sessions are shared.

import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase } from "./support";

if (!DATABASE_URL) {
  describe("Postgres DateStyle", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());
  // Before any store connects: every new session in this scratch database starts in SQL, DMY.
  const name = String((await db.owner.query("select current_database() as name")).rows[0]!.name);
  await db.owner.query(`alter database ${name} set datestyle = 'SQL, DMY'`);

  describe("dates under another DateStyle (review of #108)", () => {
    it("a new session here writes dates as DD/MM/YYYY, so the test below means something", async () => {
      const c = await db.pool.connect();
      try {
        expect((await c.query("select '2026-12-03'::date::text as d")).rows[0]!.d).toBe("03/12/2026");
      } finally {
        c.release();
      }
    });

    it("the stores read every date back as YYYY-MM-DD, so postings find their period and verify", async () => {
      const o = await newOrg(db.pool);
      const setup = await o.store.setup();
      expect(setup.period(o.ids.dec!)).toMatchObject({ start: "2026-12-01", end: "2026-12-31" });
      const r = await o.engine.submit({
        mode: "post", key: "k1", principalId: o.ids.michael!, source: { type: "manual_journal" },
        journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [
          { accountId: o.ids.eurBank!, amount: 10000n, currency: "EUR" }, { accountId: o.ids.cash!, amount: -10599n },
        ] }],
      });
      if (r.status !== "posted") throw new Error(JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v)));
      const reader = await o.store.reader();
      const [j] = reader.allJournals();
      expect(j!.effectiveDate).toBe("2026-12-03");
      expect(j!.lines[0]!.functionalRate).toMatchObject({ date: "2026-12-01", rate: "1.0599" });
      expect(checkInvariants(reader)).toEqual([]);
    });
  });
}
