// Reading a journal back costs about what the database takes to return its
// lines, however many there are (review of #106; LED-2, LED-14). Grouping the
// lines by journal used to copy each journal's list for every line, so one
// large journal took time in the square of its lines.
//
// Timing on a shared CI runner is noisy, so the test times reading the
// journal through the store against the database returning the same lines,
// three times each, alternating, and compares the fastest of each. Steady
// load slows both alike, and one slow run of either, such as another test
// file starting on the runner, can't decide the result. The fixed code takes
// about as long as the fetch; quadratic code took over 20 times as long at
// this size. The bound, 5 times the fetch plus a second, leaves room both
// ways. The timeout gives the setup (a new organization and 50,000 inserted
// lines) time on a slow runner and, if the code ever turns quadratic again,
// time to read three times and fail on the assertion. It isn't what the test
// checks.

import { afterAll, describe, expect, it } from "vitest";
import type { SqlClient } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase } from "./support";

const LINES = 50_000;

async function timed(work: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await work();
  return performance.now() - start;
}

/** The fastest of three alternating runs of each. */
async function fastestOfThree(baseline: () => Promise<unknown>, work: () => Promise<unknown>): Promise<{ baseline: number; work: number }> {
  let fastest = { baseline: Infinity, work: Infinity };
  for (let i = 0; i < 3; i++) fastest = { baseline: Math.min(fastest.baseline, await timed(baseline)), work: Math.min(fastest.work, await timed(work)) };
  return fastest;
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
      const columns = (await db.owner.query(
        "select column_name from information_schema.columns where table_name = 'journal_line' and table_schema = 'public' order by ordinal_position",
      )).rows.map((r) => String(r.column_name));
      const copied = columns.map((col) => (col === "id" ? "gen_random_uuid()" : col === "line_no" ? "g" : `l.${col}`));
      const c = await db.owner.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role = replica");
        await (c as SqlClient).query(
          `insert into journal_line (${columns.join(", ")})
           select ${copied.join(", ")}
             from journal_line l, generate_series(3, $2::int) g
            where l.journal_id = $1 and l.line_no = 2 - (g % 2)`, [id, LINES]);
        await c.query("commit");
      } finally {
        c.release();
      }

      let fetched = 0;
      let journal: Awaited<ReturnType<typeof o.store.loadJournal>>;
      const fastest = await fastestOfThree(
        async () => { fetched = (await db.owner.query("select * from journal_line where journal_id = $1 order by line_no", [id])).rows.length; },
        async () => { journal = await o.store.loadJournal(id); });
      expect(fetched).toBe(LINES);
      expect(journal!.lines).toHaveLength(LINES);
      expect(journal!.lines.map((l) => l.lineNo).every((n, i) => n === i + 1)).toBe(true);
      expect(fastest.work).toBeLessThan(5 * fastest.baseline + 1000);
    }, 300_000);
  });
}
