// QA round 6, R6-01 and open question 1, in the database (migration 0081),
// as the API runs: the test pool logs in as a role that is only a member of
// flexy_app, never the owner or a role that bypasses row security.
//
//   R6-01  a client scope reads only its own company's logins and party, and
//          no documents, journals or other ledger rows; sign-in (empty scope)
//          and the team still read everything; the ticket screens still work.
//   OQ1    the access change log is read by owners only, and a row's actor is
//          the login the transaction acts for.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskBooks, DeskTickets, ensureBooks, ensureDeskApp, type DeskUser } from "../src";

const PW = "correct horse battery";

describe.skipIf(!DATABASE_URL)("Taper Desk: client scope in the database (QA round 6, R6-01)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let tickets: DeskTickets;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser, ann: DeskUser, bob: DeskUser;
  let acme: string, globex: string;
  const clock = new Date("2026-12-10T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  /** Runs SQL in one app transaction with a scope (null: none set) and, optionally, the login it acts for. */
  const as = <T>(scope: string | null, work: (q: (sql: string, args?: unknown[]) => Promise<Record<string, unknown>[]>) => Promise<T>, user?: string) =>
    appTransaction(db.pool, org.orgId, async (c) => {
      if (scope !== null) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      if (user) await c.query("select set_config('app.desk_user', $1, true)", [user]);
      return work(async (sql, args) => (await c.query(sql, args)).rows);
    });
  const count = (scope: string | null, table: string, user?: string) =>
    as(scope, async (q) => Number((await q(`select count(*) as n from ${table}`))[0]!.n), user);
  const fails = (scope: string | null, sql: string, args: unknown[], user?: string) =>
    as(scope, (q) => q(sql, args), user).then(() => "ok", (e: Error) => e.message);

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId, () => clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-01");
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    const party = async (name: string) => {
      const id = randomUUID();
      const r = await org.commands.execute({ key: `p-${id}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
      return id;
    };
    acme = await party("Acme Corp");
    globex = await party("Globex");
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    ann = await auth.createUser({ email: "ann@acme.example", name: "Ann", role: "client_user", partyId: acme, password: PW }, owner);
    bob = await auth.createUser({ email: "bob@globex.example", name: "Bob", role: "client_admin", partyId: globex, password: PW }, owner);
    // An invoice to each company: documents, journals and their lines to hide.
    const books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    const revenue = (await books.accounts(sam)).revenue[0]!.id;
    for (const customerId of [acme, globex]) {
      const d = await books.createDraft(sam, { id: randomUUID(), customerId, issuedOn: "2026-12-02", dueOn: "2026-12-31", lines: [{ accountId: revenue, description: "qa_test_rls", quantity: "1", unitPrice: "250.00" }] });
      await books.create(priya, d.id, { expectedVersion: d.version });
    }
  });
  afterAll(async () => { await db.drop(); });

  it("R6-01: a client scope reads only its own company's logins, none of the team's, and no password hash beyond them", async () => {
    const rows = await as(acme, (q) => q("select id, kind, party_id, password_hash from desk_user order by email"));
    expect(rows.map((r) => r.id).sort()).toEqual([ann.id, jo.id].sort());
    expect(rows.every((r) => r.kind === "client" && r.party_id === acme)).toBe(true);
    expect((await as(globex, (q) => q("select id from desk_user"))).map((r) => r.id)).toEqual([bob.id]);
    // Sign-in runs with no scope and the team as 'staff': both read every login.
    expect(await count(null, "desk_user")).toBe(7);
    expect(await count("staff", "desk_user")).toBe(7);
    // A scope that names no company reads none.
    expect(await count(randomUUID(), "desk_user")).toBe(0);
  });

  it("R6-01: a client scope reads only its own party, and no document, journal or other ledger row", async () => {
    expect((await as(acme, (q) => q("select id from party"))).map((r) => r.id)).toEqual([acme]);
    expect((await as(acme, (q) => q("select distinct party_id from party_role"))).map((r) => r.party_id)).toEqual([acme]);
    for (const table of ["document", "document_version", "journal", "journal_line", "posting", "balance_cache", "open_item", "audit_log", "number_sequence", "principal", "party_contact", "party_address", "mileage_rate"]) {
      expect(await count(acme, table), `${table} in a client scope`).toBe(0);
    }
    for (const table of ["party", "document", "journal", "journal_line", "posting"]) {
      expect(await count("staff", table), `${table} as the team`).toBeGreaterThan(0);
      expect(await count(null, table), `${table} with no scope (the ledger)`).toBeGreaterThan(0);
    }
  });

  it("R6-01: desk_person gives a client scope the team's names and its own company's, and nothing else", async () => {
    const rows = await as(acme, (q) => q("select * from desk_person order by name"));
    expect(rows.map((r) => r.name)).toEqual(["Ann", "Jo", "Mike", "Priya", "Sam", "Val"]);
    expect(Object.keys(rows[0]!).sort()).toEqual(["id", "kind", "name", "org_id", "party_id"]);
    expect(await count("staff", "desk_person")).toBe(7);
    // Another organization's logins never show, whatever the scope.
    const other = await newOrg(db.pool);
    const n = await appTransaction(db.pool, other.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      return Number((await c.query("select count(*) as n from desk_person")).rows[0]!.n);
    });
    expect(n).toBe(0);
  });

  it("R6-01: the ticket screens still work for a client: opening, the team's reply with its name, and the list", async () => {
    const t = await tickets.create(jo, { id: randomUUID(), subject: "qa_test_rls ticket", body: "Hello" });
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "qa_test_rls reply", visibility: "client" });
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "qa_test_rls note", visibility: "internal" });
    const seen = await tickets.get(t.id, ann);
    expect(seen.messages.map((m) => [m.authorName, m.fromTeam])).toEqual([["Jo", false], ["Sam", true]]);
    expect(seen.ticket).toMatchObject({ companyName: "Acme Corp", openedBy: "Jo" });
    // A ticket the team opened for the company, by a team login, still lists for the client.
    const staffOpened = await tickets.create(sam, { id: randomUUID(), partyId: acme, subject: "qa_test_rls from the team", body: "We noticed" });
    const list = await tickets.list(jo, { view: "all" });
    expect(list.find((x) => x.id === staffOpened.id)).toMatchObject({ openedBy: "Sam" });
    expect(await tickets.list(bob, { view: "all" })).toEqual([]);
  });

  it("R6-01: a client scope can't open a ticket or write a message as another company's login", async () => {
    const tid = randomUUID();
    expect(await fails(acme,
      `insert into desk_ticket (id, org_id, number, client_number, party_id, subject, priority, status, created_by, created_at, reply_due_at, fix_due_at, last_activity_at, client_activity_at)
       values ($1, $2, 9001, 9001, $3, 'qa_test_rls', 'low', 'new', $4, now(), now(), now(), now(), now())`, [tid, org.orgId, acme, bob.id])).toContain("DESK_SCOPE");
    const t = await tickets.create(jo, { id: randomUUID(), subject: "qa_test_rls author", body: "Hi" });
    expect(await fails(acme,
      "insert into desk_ticket_message (id, org_id, ticket_id, party_id, author_id, visibility, body) values ($1, $2, $3, $4, $5, 'client', 'qa_test_rls')",
      [randomUUID(), org.orgId, t.id, acme, bob.id])).toContain("DESK_SCOPE");
  });

  // ---- open question 1 ----------------------------------------------------------

  it("OQ1: the access change log is read only as an active owner, in the database as in the API", async () => {
    expect(await count("staff", "desk_access_change", owner.id)).toBeGreaterThan(0);
    for (const u of [priya, sam, val]) expect(await count("staff", "desk_access_change", u.id), u.role).toBe(0);
    expect(await count("staff", "desk_access_change")).toBe(0); // acting for no login
    expect(await count(acme, "desk_access_change", owner.id)).toBe(0); // a client scope, whoever it claims
    expect(await count(null, "desk_access_change", owner.id)).toBe(0);
    // A disabled owner reads nothing.
    const gone = await auth.createUser({ email: "gone@taper.example", name: "Gone", role: "owner", password: PW }, owner);
    await auth.setStatus(gone.id, "disabled", owner, owner.id);
    expect(await count("staff", "desk_access_change", gone.id)).toBe(0);
    // The API still serves owners, and only them.
    expect((await auth.accessChanges(owner, 50)).length).toBeGreaterThan(0);
  });

  it("OQ1: a row's actor must be the login the transaction acts for", async () => {
    const insert = "insert into desk_access_change (org_id, user_id, by_id, event) values ($1, $2, $3, 'disabled')";
    expect(await fails("staff", insert, [org.orgId, sam.id, owner.id], val.id)).toContain("row-level security");
    expect(await fails("staff", insert, [org.orgId, sam.id, owner.id])).toContain("row-level security");
    expect(await fails("staff", insert, [org.orgId, sam.id, null], val.id)).toContain("row-level security");
    expect(await fails("staff", insert, [org.orgId, sam.id, val.id], val.id)).toBe("ok");
    expect(await fails("staff", insert, [org.orgId, sam.id, null])).toBe("ok"); // a setup script, acting for no login
    // Changes made through Desk still name who made them.
    await auth.setRole(sam.id, "partner", owner, owner.id);
    const mine = (await auth.accessChanges(owner, 50)).find((c) => c.userId === sam.id && c.event === "role");
    expect(mine).toMatchObject({ byId: owner.id, byName: "Mike", fromRole: "member", toRole: "partner" });
  });
});
