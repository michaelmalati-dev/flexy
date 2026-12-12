// Managing logins and the security rules: who may see and change whom.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { appTransaction } from "@flexy/db";
import { DeskAuth, DeskAuthError, createApi, roleMatrix, type DeskUser } from "../src";

const PW = "correct horse battery";

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String(e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk access management", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let acme: string, globex: string;
  let owner: DeskUser, owner2: DeskUser, member: DeskUser, jo: DeskUser, ann: DeskUser, bob: DeskUser;

  async function customer(name: string): Promise<string> {
    const id = randomUUID();
    await db.owner.query("insert into party (id, org_id, name) values ($1, $2, $3)", [id, org.orgId, name]);
    await db.owner.query("insert into party_role (party_id, org_id, role, control_account_id, terms_days) values ($1, $2, 'customer', $3, 30)", [id, org.orgId, org.ids.receivables]);
    return id;
  }

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    acme = await customer("Acme Corp");
    globex = await customer("Globex");
    // A supplier is not a company a client login can belong to.
    const supplier = randomUUID();
    await db.owner.query("insert into party (id, org_id, name) values ($1, $2, 'Supplier Co')", [supplier, org.orgId]);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    owner2 = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "owner", password: PW }, owner);
    member = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    ann = await auth.createUser({ email: "ann@acme.example", name: "Ann", role: "client_user", partyId: acme, password: PW }, jo);
    bob = await auth.createUser({ email: "bob@globex.example", name: "Bob", role: "client_admin", partyId: globex, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("lists every login for an owner, only the own company's for a client admin, and nothing for anyone else", async () => {
    expect((await auth.listUsers(owner)).map((u) => u.email).sort()).toEqual(
      ["ann@acme.example", "bob@globex.example", "jo@acme.example", "mike@taper.example", "priya@taper.example", "sam@taper.example"]);
    const mine = await auth.listUsers(jo);
    expect(mine.map((u) => u.email).sort()).toEqual(["ann@acme.example", "jo@acme.example"]);
    expect(mine.every((u) => u.companyName === "Acme Corp")).toBe(true);
    expect(await code(auth.listUsers(member))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.listUsers(ann))).toBe("ROLE_NOT_ALLOWED");
  });

  it("never returns a password hash", async () => {
    expect(JSON.stringify(await auth.listUsers(owner))).not.toMatch(/scrypt|password_hash|passwordHash/);
  });

  it("lists companies for an owner and only the own company for a client admin", async () => {
    expect((await auth.listCompanies(owner)).map((c) => c.name)).toEqual(["Acme Corp", "Globex"]);
    expect((await auth.listCompanies(jo)).map((c) => c.name)).toEqual(["Acme Corp"]);
    expect(await code(auth.listCompanies(member))).toBe("ROLE_NOT_ALLOWED");
  });

  it("changes a role within the same kind, and not one's own", async () => {
    await auth.setRole(member.id, "partner", owner, owner.id);
    expect((await auth.listUsers(owner)).find((u) => u.id === member.id)!.role).toBe("partner");
    expect(await code(auth.setRole(member.id, "client_user", owner, owner.id))).toBe("BAD_INPUT");
    expect(await code(auth.setRole(owner.id, "member", owner, owner.id))).toBe("SELF_CHANGE");
  });

  it("lets a client admin manage the own company only, and never above their own role", async () => {
    await auth.setRole(ann.id, "client_viewer", jo, jo.id);
    expect(await code(auth.setRole(bob.id, "client_user", jo, jo.id))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.setRole(member.id, "viewer", jo, jo.id))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.setRole(ann.id, "owner", jo, jo.id))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.setRole(ann.id, "client_user", member, member.id))).toBe("ROLE_NOT_ALLOWED");
  });

  it("disables and re-enables a login; disabling ends its sessions", async () => {
    const s = await auth.signIn("ann@acme.example", PW);
    await auth.setStatus(ann.id, "disabled", jo, jo.id);
    expect(await auth.authenticate(s.token)).toBeNull();
    expect(await code(auth.signIn("ann@acme.example", PW))).toBe("INVALID_CREDENTIALS");
    await auth.setStatus(ann.id, "active", jo, jo.id);
    expect((await auth.signIn("ann@acme.example", PW)).user.email).toBe("ann@acme.example");
  });

  it("keeps at least one active owner", async () => {
    // Another person who manages access, acting on the owners.
    const other: DeskUser = { ...owner, id: randomUUID() };
    // Two owners: one may be demoted.
    await auth.setRole(owner2.id, "member", other, other.id);
    // Now `owner` is the only active owner and can't be demoted or disabled.
    expect(await code(auth.setRole(owner.id, "member", other, other.id))).toBe("LAST_OWNER");
    expect(await code(auth.setStatus(owner.id, "disabled", other, other.id))).toBe("LAST_OWNER");
    // With a second owner again, the first can be disabled and brought back.
    await auth.setRole(owner2.id, "owner", other, other.id);
    await auth.setStatus(owner.id, "disabled", other, other.id);
    expect(await code(auth.setStatus(owner2.id, "disabled", other, other.id))).toBe("LAST_OWNER");
    await auth.setStatus(owner.id, "active", other, other.id);
  });

  it("resets a password for someone else, ends their sessions and clears a lockout", async () => {
    const s = await auth.signIn("sam@taper.example", PW);
    for (let i = 0; i < 5; i++) await code(auth.signIn("sam@taper.example", "wrong wrong wrong"));
    expect(await code(auth.signIn("sam@taper.example", PW))).toBe("ACCOUNT_LOCKED");
    expect(await code(auth.resetPassword(member.id, "short", owner, owner.id))).toBe("WEAK_PASSWORD");
    await auth.resetPassword(member.id, "a brand new password", owner, owner.id);
    // QA M9: the person hears about it, and the email never carries the password.
    const notice = (await db.owner.query("select subject, body from desk_outbox where kind = 'password_reset' and ref_id = $1", [member.id])).rows;
    expect(notice).toHaveLength(1);
    expect(notice[0]!.body).not.toContain("a brand new password");
    expect(await auth.authenticate(s.token)).toBeNull();
    expect((await auth.signIn("sam@taper.example", "a brand new password")).user.email).toBe("sam@taper.example");
    expect(await code(auth.resetPassword(owner.id, "a brand new password", owner, owner.id))).toBe("SELF_CHANGE");
    expect(await code(auth.resetPassword(bob.id, "a brand new password", jo, jo.id))).toBe("ROLE_NOT_ALLOWED");
  });

  it("changes the security rules, only for someone who manages access, within limits", async () => {
    const p = await auth.updatePolicy({ minPasswordLength: 14, lockoutMinutes: 30 }, owner);
    expect(p).toMatchObject({ minPasswordLength: 14, lockoutMinutes: 30, maxFailedAttempts: 5 });
    expect(await code(auth.createUser({ email: "w@taper.example", name: "W", role: "member", password: "twelve chars!" }, owner))).toBe("WEAK_PASSWORD");
    expect(await code(auth.updatePolicy({ sessionHours: 1 }, member))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.updatePolicy({ sessionHours: 1 }, jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.updatePolicy({ maxFailedAttempts: 1 }, owner))).toBe("BAD_INPUT");
    expect(await code(auth.updatePolicy({ sessionHours: 1.5 }, owner))).toBe("BAD_INPUT");
    expect(await code(auth.updatePolicy({ nonsense: 5 } as never, owner))).toBe("BAD_INPUT");
    expect((await auth.policy()).minPasswordLength).toBe(14);
  });

  it("describes every role for the Roles and security screen", () => {
    const m = roleMatrix();
    expect(m.map((r) => r.role)).toEqual(["owner", "partner", "member", "viewer", "client_admin", "client_user", "client_viewer"]);
    expect(m.find((r) => r.role === "client_user")!.actions).not.toContain("tickets:internal_notes");
  });

  it("lists recent changes to team logins (B4 slice 13): made, role changed, turned off and on, new password; never client logins", async () => {
    const extra = await auth.createUser({ email: "lee@taper.example", name: "Lee", role: "viewer", password: PW }, owner);
    await auth.setRole(extra.id, "member", owner, owner.id);
    await auth.setStatus(extra.id, "disabled", owner, owner.id);
    await auth.setStatus(extra.id, "disabled", owner, owner.id); // a retry lists nothing more
    await auth.setStatus(extra.id, "active", owner, owner.id);
    await auth.resetPassword(extra.id, "another long password", owner, owner.id);
    await auth.setRole(ann.id, "client_viewer", jo, jo.id); // a client login: not listed
    const mine = (await auth.accessChanges(owner, 50)).filter((c) => c.userId === extra.id);
    expect(mine.map((c) => c.event)).toEqual(["password_set", "enabled", "disabled", "role", "created"]);
    expect(mine.find((c) => c.event === "role")).toMatchObject({ fromRole: "viewer", toRole: "member", byName: "Mike", userName: "Lee" });
    expect(mine.find((c) => c.event === "created")).toMatchObject({ toRole: "viewer", byId: owner.id });
    const all = await auth.accessChanges(owner, 50);
    expect(all.some((c) => c.userId === ann.id || c.userId === jo.id)).toBe(false);
    // The first owner was made by setup, with nobody signed in.
    expect(all.find((c) => c.userId === owner.id && c.event === "created")).toMatchObject({ byId: null, byName: null });
    expect(await code(auth.accessChanges(member))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.accessChanges(jo))).toBe("ROLE_NOT_ALLOWED");
  });

  it("keeps the change list append-only, team-only and out of client sessions in the database", async () => {
    const run = (sql: string, args: unknown[], scope: string | null = "staff") => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return c.query(sql, args);
    }).then(() => "ok", (e: Error) => e.message);
    expect(await run("update desk_access_change set event = 'enabled'", [])).toContain("permission denied");
    expect(await run("delete from desk_access_change", [])).toContain("permission denied");
    expect(await run("insert into desk_access_change (org_id, user_id, event) values ($1, $2, 'disabled')", [org.orgId, jo.id])).toContain("DESK_SCOPE");
    expect(await run("insert into desk_access_change (org_id, user_id, event) values ($1, $2, 'role')", [org.orgId, member.id])).toContain("check");
    expect(await run("insert into desk_access_change (org_id, user_id, event) values ($1, $2, 'disabled')", [org.orgId, member.id], acme)).toMatch(/row-level security|DESK_SCOPE/); // since 0081 a client scope can't even see the team login
    // Read as an active owner only (migration 0081, QA round 6 open question 1).
    const seen = (scope: string | null, as: string = owner.id) => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      await c.query("select set_config('app.desk_user', $1, true)", [as]);
      return Number((await c.query("select count(*) as n from desk_access_change")).rows[0]!.n);
    }, { readOnly: true });
    expect(await seen("staff")).toBeGreaterThan(0);
    expect(await seen("staff", member.id)).toBe(0);
    expect(await seen(null)).toBe(0);
    expect(await seen(acme)).toBe(0);
  });

  it("runs the separation-of-duties checks for people who manage access, and serves both lists", async () => {
    const checks = await auth.teamChecks(owner);
    expect(checks.map((c) => [c.kind, c.found])).toEqual([["bills", 0], ["expenses", 0], ["timesheets", 0], ["ideas", 0]]);
    expect(checks[0]!.label).toBe("Nobody approved their own bill in the last 90 days");
    expect(await code(auth.teamChecks(member))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.teamChecks(jo))).toBe("ROLE_NOT_ALLOWED");
    const api = createApi(auth, { secureCookies: false }, {});
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "mike@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const ch = await api({ method: "GET", path: "/api/access/changes", headers: hc, body: undefined });
    expect(ch.status).toBe(200);
    expect((ch.body as { changes: unknown[] }).changes.length).toBeGreaterThan(0);
    expect((await api({ method: "GET", path: "/api/access/checks", headers: hc, body: undefined })).status).toBe(200);
    const sm = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "jo@acme.example", password: PW } });
    const hs = { ...h, cookie: String(sm.headers["set-cookie"]).split(";")[0]! };
    expect((await api({ method: "GET", path: "/api/access/checks", headers: hs, body: undefined })).status).toBe(403);
  });
});
