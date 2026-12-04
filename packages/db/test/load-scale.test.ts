// Reading a journal back costs about what the database takes to return its
// lines, however many there are (review of #106; LED-2, LED-14). Grouping the
// lines by journal used to copy each journal's list for every line, so one
// large journal took time in the square of its lines.

import { afterAll, describe, expect, it } from "vitest";
import type { SqlClient } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase } from "./support";

const LINES = 50_000;

async function timed<T>(work: () => Promise<T>): Promise<[T, number]> {
  const start = performance.now();
  const result = await work();
  return [result, performance.now() - start];
}

if (!DATABASE_URL) {
  describe("Postgres journal loading at scale", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("one journal with many lines (review of #106)", () => {
    it(`reads a journal of ${LINES.toLocaleString("en-US")} lines in about the time the database takes to return them`, async () => {
      const o = await newOrg(db.pool);
      const r = await o.engine.submit({
        mode: "post", key: "k1", principalId: o.ids.michael!, source: { type: "manual_journal" },
        journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount: 100n }, { accountId: o.ids.cash!, amount: -100n }] }],
      });
      if (r.status !== "posted") throw new Error(r.status);
      const id = r.journalIds[0]!;
      // The rest of the lines go straight into the table, as the owner with triggers off: copies of
      // the first two, debit and credit in turn, so the journal still balances.
      const c = await db.owner.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role = replica");
        await (c as SqlClient).query(
          `insert into journal_line
           select (jsonb_populate_record(l, jsonb_build_object('id', gen_random_uuid(), 'line_no', g))).*
             from journal_line l, generate_series(3, $2::int) g
            where l.journal_id = $1 and l.line_no = 2 - (g % 2)`, [id, LINES]);
        await c.query("commit");
      } finally {
        c.release();
      }

      const [rows, querying] = await timed(async () => (await db.owner.query("select * from journal_line where journal_id = $1 order by line_no", [id])).rows);
      expect(rows).toHaveLength(LINES);
      const [journal, loading] = await timed(() => o.store.loadJournal(id));
      expect(journal!.lines).toHaveLength(LINES);
      expect(journal!.lines.map((l) => l.lineNo).every((n, i) => n === i + 1)).toBe(true);
      expect(loading).toBeLessThan(10 * querying + 3000);
    });
  });
}
