// Link tables and dimension sets are per organization (#23 M3 and L2;
// ENT-1, DIM-1, DIM-3). Two organizations post through the engine and each
// ends up owning its own rows, with nothing shared between them.

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, dimensionSetId, type PostingResult } from "@flexy/ledger";
import { appTransaction } from "../src";
import { savePartyRoles } from "../src/pg-store";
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

// applySetup's deletes name the organization. Row-level security would hide
// a mistake here, so this runs the store's SQL as the owner, where no policy
// applies and only the SQL's own org_id keeps one organization out of another.
if (DATABASE_URL) {
  describe("The store's party-role SQL names the organization", () => {
    it("run as the owner for another organization's party, it deletes none of that party's roles", async () => {
      const db = await scratchDatabase();
      try {
        const owner = db.owner;
        const a = await newOrg(db.pool);
        const b = await newOrg(db.pool);
        const acme = randomUUID();
        const created = await a.commands.execute({
          key: "acme", principalId: a.ids.michael!,
          command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: a.ids.receivables!, termsDays: 30 }] } },
        });
        expect(created.status).toBe("done");
        const roles = async () => (await owner.query("select org_id, role from party_role where party_id = $1", [acme])).rows;
        expect(await roles()).toEqual([{ org_id: a.orgId, role: "customer" }]);
        expect((await owner.query("select current_user as u")).rows[0]!.u).not.toBe("flexy_app");
        expect((await owner.query("select tableowner = current_user as owns from pg_tables where tablename = 'party_role'")).rows[0]!.owns).toBe(true);

        // Organization B replacing the roles of a party that carries A's ID, with an empty list, removes nothing of A's.
        await savePartyRoles(owner, b.orgId, { id: acme, roles: [] });
        expect(await roles()).toEqual([{ org_id: a.orgId, role: "customer" }]);
        expect((await a.store.setup()).party(acme)?.roles.map((r) => r.role)).toEqual(["customer"]);

        // The same call for A's own organization does replace them.
        await savePartyRoles(owner, a.orgId, { id: acme, roles: [] });
        expect(await roles()).toEqual([]);
      } finally {
        await db.drop();
      }
    });
  });
}

// The backfill: a database from before 0020, with link rows in two
// organizations and dimension sets shared between them, migrates cleanly and
// each row lands in its own organization.

interface OldOrg { org: string; cal: string; ent: string; lay: string; book: string; acc: string; dim: string; val: string; par: string; per: string; who: string; set: string }

/**
 * The 0020 tests build a scratch database from the migrations, waiting their turn for the
 * migration lock other test files hold, then apply 0020 and every later migration. That
 * grows with each migration and with the runner's load: it passed CI near vitest's
 * default 5 s, then timed out once main had 13 more migrations. The timeout covers
 * building the database; it isn't what the tests check (as in migrations-0042-0043).
 */
const BUILD_TIMEOUT = 120_000;

/** A scratch database migrated to just before 0020, and a way to apply the rest. */
async function oldDatabase() {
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
  await apply((f) => f < "0020");
  return {
    pool,
    /** Applies 0020 alone, as migrate.sh would next. */
    migrate0020: () => apply((f) => f.startsWith("0020")),
    migrateRest: () => apply((f) => f >= "0021"),
    drop: async () => {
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
    },
  };
}

/**
 * Three organizations as they looked before 0020: link rows without org_id,
 * and one row for the empty set, owned by the first. Before 0020 a set had
 * one row for every organization, and the empty set is the one set two
 * organizations can share: any other holds dimensions, which belong to one.
 * The second organization reaches the empty set only through its journal
 * lines, the third only through its balance row. Every set has its real ID,
 * the hash of its members, as 0070 requires of stored sets.
 */
async function seedOldOrgs(pool: pg.Pool): Promise<OldOrg[]> {
  const rows: OldOrg[] = [];
  for (const [n, o] of [randomUUID(), randomUUID(), randomUUID()].entries()) {
    const r: OldOrg = {
      org: o, cal: randomUUID(), ent: randomUUID(), lay: randomUUID(), book: randomUUID(), acc: randomUUID(), dim: randomUUID(),
      val: randomUUID(), par: randomUUID(), per: randomUUID(), who: randomUUID(), set: "",
    };
    r.set = dimensionSetId({ [r.dim]: r.val });
    // The third organization's lines use its own set and its balance row the empty set; the others, the other way round.
    const [lineSet, balanceSet] = n === 2 ? [r.set, EMPTY_SET] : [EMPTY_SET, r.set];
    rows.push(r);
    await pool.query("insert into organization (id, name, reporting_currency) values ($1, 'Old Org', 'USD')", [o]);
    await pool.query("insert into principal (id, org_id, kind, name) values ($1, $2, 'person', 'Poster')", [r.who, o]);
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
    // The first organization owns the one row for the empty set; the others only point at it.
    await pool.query("insert into dimension_set (id, org_id) values ($1, $2) on conflict (id) do nothing", [EMPTY_SET, o]);
    await pool.query("insert into dimension_set (id, org_id) values ($1, $2)", [r.set, o]);
    await pool.query("insert into dimension_set_member (set_id, dimension_id, value_id) values ($1, $2, $3)", [r.set, r.dim, r.val]);
    // One of the two sets is used only by a balance row ...
    await pool.query(
      `insert into balance_cache (org_id, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, period_id)
       values ($1, $2, $3, $4, $5, 'USD', $6)`, [o, r.ent, r.lay, r.acc, balanceSet, r.per]);
    // ... and the other only by a posted journal's lines.
    const c = await pool.connect();
    try {
      const posting = randomUUID();
      const journal = randomUUID();
      await c.query("begin");
      await c.query(
        `insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
         values ($1, $2, 'natural', 'old-1', repeat('a', 64), $3, '{}')`, [posting, o, r.who]);
      await c.query(
        `insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                              journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
         values ($1, $2, $3, $4, $5, 1, '2026-12-03', $6, now(), 'standard', 'gl', 'manual_journal', $7, 'USD', 'USD', repeat('0', 64), $8)`,
        [journal, o, posting, r.ent, r.lay, r.per, r.who, randomUUID().replaceAll("-", "").repeat(2)]);
      for (const [lineNo, amount] of [[1, 100], [2, -100]]) {
        await c.query(
          `insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                                     dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                                     reporting_scale, reporting_amount, tax_code)
           values ($1, $2, $3, $4, $5, $6, $7, '2026-12-03', $8, $9, 'USD', 2, $10, 2, $10, 2, $10, 'OUT_OF_SCOPE')`,
          [randomUUID(), journal, lineNo, o, r.ent, r.lay, r.per, r.acc, lineSet, amount]);
      }
      await c.query("commit");
    } finally {
      c.release();
    }
  }
  return rows;
}

