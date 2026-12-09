// Example data for trying Taper Desk, the same shape as the mockups: one
// organization, an owner, a few team members, 12 customer companies and 8
// client logins. Every password here is the example password below. This is
// for a development or staging database only; never run it against real data.
//
//   DATABASE_URL=<owner login> pnpm --filter @flexy/desk-app exec tsx server/seed.ts
//
// It prints the organization ID to use as DESK_ORG_ID.

import { randomUUID } from "node:crypto";
import pg from "pg";
import { CommandEngine } from "@flexy/ledger";
import { createOrganization, type SqlPool } from "@flexy/db";
import { DeskAuth, type DeskRole } from "@flexy/desk";

const EXAMPLE_PASSWORD = "example-password-123";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL.");
const pool = new pg.Pool({ connectionString: url }) as unknown as SqlPool & { end(): Promise<void> };

const COMPANIES = [
  "Acme Corp", "Globex", "Initech", "Umbrella Ltd", "Hooli", "Stark Supply",
  "Wayne Freight", "Wonka Foods", "Cyberdyne", "Soylent", "Tyrell Labs", "Oscorp",
];
const TEAM: [string, string, DeskRole][] = [
  ["mike@taper.example", "Mike Owner", "owner"],
  ["priya@taper.example", "Priya Partner", "partner"],
  ["sam@taper.example", "Sam Member", "member"],
  ["val@taper.example", "Val Viewer", "viewer"],
];
// Eight client logins across the first five companies.
const CLIENTS: [string, string, DeskRole, number][] = [
  ["jo@acme.example", "Jo Park", "client_admin", 0], ["ann@acme.example", "Ann Lee", "client_user", 0],
  ["bob@globex.example", "Bob Reyes", "client_admin", 1], ["cat@globex.example", "Cat Wu", "client_viewer", 1],
  ["dan@initech.example", "Dan Ortiz", "client_admin", 2], ["eve@umbrella.example", "Eve Stone", "client_user", 3],
  ["fay@hooli.example", "Fay Kim", "client_admin", 4], ["gus@hooli.example", "Gus Hall", "client_user", 4],
];

const created = await createOrganization(pool, { name: "Taper", reportingCurrency: "USD", owner: { name: "Setup" } });
const commands = new CommandEngine(created.store);
let n = 0;
const run = async (command: Parameters<CommandEngine["execute"]>[0]["command"]) => {
  const r = await commands.execute({ key: `seed-${n++}`, principalId: created.ownerId, command });
  if (r.status !== "done") throw new Error(`Seed command ${command.type} failed: ${JSON.stringify(r)}`);
};

const receivables = randomUUID();
await run({ type: "principal.setRoles", principalId: created.ownerId, roles: ["admin"] });
await run({ type: "account.create", account: {
  id: receivables, code: "1100", name: "Accounts receivable", type: "asset", statistical: false,
  activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "receivables",
} });

const ids: string[] = [];
for (const name of COMPANIES) {
  const id = randomUUID();
  ids.push(id);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  await run({ type: "party.create", party: {
    id, name, email: `billing@${slug}.example`,
    roles: [{ role: "customer", controlAccountId: receivables, termsDays: 30 }],
    contacts: [{ id: randomUUID(), name: `${name} accounts payable`, email: `ap@${slug}.example`, phone: "+1 555 0100", roles: ["billing"] }],
    addresses: [{ id: randomUUID(), kind: "billing", lines: ["100 Example Street"], city: "Tulsa", region: "OK", postalCode: "74103", country: "US", isDefault: true }],
  } });
}

const auth = new DeskAuth(pool, created.orgId);
for (const [email, name, role] of TEAM) await auth.createUser({ email, name, role, password: EXAMPLE_PASSWORD }, null);
for (const [email, name, role, company] of CLIENTS) {
  await auth.createUser({ email, name, role, partyId: ids[company]!, password: EXAMPLE_PASSWORD }, null);
}

console.log(`Seeded ${COMPANIES.length} companies, ${TEAM.length} team logins, ${CLIENTS.length} client logins.`);
console.log(`DESK_ORG_ID=${created.orgId}`);
await pool.end();
