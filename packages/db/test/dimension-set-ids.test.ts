// A dimension set's ID is the hash of its members, on Postgres (#116; LED-2,
// DIM-1). The database refuses a member for a set committed earlier (0070),
// and the checker recomputes each set's ID from its stored members, so a
// member slipped in with the owner's rights is reported.

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, dimensionSetId, verifyChains, type PostingResult } from "@flexy/ledger";
import { appTransaction, type SqlClient, type SqlPool } from "../src";
import { DATABASE_URL, DIRECT_SQL_ON_APP_POOL, TEST_LOGIN, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "./support";

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${JSON.stringify(r)}`);
  return r;
}

/** A second dimension, so a set can hold two members. */
async function withFund(o: Org): Promise<{ fund: string; grant: string }> {
  const fund = randomUUID(), grant = randomUUID();
  for (const [key, command] of [
    ["fund", { type: "dimension.create", dimension: { id: fund, code: "FUND", name: "Fund", balancing: false } }],
    ["grant", { type: "dimensionValue.create", value: { id: grant, dimensionId: fund, code: "GRANT", name: "Grant", activeFrom: "1900-01-01", acceptsPostings: true } }],
  ] as const) {
    const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
  }
  return { fund, grant };
}

const rent = (o: Org, key: string, dimensions: Record<string, string>, entityId = o.ids.us!) => o.engine.submit({
  mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" },
  journals: [{ entityId, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.rent!, amount: 700n, dimensions }, { accountId: o.ids.cash!, amount: -700n }] }],
});

/** SQL as the owner with triggers off: what someone with the owner's rights can do. */
async function tamper(owner: SqlPool, work: (c: SqlClient) => Promise<unknown>): Promise<void> {
  const c = await owner.connect();
  try {
    await c.query("begin");
    await c.query("set local session_replication_role = replica");
    await work(c);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}

const addMember = "insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ($1, $2, $3, $4)";
const mismatch = (setId: string) =>
  `DIMENSION_SET_MISMATCH: dimension set ${setId} is not the hash of its members; a set and all its members are written in one transaction, and none is added later`;

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const mine = files.find((f) => f.endsWith("_dimension_set_id_checked.sql"))!;
/** Building a database from every migration takes longer than vitest's default 5 s on a busy runner. It isn't what the tests check. */
const BUILD_TIMEOUT = 120_000;

/** As migrate.sh applies a file: its begin and commit lines left out, the rest in one transaction. */
async function applyFile(c: { query(text: string): Promise<unknown> }, file: string): Promise<void> {
  const text = readFileSync(join(dir, file), "utf8").split("\n").filter((l) => !/^(begin|commit);\s*$/i.test(l)).join("\n");
  await c.query("begin");
  try {
    await c.query(text);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  }
}

/** A scratch database with the migrations before this one, a pool for the stores (as support.ts), and the owner's. */
async function databaseBefore() {
  const name = `flexy_it_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  await admin.query(`create database ${name}`);
  const url = DATABASE_URL!.replace(/\/[^/]*$/, `/${name}`);
  const owner = new pg.Pool({ connectionString: url, max: 3 });
  // The migrations create a server-wide role: take turns with the other test files.
  const lock = await admin.connect();
  const c = await owner.connect();
  try {
    await lock.query("select pg_advisory_lock(hashtextextended('flexy:test-migrations', 0))");
    for (const f of files.filter((f) => f < mine)) await applyFile(c, f);
    const { rows } = await lock.query("select 1 from pg_roles where rolname = $1", [TEST_LOGIN]);
    if (rows.length === 0) await lock.query(`create role ${TEST_LOGIN} login password '${TEST_LOGIN}' noinherit`);
    await lock.query(`grant flexy_app to ${TEST_LOGIN} with inherit true`);
  } finally {
    c.release();
    await lock.query("select pg_advisory_unlock(hashtextextended('flexy:test-migrations', 0))");
    lock.release();
  }
  const appUrl = new URL(url);
  appUrl.username = TEST_LOGIN;
  appUrl.password = TEST_LOGIN;
  const app = new pg.Pool({ connectionString: appUrl.toString(), max: 10 });
  const pool: SqlPool = { query: () => { throw new Error(DIRECT_SQL_ON_APP_POOL); }, connect: () => app.connect() };
  return {
    pool,
    owner,
    /** This migration, then every later one. */
    applyRest: async () => {
      const conn = await owner.connect();
      try {
        for (const f of files.filter((f) => f >= mine)) await applyFile(conn, f);
      } finally {
        conn.release();
      }
    },
    drop: async () => {
      await app.end();
      await owner.end();
      for (let attempt = 0; attempt < 50; attempt++) {
        const { rows } = await admin.query("select count(*)::int as n from pg_stat_activity where datname = $1", [name]);
        if (rows[0]!.n === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await admin.query(`drop database if exists ${name}`);
      await admin.end();
    },
  };
}

async function setRows(owner: pg.Pool): Promise<unknown> {
  const out: Record<string, unknown> = {};
  for (const t of ["dimension_set", "dimension_set_member", "journal", "journal_line", "balance_cache"]) {
    out[t] = (await owner.query(`select to_jsonb(t) as r from ${t} t order by to_jsonb(t)::text`)).rows.map((r) => r.r);
  }
  return out;
}

if (!DATABASE_URL) {
  describe("Dimension set IDs on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db: ScratchDatabase = await scratchDatabase();
  afterAll(() => db.drop());

  describe("a dimension set's ID against its members on Postgres (#116)", () => {
    it("the engine's set IDs pass the database's check, for sets of none, one and two members", async () => {
      const o = await newOrg(db.pool);
      const { fund, grant } = await withFund(o);
      const one = { [o.ids.dept!]: o.ids.sales! };
      const two = { [o.ids.dept!]: o.ids.ops!, [fund]: grant };
      posted(await rent(o, "one", one));
      posted(await rent(o, "two", two));
      // An existing set is used again, with no new rows.
      posted(await rent(o, "one-again", one));
      const reader = await o.store.reader();
      expect(Object.fromEntries(reader.allDimensionSets!())).toEqual({ [dimensionSetId({})]: {}, [dimensionSetId(one)]: one, [dimensionSetId(two)]: two });
      expect(checkInvariants(reader)).toEqual([]);
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
    });

    it("two postings that create the same new set at once both post", async () => {
      const o = await newOrg(db.pool);
      const { fund, grant } = await withFund(o);
      const set = { [o.ids.dept!]: o.ids.sales!, [fund]: grant };
      const results = await Promise.all([rent(o, "us", set, o.ids.us!), rent(o, "uk", set, o.ids.uk!)]);
      expect(results.map((r) => r.status)).toEqual(["posted", "posted"]);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("the store's login can't add a member to a set posted lines use: the commit is refused", async () => {
      const o = await newOrg(db.pool);
      const { fund, grant } = await withFund(o);
      const one = { [o.ids.dept!]: o.ids.sales! };
      posted(await rent(o, "one", one));
      for (const setId of [dimensionSetId(one), dimensionSetId({})]) {
        await expect(appTransaction(db.pool, o.orgId, (c) => c.query(addMember, [o.orgId, setId, fund, grant])))
          .rejects.toThrow(mismatch(setId));
      }
      // Nor by naming another organization before the commit, so that row-level security hides the members from the check.
      const other = await newOrg(db.pool);
      await expect(appTransaction(db.pool, o.orgId, async (c) => {
        await c.query(addMember, [o.orgId, dimensionSetId({}), fund, grant]);
        await c.query("select set_config('app.org_id', $1, true)", [other.orgId]);
      })).rejects.toThrow(mismatch(dimensionSetId({})));
      // A set row with a made-up ID, or without its members, is refused too.
      await expect(appTransaction(db.pool, o.orgId, (c) => c.query("insert into dimension_set (id, org_id) values ($1, $2)", ["7".repeat(64), o.orgId])))
        .rejects.toThrow(mismatch("7".repeat(64)));
      const reader = await o.store.reader();
      expect(reader.allJournals()[0]!.lines[0]!.dimensions).toEqual(one);
      expect(checkInvariants(reader)).toEqual([]);
    });

    it("a member added with the owner's rights, triggers off, is reported by the verifier and by checkInvariants", async () => {
      const o = await newOrg(db.pool);
      const { fund, grant } = await withFund(o);
      const one = { [o.ids.dept!]: o.ids.sales! };
      posted(await rent(o, "one", one));
      await tamper(db.owner, (c) => c.query(addMember, [o.orgId, dimensionSetId(one), fund, grant]));
      const reader = await o.store.reader();
      // The line now reads back with the extra value, and its hash still matches: only the set ID shows it.
      expect(reader.allJournals()[0]!.lines[0]!.dimensions).toEqual({ ...one, [fund]: grant });
      expect(verifyChains(reader.allJournals(), reader.chainHeads())).toEqual({
        ok: false, journalsChecked: 1,
        problems: [{ entityId: o.ids.us!, sequenceNo: 1, problem: "line 1 carries dimensions that do not give its dimension set ID" }],
      });
      expect(checkInvariants(reader)).toEqual([
        `chain ${o.ids.us!} #1: line 1 carries dimensions that do not give its dimension set ID`,
        `dimension set ${dimensionSetId(one)} does not match its stored members`,
      ]);
    });

    it("a member added to the empty set, and a made-up set no line uses, are reported", async () => {
      const o = await newOrg(db.pool);
      posted(await rent(o, "one", { [o.ids.dept!]: o.ids.sales! }));
      await tamper(db.owner, async (c) => {
        await c.query(addMember, [o.orgId, dimensionSetId({}), o.ids.dept!, o.ids.ops!]);
        await c.query("insert into dimension_set (id, org_id) values ($1, $2)", ["7".repeat(64), o.orgId]);
      });
      expect(checkInvariants(await o.store.reader()).sort()).toEqual([
        `chain ${o.ids.us!} #1: line 2 carries dimensions that do not give its dimension set ID`,
        `dimension set ${"7".repeat(64)} does not match its stored members`,
        `dimension set ${dimensionSetId({})} does not match its stored members`,
      ].sort());
    });
  });

  describe("migration 0070 on a database with data (#116)", () => {
    it("applies over sets the stores wrote, keeps every row, and the stores go on working", async () => {
      const held = await databaseBefore();
      try {
        const o = await newOrg(held.pool);
        const { fund, grant } = await withFund(o);
        const one = { [o.ids.dept!]: o.ids.sales! };
        posted(await rent(o, "one", one));
        posted(await rent(o, "two", { [o.ids.dept!]: o.ids.ops!, [fund]: grant }));
        const before = await setRows(held.owner);

        await held.applyRest();

        expect(await setRows(held.owner)).toEqual(before);
        posted(await rent(o, "three", { [o.ids.dept!]: o.ids.sales!, [fund]: grant }));
        await expect(appTransaction(held.pool, o.orgId, (c) => c.query(addMember, [o.orgId, dimensionSetId(one), fund, grant])))
          .rejects.toThrow(mismatch(dimensionSetId(one)));
        expect(checkInvariants(await o.store.reader())).toEqual([]);
      } finally {
        await held.drop();
      }
    }, BUILD_TIMEOUT);

    it("stops, and changes nothing, when a stored set's ID isn't the hash of its members", async () => {
      const held = await databaseBefore();
      try {
        const o = await newOrg(held.pool);
        const { fund, grant } = await withFund(o);
        const one = { [o.ids.dept!]: o.ids.sales! };
        posted(await rent(o, "one", one));
        // What flexy_app could do before this migration.
        await appTransaction(held.pool, o.orgId, (c) => c.query(addMember, [o.orgId, dimensionSetId(one), fund, grant]));
        const before = await setRows(held.owner);

        await expect(held.applyRest()).rejects.toThrow(
          `Dimension sets whose ID is not the hash of their members (organization/set): ${o.orgId}/${dimensionSetId(one)}`);

        expect(await setRows(held.owner)).toEqual(before);
        const { rows } = await held.owner.query("select count(*)::int as n from pg_trigger where tgname like 'dimension_set%id_checked'");
        expect(rows[0]!.n).toBe(0);
      } finally {
        await held.drop();
      }
    }, BUILD_TIMEOUT);
  });
}