if (DATABASE_URL) {
  describe("Migration 0020 backfills existing rows", () => {
    it("gives every link row its organization and each organization its own dimension sets", async () => {
      const db = await oldDatabase();
      try {
        const rows = await seedOldOrgs(db.pool);
        // Before: one row for the empty set, owned by the first organization.
        expect((await db.pool.query("select id, org_id from dimension_set where id = $1", [EMPTY_SET])).rows)
          .toEqual([{ id: EMPTY_SET, org_id: rows[0]!.org }]);

        await db.migrate0020();
        await db.migrateRest();

        for (const r of rows) {
          for (const [table, key, id] of [
            ["book_layer_member", "book_id", r.book], ["account_entity", "account_id", r.acc],
            ["dimension_value_parent", "value_id", r.val], ["account_dimension_rule", "account_id", r.acc],
            ["dimension_set_member", "set_id", r.set],
          ] as const) {
            const found = (await db.pool.query(`select distinct org_id from ${table} where ${key} = $1`, [id])).rows;
            expect(found, table).toEqual([{ org_id: r.org }]);
          }
          // Its own set, and its own row for the empty set, whether its journal lines or only its balance row use it.
          const sets = (await db.pool.query("select id from dimension_set where org_id = $1 order by id", [r.org])).rows.map((x) => String(x.id));
          expect(sets).toEqual([EMPTY_SET, r.set].sort());
          // Every line and balance row points at a set of its own organization.
          const strays = (await db.pool.query(
            `select (select count(*) from journal_line l where l.org_id = $1
                       and not exists (select 1 from dimension_set s where s.org_id = l.org_id and s.id = l.dimension_set_id))::int as lines,
                    (select count(*) from balance_cache b where b.org_id = $1
                       and not exists (select 1 from dimension_set s where s.org_id = b.org_id and s.id = b.dimension_set_id))::int as balances,
                    (select count(*) from journal_line l where l.org_id = $1)::int as line_count`, [r.org])).rows[0]!;
          expect(strays).toEqual({ lines: 0, balances: 0, line_count: 2 });
        }
        expect((await db.pool.query("select count(*)::int as n from account_dimension_rule")).rows[0]!.n).toBe(6);
        // The append-only trigger the backfill switched off is back on.
        await expect(db.pool.query("update dimension_set_member set value_id = value_id")).rejects.toThrow(/APPEND_ONLY/);
        await expect(db.pool.query("delete from dimension_set_member")).rejects.toThrow(/APPEND_ONLY/);
      } finally {
        await db.drop();
      }
    }, BUILD_TIMEOUT);

    it("stops, changing nothing, when a set member joins two organizations", async () => {
      const db = await oldDatabase();
      try {
        const [one, two] = await seedOldOrgs(db.pool);
        // By hand, as the owner: organization one's set gains a member from organization two's dimension.
        await db.pool.query("insert into dimension_set_member (set_id, dimension_id, value_id) values ($1, $2, $3)", [one!.set, two!.dim, two!.val]);

        await expect(db.migrate0020()).rejects.toThrow(/dimension_set_member.*two organizations/);

        // Still the old schema and the old rows: no org_id column, one owner per set.
        const columns = (await db.pool.query(
          "select count(*)::int as n from information_schema.columns where table_name = 'dimension_set_member' and column_name = 'org_id'")).rows[0]!.n;
        expect(columns).toBe(0);
        expect((await db.pool.query("select org_id from dimension_set where id = $1", [one!.set])).rows).toEqual([{ org_id: one!.org }]);
        expect((await db.pool.query("select count(*)::int as n from dimension_set where id = $1", [EMPTY_SET])).rows[0]!.n).toBe(1);
      } finally {
        await db.drop();
      }
    }, BUILD_TIMEOUT);
  });
}
