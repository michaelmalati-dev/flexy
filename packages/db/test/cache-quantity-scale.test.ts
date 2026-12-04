// The Postgres balance cache keeps a unit's quantities apart by scale, and the
// checker compares every total a row holds (#28 L5; LED-14, invariant 11).
// Migration 0040 adds the scale to the cache's key and rebuilds the rows
// already written from the lines.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, type DraftJournal, type PostingRequest, type PostingResult } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  return r;
}
const req = (o: Org, key: string, journals: DraftJournal[]): PostingRequest =>
  ({ mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" }, journals });
const barrels = (o: Org, value: bigint, scale: number): DraftJournal =>
  ({ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.barrels!, amount: 0n, quantity: { value, scale, unit: "bbl" } }] });
const simple = (o: Org, amount: bigint): DraftJournal =>
  ({ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount }, { accountId: o.ids.cash!, amount: -amount }] });

/** An organization with a statistical account for barrels, made by an audited command. */
async function withBarrels(o: Org): Promise<Org> {
  o.ids.barrels = randomUUID();
  const r = await o.commands.execute({ key: "barrels", principalId: o.ids.michael!, command: {
    type: "account.create", account: { id: o.ids.barrels, code: "9000", name: "Barrels", type: "asset", statistical: true, activeFrom: "2020-01-01", dimensionRules: {} },
  } });
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  return o;
}

if (!DATABASE_URL) {
  describe("Postgres cache quantities", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());
  const sql = async (text: string, values: unknown[] = []) => (await db.owner.query(text, values)).rows;
  const barrelRows = async (o: Org) => (await o.store.reader()).balanceRows()
    .filter((r) => r.accountId === o.ids.barrels)
    .map((r) => ({ unit: r.unit, quantityScale: r.quantityScale, quantity: r.quantity, lineCount: r.lineCount }))
    .sort((a, b) => a.quantityScale - b.quantityScale);

  describe("quantities in the Postgres balance cache (#28 L5, LED-14)", () => {
    it("keeps a unit's quantities apart by scale, as the memory store does", async () => {
      const o = await withBarrels(await newOrg(db.pool));
      posted(await o.engine.submit(req(o, "whole", [barrels(o, 1250n, 0)])));
      const tenths = posted(await o.engine.submit(req(o, "tenths", [barrels(o, 15n, 1)])));
      expect(await barrelRows(o)).toEqual([
        { unit: "bbl", quantityScale: 0, quantity: 1250n, lineCount: 1 },
        { unit: "bbl", quantityScale: 1, quantity: 15n, lineCount: 1 },
      ]);
      posted(await o.engine.reverse({ journalId: tenths.journalIds[0]!, key: "undo-tenths", principalId: o.ids.michael! }));
      expect(await barrelRows(o)).toEqual([
        { unit: "bbl", quantityScale: 0, quantity: 1250n, lineCount: 1 },
        { unit: "bbl", quantityScale: 1, quantity: 0n, lineCount: 2 },
      ]);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("the checker finds a row whose debits and credits were both inflated", async () => {
      const o = await newOrg(db.pool);
      posted(await o.engine.submit(req(o, "k1", [simple(o, 500n)])));
      expect(checkInvariants(await o.store.reader())).toEqual([]);
      await sql("update balance_cache set functional_debit = functional_debit + 700, functional_credit = functional_credit + 700 where org_id = $1 and account_id = $2",
        [o.orgId, o.ids.cash]);
      const failures = checkInvariants(await o.store.reader());
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(new RegExp(`^cache row [^ ]*\\|${o.ids.cash}\\|.* disagrees with the lines$`));
    });
  });

  // Last: it takes this file's database back to the schema before 0040 and runs 0040 again.
  describe("migration 0040 on a cache written before it", () => {
    it("adds the scale to the key and rebuilds every row from the lines", async () => {
      const o = await withBarrels(await newOrg(db.pool));
      posted(await o.engine.submit(req(o, "whole", [barrels(o, 1250n, 0)])));
      posted(await o.engine.submit(req(o, "tenths", [barrels(o, 15n, 1)])));
      posted(await o.engine.submit(req(o, "money", [simple(o, 500n)])));
      const all = async () => sql(`select org_id, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, unit, quantity_scale, period_id,
                                          tx_debit, tx_credit, functional_debit, functional_credit, reporting_debit, reporting_credit, quantity, line_count
                                     from balance_cache where org_id = $1 order by 1, 2, 3, 4, 5, 6, 7, 8, 9`, [o.orgId]);
      const before = await all();

      // The schema and the cache as they were before 0040, for every organization in this database: one row
      // per unit, adding a unit's quantities whatever their scale.
      const old = "org_id, ledger_version, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, unit, period_id";
      const c = await db.owner.connect();
      try {
        await c.query("begin");
        await c.query(`create temp table old_cache on commit drop as
                         select ${old}, sum(tx_debit) as tx_debit, sum(tx_credit) as tx_credit, sum(functional_debit) as functional_debit,
                                sum(functional_credit) as functional_credit, sum(reporting_debit) as reporting_debit,
                                sum(reporting_credit) as reporting_credit, sum(quantity) as quantity, sum(line_count) as line_count
                           from balance_cache group by ${old}`);
        await c.query("delete from balance_cache");
        await c.query("alter table balance_cache drop constraint balance_cache_pkey");
        await c.query("alter table balance_cache drop column quantity_scale");
        await c.query(`alter table balance_cache add primary key (${old})`);
        await c.query(`insert into balance_cache (${old}, tx_debit, tx_credit, functional_debit, functional_credit, reporting_debit,
                                                  reporting_credit, quantity, line_count)
                       select * from old_cache`);
        await c.query("commit");
      } finally {
        c.release();
      }
      expect(await sql("select quantity::text, line_count::int from balance_cache where account_id = $1", [o.ids.barrels])).toEqual([{ quantity: "1265", line_count: 2 }]);

      await sql(readFileSync(join(migrations, "0040_balance_cache_quantity_scale.sql"), "utf8"));

      // Every row is what the store writes.
      expect(await all()).toEqual(before);
      expect(await barrelRows(o)).toEqual([
        { unit: "bbl", quantityScale: 0, quantity: 1250n, lineCount: 1 },
        { unit: "bbl", quantityScale: 1, quantity: 15n, lineCount: 1 },
      ]);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
      // Postings go on as before.
      posted(await o.engine.submit(req(o, "after", [barrels(o, 5n, 1)])));
      expect((await barrelRows(o))[1]).toEqual({ unit: "bbl", quantityScale: 1, quantity: 20n, lineCount: 2 });
    });
  });
}
