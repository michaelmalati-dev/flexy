// Taper Desk sign-in on Postgres: logins, sessions, lockout, client scoping.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, can, canSeeParty, grantableRoles, hashPassword, scopeOf, verifyPassword, type Actor } from "../src";

const PW = "correct horse battery";

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String(e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk sign-in", () => {
  let db: ScratchDatabase;
  let org: Org;
  let acme: string;
  let globex: string;
  let clock = new Date("2026-12-10T15:00:00Z");
  let auth: DeskAuth;

  async function customer(name: string): Promise<string> {
    const id = randomUUID();
    await db.owner.query("insert into party (id, org_id, name) values ($1, $2, $3)", [id, org.orgId, name]);
    await db.owner.query(
      "insert into party_role (party_id, org_id, role, control_account_id, terms_days) values ($1, $2, 'customer', $3, 30)",
      [id, org.orgId, org.ids.receivables]);
    return id;
  }

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    acme = await customer("Acme Corp");
    globex = await customer("Globex");
    auth = new DeskAuth(db.pool, org.orgId, () => clock);
  });
  afterAll(async () => { await db.drop(); });

  it("hashes passwords with a salt and verifies them", async () => {
    const a = await hashPassword(PW);
    const b = await hashPassword(PW);
    expect(a).not.toBe(b);
    expect(await verifyPassword(PW, a)).toBe(true);
    expect(await verifyPassword("wrong password!", a)).toBe(false);
    expect(await verifyPassword(PW, "scrypt$999999999$8$1$AA==$AA==")).toBe(false);
    expect(await verifyPassword(PW, "garbage")).toBe(false);
  });

  it("signs a staff login in and out", async () => {
    const owner = await auth.createUser({ email: "Mike@Taper.example", name: "Mike", role: "owner", password: PW }, null);
    expect(owner.kind).toBe("staff");
    const s = await auth.signIn("mike@taper.example", PW);
    expect(s.user.id).toBe(owner.id);
    expect(s.expiresAt.getTime() - clock.getTime()).toBe(12 * 3_600_000);
    expect((await auth.authenticate(s.token))?.id).toBe(owner.id);
    await auth.signOut(s.token);
    expect(await auth.authenticate(s.token)).toBeNull();
  });

  it("stores no password and no token in readable form", async () => {
    const s = await auth.signIn("mike@taper.example", PW);
    const users = await db.owner.query("select password_hash from desk_user");
    expect(JSON.stringify(users.rows)).not.toContain(PW);
    const sessions = await db.owner.query("select token_hash from desk_session");
    expect(JSON.stringify(sessions.rows)).not.toContain(s.token);
  });

  it("answers a wrong password and an unknown email the same way", async () => {
    expect(await code(auth.signIn("mike@taper.example", "not the password"))).toBe("INVALID_CREDENTIALS");
    expect(await code(auth.signIn("nobody@taper.example", PW))).toBe("INVALID_CREDENTIALS");
  });

  it("locks a login after repeated wrong passwords, even for the right one, until the time passes", async () => {
    await auth.createUser({ email: "lock@taper.example", name: "Lock", role: "member", password: PW }, null);
    for (let i = 0; i < 5; i++) expect(await code(auth.signIn("lock@taper.example", "wrong wrong wrong"))).toBe("INVALID_CREDENTIALS");
    expect(await code(auth.signIn("lock@taper.example", PW))).toBe("ACCOUNT_LOCKED");
    clock = new Date(clock.getTime() + 16 * 60_000);
    expect((await auth.signIn("lock@taper.example", PW)).user.email).toBe("lock@taper.example");
  });

  it("answers an unknown email, a real login and a disabled login identically through a lockout, Retry-After included (QA M8)", async () => {
    await auth.createUser({ email: "same@taper.example", name: "Same", role: "member", password: PW }, null);
    const off = await auth.createUser({ email: "off@taper.example", name: "Off", role: "member", password: PW }, null);
    await db.owner.query("update desk_user set status = 'disabled' where id = $1", [off.id]);
    const tryAll = async () => Promise.all(["same@taper.example", "ghost@taper.example", "off@taper.example"].map(async (email) => {
      try { await auth.signIn(email, "wrong wrong wrong"); return "ok"; } catch (e) { const x = e as DeskAuthError; return `${x.code}:${x.retryAfterSeconds ?? ""}`; }
    }));
    for (let i = 0; i < 5; i++) {
      expect(new Set(await tryAll())).toEqual(new Set(["INVALID_CREDENTIALS:"]));
      clock = new Date(clock.getTime() + 12_000); // spaced out, so a window counted from the first try would show
    }
    const locked = await tryAll();
    expect(new Set(locked).size).toBe(1);
    expect(locked[0]).toMatch(/^ACCOUNT_LOCKED:/);
    clock = new Date(clock.getTime() + 60_000);
    const later = await tryAll(); // tries while locked don't extend it
    expect(new Set(later).size).toBe(1);
    expect(Number(later[0]!.split(":")[1])).toBe(Number(locked[0]!.split(":")[1]) - 60);
    clock = new Date(clock.getTime() + 16 * 60_000);
    expect((await auth.signIn("same@taper.example", PW)).user.email).toBe("same@taper.example");
  });

  it("refuses short passwords and duplicate emails", async () => {
    expect(await code(auth.createUser({ email: "a@taper.example", name: "A", role: "member", password: "short" }, null))).toBe("WEAK_PASSWORD");
    expect(await code(auth.createUser({ email: "MIKE@taper.example", name: "Dup", role: "member", password: PW }, null))).toBe("EMAIL_TAKEN");
  });

  it("makes a client login for one customer company, and only for a real customer", async () => {
    const jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, null);
    expect(jo.kind).toBe("client");
    expect(jo.partyId).toBe(acme);
    expect(await code(auth.createUser({ email: "x@acme.example", name: "X", role: "client_user", password: PW }, null))).toBe("BAD_INPUT");
    expect(await code(auth.createUser({ email: "y@acme.example", name: "Y", role: "member", partyId: acme, password: PW }, null))).toBe("BAD_INPUT");
    expect(await code(auth.createUser({ email: "z@acme.example", name: "Z", role: "client_user", partyId: randomUUID(), password: PW }, null))).toBe("UNKNOWN_COMPANY");
  });

  it("limits a client to its own company's records", async () => {
    const s = await auth.signIn("jo@acme.example", PW);
    expect(scopeOf(s.user)).toEqual({ kind: "party", partyId: acme });
    expect(canSeeParty(s.user, acme)).toBe(true);
    expect(canSeeParty(s.user, globex)).toBe(false);
    expect(can(s.user, "tickets:internal_notes")).toBe(false);
    expect(can(s.user, "tickets:view_all")).toBe(false);
    expect(s.expiresAt.getTime() - clock.getTime()).toBe(8 * 3_600_000);
  });

  it("lets nobody hand out more than they may", async () => {
    const jo = (await auth.signIn("jo@acme.example", PW)).user;
    expect(grantableRoles(jo)).toEqual(["client_admin", "client_user", "client_viewer"]);
    expect(await code(auth.createUser({ email: "evil@acme.example", name: "E", role: "owner", password: PW }, jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.createUser({ email: "g@globex.example", name: "G", role: "client_user", partyId: globex, password: PW }, jo))).toBe("ROLE_NOT_ALLOWED");
    const ok = await auth.createUser({ email: "ann@acme.example", name: "Ann", role: "client_user", partyId: acme, password: PW }, jo);
    expect(ok.partyId).toBe(acme);
    const viewer: Actor = { kind: "staff", role: "viewer", partyId: null };
    expect(await code(auth.createUser({ email: "v@taper.example", name: "V", role: "viewer", password: PW }, viewer))).toBe("ROLE_NOT_ALLOWED");
  });

  it("disabling a login ends its sessions at once", async () => {
    const s = await auth.signIn("ann@acme.example", PW);
    const jo = (await auth.signIn("jo@acme.example", PW)).user;
    await auth.disableUser(s.user.id, jo, jo.id);
    expect(await auth.authenticate(s.token)).toBeNull();
    expect(await code(auth.signIn("ann@acme.example", PW))).toBe("INVALID_CREDENTIALS");
    // A client admin can't disable someone at another company.
    const owner = (await auth.signIn("mike@taper.example", PW)).user;
    const bob = await auth.createUser({ email: "bob@globex.example", name: "Bob", role: "client_user", partyId: globex, password: PW }, owner);
    expect(await code(auth.disableUser(bob.id, jo, jo.id))).toBe("ROLE_NOT_ALLOWED");
  });

  it("ends other sessions when the password changes", async () => {
    const one = await auth.signIn("mike@taper.example", PW);
    const two = await auth.signIn("mike@taper.example", PW);
    expect(await code(auth.changePassword(one.user.id, "wrong wrong wrong", "another long password"))).toBe("INVALID_CREDENTIALS");
    await auth.changePassword(one.user.id, PW, "another long password", one.token);
    expect(await auth.authenticate(one.token)).not.toBeNull();
    expect(await auth.authenticate(two.token)).toBeNull();
    expect(await code(auth.signIn("mike@taper.example", PW))).toBe("INVALID_CREDENTIALS");
    expect((await auth.signIn("mike@taper.example", "another long password")).user.email).toBe("Mike@Taper.example");
  });

  it("expires a session", async () => {
    const s = await auth.signIn("mike@taper.example", "another long password");
    clock = new Date(clock.getTime() + 13 * 3_600_000);
    expect(await auth.authenticate(s.token)).toBeNull();
  });

  it("keeps another organization's logins and sessions apart", async () => {
    const other = await newOrg(db.pool);
    const otherAuth = new DeskAuth(db.pool, other.orgId, () => clock);
    expect(await code(otherAuth.signIn("mike@taper.example", "another long password"))).toBe("INVALID_CREDENTIALS");
    const s = await auth.signIn("mike@taper.example", "another long password");
    expect(await otherAuth.authenticate(s.token)).toBeNull();
  });

  it("logs sign-ins, failures, lockouts and sign-outs, and the log can't be changed", async () => {
    const { rows } = await db.owner.query("select distinct event from desk_sign_in_log");
    expect(rows.map((r) => String(r.event)).sort()).toEqual(["locked", "password_change_failed", "password_changed", "sign_in", "sign_in_failed", "sign_out"]);
    const c = await db.pool.connect();
    try {
      await c.query("begin");
      await c.query("set local role flexy_app");
      await c.query("select set_config('app.org_id', $1, true)", [org.orgId]);
      let msg = "";
      try { await c.query("update desk_sign_in_log set event = 'sign_in'"); } catch (e) { msg = String(e); }
      expect(msg).toContain("permission denied");
    } finally {
      try { await c.query("rollback"); } finally { c.release(); }
    }
  });
});
