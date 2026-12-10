// Test support: a scratch database with every migration applied by its owner,
// a pool for the stores that logs in as a plain member of flexy_app, and a
// fresh organization per test so tests never see each other's rows.

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { CommandEngine, PostingEngine, type Account, type SetupCommand } from "@flexy/ledger";
import { createOrganization, type PgLedgerStore, type SqlPool } from "../src";

const here = dirname(fileURLToPath(import.meta.url));
export const DATABASE_URL = process.env.DATABASE_URL;

/**
 * In CI a missing database is a failure, not a skip (#23 M5). Without this,
 * every Postgres suite would run only its "is skipped" placeholder and
 * report green with nothing tested.
 */
export function requireDatabaseInCi(env: Record<string, string | undefined> = process.env): void {
  const ci = env.CI !== undefined && env.CI !== "" && env.CI !== "false" && env.CI !== "0";
  if (ci && !env.DATABASE_URL) {
    throw new Error("CI is set but DATABASE_URL is not: the Postgres suites must run in CI, not skip");
  }
}
// Every Postgres suite imports this file, so each one fails at import.
requireDatabaseInCi();

/**
 * The login the stores use in tests, as the API should in production
 * (docs/database-roles.md): it owns nothing, is not a superuser, and is only
 * a member of flexy_app. A missing grant or a row-level security gap then
 * fails a test instead of hiding behind the owner's rights (#23 M6).
 */
export const TEST_LOGIN = "flexy_test_api";

/**
 * What `pool.query()` throws. The stores never call it: they connect() and
 * begin an app transaction, which sets the role and the organization. Direct
 * SQL on the pool would run as the login with no organization set. Row-level
 * security then shows no rows and raises no error, so a test reading rows that
 * way could pass while checking nothing.
 */
export const DIRECT_SQL_ON_APP_POOL =
  "Direct SQL in a test goes through db.owner. db.pool is for the stores: outside a store transaction its login sees no rows and gets no error.";

export interface ScratchDatabase {
  /**
   * For the stores: logs in as TEST_LOGIN. Its query() throws, at the call
   * (DIRECT_SQL_ON_APP_POOL). Its connect() gives a plain connection of the
   * login, for the stores and for tests that check the login itself.
   */
  pool: SqlPool;
  /** The role that ran the migrations and owns the tables. For test setup and for checking rows directly, never for a store. */
  owner: SqlPool;
  drop: () => Promise<void>;
}

