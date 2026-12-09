// Links Desk to the ledger for one organization: makes the "Taper Desk" ledger
// principal that lets Desk create the ledger people customer changes run as.
// Run once per organization, as the owner login, by someone whose organization
// has an admin person (create-owner.ts and seed.ts do this for you).
//
//   DATABASE_URL=<owner login> DESK_ORG_ID=<id> pnpm --filter @flexy/desk-app exec tsx server/link-ledger.ts

import pg from "pg";
import { CommandEngine } from "@flexy/ledger";
import { PgLedgerStore, type SqlPool } from "@flexy/db";
import { ensureDeskApp } from "@flexy/desk";

const url = process.env.DATABASE_URL;
const orgId = process.env.DESK_ORG_ID;
if (!url || !orgId) throw new Error("Set DATABASE_URL and DESK_ORG_ID.");
const pool = new pg.Pool({ connectionString: url }) as unknown as SqlPool & { end(): Promise<void> };
try {
  const store = new PgLedgerStore(pool, orgId);
  await ensureDeskApp({ store, commands: new CommandEngine(store) });
  console.log("Desk is linked to the ledger.");
} finally {
  await pool.end();
}
