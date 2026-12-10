// Creates the first owner login for a real deployment (no example data).
//
//   DATABASE_URL=<owner login> DESK_OWNER_EMAIL=you@taper.example DESK_OWNER_NAME="Your Name" \
//     [DESK_ORG_ID=<existing organization>] pnpm --filter @flexy/desk-app exec tsx server/create-owner.ts
//
// With DESK_ORG_ID it adds the owner to that organization (the ledger's, if one
// exists); without it, it creates a new organization named Taper. It prints the
// organization ID (use it as DESK_ORG_ID) and a generated starting password,
// once. Sign in and change it. Refuses to run if the organization already has
// an owner, so it can't be used to add a second one behind Access.

import { randomBytes } from "node:crypto";
import pg from "pg";
import { createOrganization, type SqlPool } from "@flexy/db";
import { CommandEngine } from "@flexy/ledger";
import { PgLedgerStore } from "@flexy/db";
import { DeskAuth, ensureBooks, ensureDeskApp } from "@flexy/desk";

const url = process.env.DATABASE_URL;
const email = process.env.DESK_OWNER_EMAIL;
const name = process.env.DESK_OWNER_NAME;
if (!url || !email || !name) throw new Error("Set DATABASE_URL, DESK_OWNER_EMAIL and DESK_OWNER_NAME.");

const pool = new pg.Pool({ connectionString: url }) as unknown as SqlPool & { end(): Promise<void> };
try {
  const orgId = process.env.DESK_ORG_ID ?? (await createOrganization(pool, { name: "Taper", reportingCurrency: "USD", owner: { name: "Setup" } })).orgId;
  const existing = await pool.query("select 1 from desk_user where org_id = $1 and role = 'owner' limit 1", [orgId]);
  if (existing.rows.length > 0) throw new Error("This organization already has an owner. Add logins from Access in the app.");
  const password = randomBytes(15).toString("base64url");
  await new DeskAuth(pool, orgId).createUser({ email, name, role: "owner", password }, null);
  const store = new PgLedgerStore(pool, orgId);
  const link = { store, commands: new CommandEngine(store) };
  await ensureDeskApp(link); // lets Desk write customers through the ledger
  await ensureBooks(link, pool, orgId); // Taper's chart, the TAPER entity and open months
  console.log(`DESK_ORG_ID=${orgId}`);
  console.log(`Owner ${email} created. Starting password (shown once): ${password}`);
} finally {
  await pool.end();
}
