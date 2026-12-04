// Link tables and dimension sets are per organization (#23 M3 and L2;
// ENT-1, DIM-1, DIM-3). Two organizations post through the engine and each
// ends up owning its own rows, with nothing shared between them.

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, type PostingResult } from "@flexy/ledger";
import { appTransaction } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

const EMPTY_SET = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

async function post(o: Org, key: string, withDepartment: boolean): Promise<PostingResult> {
  return o.engine.submit({
    mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" },
    journals: [{
      entityId: o.ids.us!, effectiveDate: "2026-12-03",
      lines: withDepartment
        ? [{ accountId: o.ids.rent!, amount: 700n, dimensions: { [o.ids.dept!]: o.ids.sales! } }, { accountId: o.ids.cash!, amount: -700n }]
        : [{ accountId: o.ids.supplies!, amount: 500n }, { accountId: o.ids.cash!, amount: -500n }],
    }],
  });
}

if (!DATABASE_URL) {
  describe("Link tables", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Link tables and dimension sets per organization", () => {
    it("two organizations posting the empty dimension set each own their row", async () => {
      const a = await newOrg(db.pool);
      const b = await newOrg(db.pool);
      expect((await post(a, "k1", false)).status).toBe("posted");
      expect((await post(b, "k1", false)).status).toBe("posted");
      for (const o of [a, b]) {
        // Under row-level security each organization sees exactly one empty set: its own.
        const rows = await appTransaction(db.pool, o.orgId, async (c) =>
          (await c.query("select org_id from dimension_set where id = $1", [EMPTY_SET])).rows, { readOnly: true });
        expect(rows.map((r) => r.org_id)).toEqual([o.orgId]);
        // And every line and cache row points at a set of its own organization.
        const strays = await appTransaction(db.pool, o.orgId, async (c) =>
          (await c.query(
            `select count(*)::int as n from journal_line l
              where not exists (select 1 from dimension_set s where s.org_id = l.org_id and s.id = l.dimension_set_id)`)).rows,
          { readOnly: true });
        expect(strays[0]!.n).toBe(0);
        expect(checkInvariants(await o.store.reader())).toEqual([]);
      }
    });

    it("a set with members reads back in its own organization only", async () => {
      const a = await newOrg(db.pool);
      const b = await newOrg(db.pool);
      const ra = await post(a, "k1", true);
      expect(ra.status).toBe("posted");
      expect((await post(b, "k1", true)).status).toBe("posted");
      if (ra.status !== "posted") return;
      const line = (await a.store.loadJournal(ra.journalIds[0]!))!.lines[0]!;
      expect(line.dimensions).toEqual({ [a.ids.dept!]: a.ids.sales! });
      // Organization B can't see A's set or its members.
      const seen = await appTransaction(db.pool, b.orgId, async (c) => ({
        sets: (await c.query("select 1 from dimension_set where id = $1", [line.dimensionSetId])).rows.length,
        members: (await c.query("select 1 from dimension_set_member where set_id = $1", [line.dimensionSetId])).rows.length,
      }), { readOnly: true });
      expect(seen).toEqual({ sets: 0, members: 0 });
    });

    it("link rows written by setup commands carry their organization", async () => {
      const a = await newOrg(db.pool);
      const b = await newOrg(db.pool);
      const run = async (o: Org, key: string) => {
        const r = await o.commands.execute({
          key, principalId: o.ids.michael!,
          command: { type: "account.update", accountId: o.ids.software!, changes: { entityIds: [o.ids.us!], dimensionRules: { [o.ids.dept!]: "required" } } },
        });
        expect(r.status).toBe("done");
      };
      await run(a, "restrict");
      await run(b, "restrict");
      // A replaces its own list and rules; B's stay as they were.
      const r = await a.commands.execute({
        key: "open-up", principalId: a.ids.michael!,
        command: { type: "account.update", accountId: a.ids.software!, changes: { entityIds: [a.ids.us!, a.ids.uk!], dimensionRules: {} } },
      });
      expect(r.status).toBe("done");
      const inA = (await a.store.setup()).account(a.ids.software!)!;
      const inB = (await b.store.setup()).account(b.ids.software!)!;
      expect([...(inA.entityIds ?? [])].sort()).toEqual([a.ids.us!, a.ids.uk!].sort());
      expect(inA.dimensionRules).toEqual({});
      expect(inB.entityIds).toEqual([b.ids.us!]);
      expect(inB.dimensionRules).toEqual({ [b.ids.dept!]: "required" });
      // Each organization sees only its own link rows, with no where clause.
      for (const o of [a, b]) {
        const orgs = await appTransaction(db.pool, o.orgId, async (c) => (await c.query(
          `select org_id from book_layer_member union select org_id from account_entity
           union select org_id from account_dimension_rule union select org_id from dimension_set_member`)).rows, { readOnly: true });
        expect(orgs.map((x) => x.org_id)).toEqual([o.orgId]);
      }
    });
  });
}