export async function scratchDatabase(): Promise<ScratchDatabase> {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const name = `flexy_it_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  await admin.query(`create database ${name}`);
  const url = DATABASE_URL.replace(/\/[^/]*$/, `/${name}`);
  const owner = new pg.Pool({ connectionString: url, max: 5 }) as unknown as SqlPool & { end(): Promise<void> };
  // Test files run in parallel, each migrating its own scratch database. The
  // migrations also create a server-wide role, and so does the test login,
  // so take turns: two files creating a role at the same moment would collide.
  const dir = join(here, "..", "migrations");
  const lock = await admin.connect();
  try {
    await lock.query("select pg_advisory_lock(hashtextextended('flexy:test-migrations', 0))");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      await owner.query(readFileSync(join(dir, file), "utf8"));
    }
    // As docs/database-roles.md creates the API login.
    const { rows } = await lock.query("select 1 from pg_roles where rolname = $1", [TEST_LOGIN]);
    if (rows.length === 0) await lock.query(`create role ${TEST_LOGIN} login password '${TEST_LOGIN}' noinherit`);
    await lock.query(`grant flexy_app to ${TEST_LOGIN} with inherit true`);
  } finally {
    await lock.query("select pg_advisory_unlock(hashtextextended('flexy:test-migrations', 0))");
    lock.release();
  }
  const appUrl = new URL(url);
  appUrl.username = TEST_LOGIN;
  appUrl.password = TEST_LOGIN;
  const app = new pg.Pool({ connectionString: appUrl.toString(), max: 20 }) as unknown as SqlPool & { end(): Promise<void> };
  // It throws instead of returning a rejected promise, so a .catch() or a
  // .then(…, onError) in a test can't swallow it.
  const pool: SqlPool = {
    query: () => { throw new Error(DIRECT_SQL_ON_APP_POOL); },
    connect: () => app.connect(),
  };
  return {
    pool,
    owner,
    drop: async () => {
      await app.end();
      await owner.end();
      // Wait for the pools' connections to finish closing, then drop. A forced
      // drop would kill connections mid-close and surface as unhandled errors.
      for (let attempt = 0; ; attempt++) {
        const { rows } = await admin.query(
          "select count(*)::int as n from pg_stat_activity where datname = $1", [name]);
        if (rows[0]!.n === 0 || attempt >= 50) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await admin.query(`drop database if exists ${name}`);
      await admin.end();
    },
  };
}

export interface Org {
  orgId: string;
  store: PgLedgerStore;
  engine: PostingEngine;
  commands: CommandEngine;
  ids: Record<string, string>;
  closePeriod(entity: "US" | "UK", period: "nov" | "dec"): Promise<void>;
}

/**
 * One organization with two entities, a chart, a department dimension and
 * December open, built the way a real one is: createOrganization, then
 * audited commands only. No setup row is inserted directly.
 */
export async function newOrg(pool: SqlPool): Promise<Org> {
  const id = () => randomUUID();
  const created = await createOrganization(pool, { name: "Test Org", reportingCurrency: "USD", owner: { name: "Michael" } });
  const { store, orgId } = created;
  const commands = new CommandEngine(store);
  const ids: Record<string, string> = {
    org: orgId, michael: created.ownerId, base: created.baseLayerId,
    controller: id(), bot: id(), cal: id(), us: id(), uk: id(),
    cash: id(), eurBank: id(), receivables: id(), supplies: id(), software: id(), rent: id(), rounding: id(), fx: id(), locked: id(),
    dept: id(), sales: id(), ops: id(),
  };
  let n = 0;
  const run = async (command: SetupCommand) => {
    const r = await commands.execute({ key: `setup-${n++}`, principalId: ids.michael!, command });
    if (r.status !== "done") throw new Error(`Setup command ${command.type} failed: ${JSON.stringify(r)}`);
  };
  const account = (aid: string, code: string, name: string, type: Account["type"], extra: Partial<Account> = {}): SetupCommand => ({
    type: "account.create",
    account: { id: aid, code, name, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra },
  });

  await run({ type: "principal.setRoles", principalId: ids.michael!, roles: ["admin", "soft_close"] });
  await run({ type: "principal.create", principal: { id: ids.controller!, kind: "person", name: "Controller", roles: ["approve_journals"] } });
  await run({ type: "principal.create", principal: { id: ids.bot!, kind: "ai_agent", name: "Categorizer", ownerPrincipalId: ids.michael!, roles: [] } });
  await run({ type: "calendar.create", calendar: { id: ids.cal!, name: "Calendar year", kind: "monthly", startMonth: 1 }, fiscalYears: [2026] });
  await run({ type: "dimension.create", dimension: { id: ids.dept!, code: "DEPT", name: "Department", balancing: false } });
  await run({ type: "dimensionValue.create", value: { id: ids.sales!, dimensionId: ids.dept!, code: "SALES", name: "Sales", activeFrom: "1900-01-01", acceptsPostings: true } });
  await run({ type: "dimensionValue.create", value: { id: ids.ops!, dimensionId: ids.dept!, code: "OPS", name: "Operations", activeFrom: "1900-01-01", acceptsPostings: true } });
  await run(account(ids.cash!, "1000", "Cash", "asset"));
  await run(account(ids.eurBank!, "1010", "Euro bank", "asset", { fixedCurrency: "EUR" }));
  await run(account(ids.receivables!, "1100", "Accounts receivable", "asset", { controlSubledger: "receivables" }));
  await run(account(ids.supplies!, "6200", "Office supplies", "expense"));
  await run(account(ids.software!, "6300", "Software", "expense"));
  await run(account(ids.rent!, "6100", "Rent", "expense", { dimensionRules: { [ids.dept!]: "required" } }));
  await run(account(ids.rounding!, "7999", "Currency rounding", "expense"));
  await run(account(ids.fx!, "7900", "Realized currency gains and losses", "expense"));
  await run(account(ids.locked!, "8100", "Locked", "expense", { lockedFrom: "2026-12-01" }));
  await run({ type: "entity.create", entity: { id: ids.us!, code: "US", name: "US Co", kind: "legal", functionalCurrency: "USD", calendarId: ids.cal!, roundingAccountId: ids.rounding!, realizedFxAccountId: ids.fx! } });
  await run({ type: "entity.create", entity: { id: ids.uk!, code: "UK", name: "UK Ltd", kind: "legal", functionalCurrency: "GBP", calendarId: ids.cal!, roundingAccountId: ids.rounding!, realizedFxAccountId: ids.fx! } });

  const setup = await store.setup();
  const period = (n: number) => setup.periods(ids.cal!).find((p) => p.fiscalYear === 2026 && p.number === n)!.id;
  ids.nov = period(11);
  ids.dec = period(12);
  ids.adj = period(13);
  for (const e of [ids.us!, ids.uk!]) {
    await run({ type: "period.setStatus", entityId: e, periodId: ids.nov, module: "gl", status: "closed" });
    await run({ type: "period.setStatus", entityId: e, periodId: ids.dec, module: "gl", status: "open" });
    await run({ type: "period.setStatus", entityId: e, periodId: ids.adj, module: "gl", status: "open" });
  }
  for (const [from, to, date, rate] of [
    ["EUR", "GBP", "2026-12-01", "0.8350"], ["EUR", "GBP", "2026-12-15", "0.8333"],
    ["EUR", "USD", "2026-12-01", "1.0599"], ["GBP", "USD", "2026-12-01", "1.2700"],
  ] as const) {
    await run({ type: "rate.add", rate: { from, to, date, type: "daily", rate, source: "test" } });
  }
  await run({ type: "taxCode.create", code: "OUT_OF_SCOPE", name: "Out of scope" });

  return {
    orgId, store, engine: new PostingEngine(store), commands, ids,
    closePeriod: async (entity, which) => {
      await run({ type: "period.setStatus", entityId: entity === "US" ? ids.us! : ids.uk!, periodId: which === "nov" ? ids.nov! : ids.dec!, module: "gl", status: "closed" });
    },
  };
}

/** One registration's dates and basis: due on the invoice, or on payment with the account its tax waits in. */
export interface TaxBasis {
  from: string;
  to?: string | undefined;
  dueOn: "invoice" | "payment";
  notYetDueAccountId?: string | undefined;
}

/**
 * The tax authorities the Postgres tests' codes name, as audited setup
 * (LED-15): State and City in USD, HMRC in GBP. The US entity is registered
 * with all three and the UK entity with HMRC, from 2020, with tax due on the
 * invoice, unless `bases` gives the US entity's registrations with an
 * authority, each from its own day. `only` limits it to the authorities a
 * test uses: each is an audited command, and tests run near their timeout.
 */
export async function taxSetup(o: Org, bases: Readonly<Record<string, readonly TaxBasis[]>> = {}, only?: readonly string[]): Promise<void> {
  const run = async (command: SetupCommand) => {
    const r = await o.commands.execute({ key: `tax-setup-${randomUUID()}`, principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(`Setup command ${command.type} failed: ${JSON.stringify(r)}`);
  };
  const wanted = (code: string) => only === undefined || only.includes(code);
  for (const [code, level, currency] of [["State", "state", "USD"], ["City", "city", "USD"], ["HMRC", "country", "GBP"]] as const) {
    if (wanted(code)) await run({ type: "taxAuthority.create", authority: { code, name: code, level, currency } });
  }
  const invoice: readonly TaxBasis[] = [{ from: "2020-01-01", dueOn: "invoice" }];
  for (const [entityId, authority] of [[o.ids.us!, "State"], [o.ids.us!, "City"], [o.ids.us!, "HMRC"], [o.ids.uk!, "HMRC"]] as const) {
    if (!wanted(authority)) continue;
    for (const b of (entityId === o.ids.us ? bases[authority] : undefined) ?? invoice) {
      await run({ type: "taxRegistration.create", registration: {
        id: randomUUID(), entityId, authority, validFrom: b.from, validTo: b.to, filingFrequency: "monthly", dueOn: b.dueOn, notYetDueAccountId: b.notYetDueAccountId,
      } });
    }
  }
}
