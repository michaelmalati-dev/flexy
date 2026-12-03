// Test support: a scratch database with every migration applied, and a fresh
// organization per test so tests never see each other's rows.

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildMonthlyCalendar, CommandEngine, PostingEngine } from "@flexy/ledger";
import { PgLedgerStore, type SqlPool } from "../src";

const here = dirname(fileURLToPath(import.meta.url));
export const DATABASE_URL = process.env.DATABASE_URL;

export async function scratchDatabase(): Promise<{ pool: SqlPool; drop: () => Promise<void> }> {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const name = `flexy_it_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  await admin.query(`create database ${name}`);
  const url = DATABASE_URL.replace(/\/[^/]*$/, `/${name}`);
  const pool = new pg.Pool({ connectionString: url, max: 20 }) as unknown as SqlPool & { end(): Promise<void> };
  const dir = join(here, "..", "migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    await pool.query(readFileSync(join(dir, file), "utf8"));
  }
  return {
    pool,
    drop: async () => {
      await pool.end();
      // Wait for the pool's connections to finish closing, then drop. A forced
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
  ids: Record<string, string>;
  closePeriod(entity: "US" | "UK", period: "nov" | "dec"): Promise<void>;
  commands: CommandEngine;
}

/** One organization with two entities, a chart, a department dimension, December open. */
export async function newOrg(pool: SqlPool): Promise<Org> {
  const id = () => randomUUID();
  const ids: Record<string, string> = {
    org: id(), michael: id(), controller: id(), bot: id(), cal: id(), base: id(), us: id(), uk: id(),
    cash: id(), eurBank: id(), receivables: id(), supplies: id(), software: id(), rent: id(), rounding: id(), locked: id(),
    dept: id(), sales: id(), ops: id(),
  };
  const periods = buildMonthlyCalendar("x", 2026).map((p) => ({ ...p, id: id() }));
  ids.nov = periods[10]!.id;
  ids.dec = periods[11]!.id;
  ids.adj = periods[12]!.id;

  const q = (sql: string, values: unknown[]) => pool.query(sql, values);
  await q("insert into organization (id, name, reporting_currency) values ($1, 'Test Org', 'USD')", [ids.org]);
  await q(`insert into principal (id, org_id, kind, name, owner_principal_id, roles) values
           ($1, $4, 'person', 'Michael', null, '{soft_close,admin}'),
           ($2, $4, 'person', 'Controller', null, '{}'),
           ($3, $4, 'ai_agent', 'Categorizer', $1, '{}')`, [ids.michael, ids.controller, ids.bot, ids.org]);
  await q("insert into fiscal_calendar (id, org_id, name, kind) values ($1, $2, 'Calendar', 'monthly')", [ids.cal, ids.org]);
  for (const p of periods) {
    await q(`insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
             values ($1, $2, $3, $4, $5, $6, $7, $8)`, [p.id, ids.org, ids.cal, p.fiscalYear, p.number, p.kind, p.start, p.end]);
  }
  await q("insert into book_layer (id, org_id, code, kind) values ($1, $2, 'BASE', 'base')", [ids.base, ids.org]);
  await q(`insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values
           ($1, $3, 'US', 'US Co', 'USD', $4), ($2, $3, 'UK', 'UK Ltd', 'GBP', $4)`, [ids.us, ids.uk, ids.org, ids.cal]);
  const accounts: [string, string, string, string, string | null, string | null][] = [
    [ids.cash!, "1000", "Cash", "asset", null, null],
    [ids.eurBank!, "1010", "Euro bank", "asset", null, "EUR"],
    [ids.receivables!, "1100", "Accounts receivable", "asset", "receivables", null],
    [ids.supplies!, "6200", "Office supplies", "expense", null, null],
    [ids.software!, "6300", "Software", "expense", null, null],
    [ids.rent!, "6100", "Rent", "expense", null, null],
    [ids.rounding!, "7999", "Currency rounding", "expense", null, null],
    [ids.locked!, "8100", "Locked", "expense", null, null],
  ];
  for (const [aid, code, name, type, control, ccy] of accounts) {
    await q(`insert into account (id, org_id, code, name, account_type, control_subledger, fixed_currency)
             values ($1, $2, $3, $4, $5, $6, $7)`, [aid, ids.org, code, name, type, control, ccy]);
    await q("insert into account_code_history (org_id, code, account_id, valid_from) values ($1, $2, $3, '2026-01-01')",
      [ids.org, code, aid]);
  }
  await q("update account set locked_from = '2026-12-01' where id = $1", [ids.locked]);
  await q("update entity set rounding_account_id = $1 where org_id = $2", [ids.rounding, ids.org]);
  await q("insert into dimension (id, org_id, code, name) values ($1, $2, 'DEPT', 'Department')", [ids.dept, ids.org]);
  await q(`insert into dimension_value (id, org_id, dimension_id, code, name) values
           ($1, $3, $4, 'SALES', 'Sales'), ($2, $3, $4, 'OPS', 'Operations')`, [ids.sales, ids.ops, ids.org, ids.dept]);
  await q("insert into account_dimension_rule (account_id, dimension_id, rule) values ($1, $2, 'required')", [ids.rent, ids.dept]);
  for (const e of [ids.us, ids.uk]) {
    await q(`insert into period_status (org_id, entity_id, period_id, module, book_layer_id, status) values
             ($1, $2, $3, 'gl', $6, 'closed'), ($1, $2, $4, 'gl', $6, 'open'), ($1, $2, $5, 'gl', $6, 'open')`,
      [ids.org, e, ids.nov, ids.dec, ids.adj, ids.base]);
  }
  await q(`insert into currency_rate (org_id, from_currency, to_currency, rate_date, rate_type, rate, source) values
           ($1, 'EUR', 'GBP', '2026-12-01', 'daily', 0.8350, 'test'),
           ($1, 'EUR', 'GBP', '2026-12-15', 'daily', 0.8333, 'test'),
           ($1, 'EUR', 'USD', '2026-12-01', 'daily', 1.0599, 'test'),
           ($1, 'GBP', 'USD', '2026-12-01', 'daily', 1.2700, 'test')`, [ids.org]);
  await q("insert into tax_code (org_id, code, name) values ($1, 'OUT_OF_SCOPE', 'Out of scope')", [ids.org]);

  const store = new PgLedgerStore(pool, ids.org!);
  return {
    orgId: ids.org!, store, engine: new PostingEngine(store), commands: new CommandEngine(store), ids,
    closePeriod: async (entity, period) => {
      await q("update period_status set status = 'closed' where entity_id = $1 and period_id = $2",
        [entity === "US" ? ids.us : ids.uk, period === "nov" ? ids.nov : ids.dec]);
    },
  };
}