// The backfill: a database from before 0020, with link rows in two
// organizations and one empty dimension set shared between them, migrates
// cleanly and each row lands in its own organization.
if (DATABASE_URL) {
  describe("Migration 0020 backfills existing rows", () => {
    it("gives every link row its organization and each organization its own dimension sets", async () => {
      const name = `flexy_it_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const admin = new pg.Pool({ connectionString: DATABASE_URL });
      await admin.query(`create database ${name}`);
      const pool = new pg.Pool({ connectionString: DATABASE_URL!.replace(/\/[^/]*$/, `/${name}`), max: 2 });
      const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
      const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
      const apply = async (which: (f: string) => boolean) => {
        // The migrations create a server-wide role: take turns with the other test files.
        const lock = await admin.connect();
        try {
          await lock.query("select pg_advisory_lock(hashtextextended('flexy:test-migrations', 0))");
          for (const f of files.filter(which)) await pool.query(readFileSync(join(dir, f), "utf8"));
        } finally {
          await lock.query("select pg_advisory_unlock(hashtextextended('flexy:test-migrations', 0))");
          lock.release();
        }
      };
      try {
        await apply((f) => f < "0020");
        const orgs = [randomUUID(), randomUUID()] as const;
        const rows: Record<string, string>[] = [];
        for (const o of orgs) {
          const r = { org: o, cal: randomUUID(), ent: randomUUID(), lay: randomUUID(), book: randomUUID(), acc: randomUUID(),
                      dim: randomUUID(), val: randomUUID(), par: randomUUID(), per: randomUUID(), set: randomUUID().replaceAll("-", "").repeat(2) };
          rows.push(r);
          await pool.query("insert into organization (id, name, reporting_currency) values ($1, 'Old Org', 'USD')", [o]);
          await pool.query("insert into fiscal_calendar (id, org_id, name, kind) values ($1, $2, 'Calendar', 'monthly')", [r.cal, o]);
          await pool.query(
            `insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
             values ($1, $2, $3, 2026, 12, 'normal', '2026-12-01', '2026-12-31')`, [r.per, o, r.cal]);
          await pool.query("insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values ($1, $2, 'US', 'US Co', 'USD', $3)", [r.ent, o, r.cal]);
          await pool.query("insert into book_layer (id, org_id, code, kind) values ($1, $2, 'BASE', 'base')", [r.lay, o]);
          await pool.query("insert into book (id, org_id, code, name) values ($1, $2, 'GAAP', 'GAAP')", [r.book, o]);
          await pool.query("insert into account (id, org_id, code, name, account_type) values ($1, $2, '6100', 'Rent', 'expense')", [r.acc, o]);
          await pool.query("insert into dimension (id, org_id, code, name) values ($1, $2, 'DEPT', 'Department')", [r.dim, o]);
          await pool.query("insert into dimension_value (id, org_id, dimension_id, code, name) values ($1, $2, $3, 'SALES', 'Sales'), ($4, $2, $3, 'ALL', 'All')", [r.val, o, r.dim, r.par]);
          // The link rows as they were written before 0020: no org_id.
          await pool.query("insert into book_layer_member (book_id, layer_id) values ($1, $2)", [r.book, r.lay]);
          await pool.query("insert into account_entity (account_id, entity_id) values ($1, $2)", [r.acc, r.ent]);
          await pool.query("insert into dimension_value_parent (value_id, parent_value_id, valid_from) values ($1, $2, '2026-01-01')", [r.val, r.par]);
          await pool.query("insert into account_dimension_rule (account_id, dimension_id, rule) values ($1, $2, 'required')", [r.acc, r.dim]);
          await pool.query("insert into account_dimension_rule (account_id, dimension_id, entity_id, rule) values ($1, $2, $3, 'optional')", [r.acc, r.dim, r.ent]);
          // The first organization owns the one shared row for the empty set; the second only points at it.
          await pool.query("insert into dimension_set (id, org_id) values ($1, $2) on conflict (id) do nothing", [EMPTY_SET, o]);
          await pool.query("insert into dimension_set (id, org_id) values ($1, $2)", [r.set, o]);
          await pool.query("insert into dimension_set_member (set_id, dimension_id, value_id) values ($1, $2, $3)", [r.set, r.dim, r.val]);
          for (const set of [EMPTY_SET, r.set]) {
            await pool.query(
              `insert into balance_cache (org_id, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, period_id)
               values ($1, $2, $3, $4, $5, 'USD', $6)`, [o, r.ent, r.lay, r.acc, set, r.per]);
          }
        }
        expect((await pool.query("select org_id from dimension_set where id = $1", [EMPTY_SET])).rows).toEqual([{ org_id: orgs[0] }]);

        await apply((f) => f >= "0020");

        for (const r of rows) {
          for (const [table, key, id] of [
            ["book_layer_member", "book_id", r.book], ["account_entity", "account_id", r.acc],
            ["dimension_value_parent", "value_id", r.val], ["account_dimension_rule", "account_id", r.acc],
            ["dimension_set_member", "set_id", r.set],
          ] as const) {
            const found = (await pool.query(`select distinct org_id from ${table} where ${key} = $1`, [id])).rows;
            expect(found, table).toEqual([{ org_id: r.org }]);
          }
          const sets = (await pool.query("select id from dimension_set where org_id = $1 order by id", [r.org])).rows.map((x) => String(x.id));
          expect(sets).toEqual([EMPTY_SET, r.set].sort());
        }
        expect((await pool.query("select count(*)::int as n from account_dimension_rule")).rows[0]!.n).toBe(4);
      } finally {
        await pool.end();
        // Wait for the pool's connections to finish closing: a forced drop
        // would kill them mid-close and surface as an unhandled error.
        for (let attempt = 0; attempt < 50; attempt++) {
          const { rows: open } = await admin.query("select count(*)::int as n from pg_stat_activity where datname = $1", [name]);
          if (open[0]!.n === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await admin.query(`drop database if exists ${name}`);
        await admin.end();
      }
    });
  });
}
