// Links Desk to the ledger for one organization: makes the "Taper Desk" ledger
// principal that lets Desk create the ledger people customer changes run as,
// and sets up Taper's books (chart of accounts, the TAPER entity, open months).
// It also brings each team login's ledger roles in line with its Desk role.
// Run once per organization, as the owner login, by someone whose organization
// has an admin person (create-owner.ts and seed.ts do this for you).
//
//   DATABASE_URL=<owner login> DESK_ORG_ID=<id> pnpm --filter @flexy/desk-app exec tsx server/link-ledger.ts

import pg from "pg";
import { CommandEngine } from "@flexy/ledger";
import { PgLedgerStore, type SqlPool } from "@flexy/db";
import { ensureBooks, ensureDeskApp, syncAllPeople } from "@flexy/desk";

const url = process.env.DATABASE_URL;
const orgId = process.env.DESK_ORG_ID;
if (!url || !orgId) throw new Error("Set DATABASE_URL and DESK_ORG_ID.");
const pool = new pg.Pool({ connectionString: url }) as unknown as SqlPool & { end(): Promise<void> };
try {
  const store = new PgLedgerStore(pool, orgId);
  const link = { store, commands: new CommandEngine(store) };
  await ensureDeskApp(link);
  await ensureBooks(link, pool, orgId);
  // Logins demoted or disabled before Desk kept ledger roles in step lose them here.
  const changed = await syncAllPeople(link, pool, orgId);
  console.log(`Desk is linked to the ledger, and the books are set up.${changed ? ` ${changed} login${changed === 1 ? "'s" : "s'"} ledger roles were brought in line with their Desk role.` : ""}`);
} finally {
  await pool.end();
}
