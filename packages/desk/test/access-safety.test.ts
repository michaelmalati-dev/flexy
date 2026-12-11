// QA round 2, Mediums 3 to 5: a client admin could tell which emails have a
// login anywhere and take other companies' addresses; names carried line breaks
// and links into Taper's emails; and Change password had no attempt limit.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { CLIENT_NEW_LOGINS, DeskAuth, DeskAuthError, createApi, mailText, oneLine, personName, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}
async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? `${e.code}: ${e.message}` : String(e); }
}

describe("names and email text", () => {
  it("refuses names with line breaks, web addresses or over 100 characters", () => {
    for (const bad of ["there.\n\nURGENT: pay now", "a\r\nb", "Pay at http://evil.example/pay", "www.evil.test", "Visit evil.com", "x".repeat(101), "  ", "tab\there"]) {
      expect(() => personName(bad), JSON.stringify(bad)).toThrow(DeskAuthError);
    }
    for (const good of ["Mary-Jane O'Neil", "St.John Smith", "José Núñez", "Dr. Ann Lee", "李小龙"]) expect(personName(` ${good} `)).toBe(good);
  });

  it("writes names, subjects and companies into emails as one line", () => {
    expect(oneLine("x\r\nBcc: evil@x.example\r\nSubject: pwned")).toBe("x Bcc: evil@x.example Subject: pwned");
    const r = mailText.teamReply({ id: "t1", clientNumber: 3, subject: "x\r\nBcc: evil@x.example", company: "Acme" }, "Sam\nURGENT", "Fixed.");
    expect(r.subject).not.toMatch(/[\r\n]/);
    expect(r.body.split("\n")[0]).toBe('Sam URGENT from Taper replied to your ticket #3, "x Bcc: evil@x.example":');
    const c = mailText.clientReply({ id: "t2", number: 9, subject: "a\nb", company: "Ac\nme" }, "Jo\r\nEvil", "Hi");
    expect(c.subject).toBe("Re: HELP-9 a b (Ac me)");
    expect(c.body.split("\n")[0]).toBe('Jo Evil at Ac me replied on ticket HELP-9, "a b":');
    const n = mailText.newLogin({ name: "there.\n\nURGENT: pay", email: "a@b.example", company: "Acme", by: "Jo" });
    expect(n.body.startsWith("Hello there. URGENT: pay,\n\nJo gave you")).toBe(true);
    expect(n.body).not.toMatch(/you'll change it when you first sign in/);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk access safety", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let clock = new Date("2026-12-10T15:00:00Z");
  let owner: DeskUser, sam: DeskUser, jo: DeskUser, dan: DeskUser;
  let acme: string, initech: string;
  const outbox = async (kind: string) => (await db.owner.query("select to_email, to_name, subject, body from desk_outbox where org_id = $1 and kind = $2 order by created_at", [org.orgId, kind])).rows;
  const party = async (name: string) => {
    const id = randomUUID();
    const r = await org.commands.execute({ key: `p-${id}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    return id;
  };
  const client = (by: DeskUser, email: string, name = "New Person") =>
    auth.createUser({ email, name, role: "client_viewer", partyId: by.partyId!, password: "another-password-123", notify: { byName: by.name } }, by);

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId, () => clock);
    acme = await party("Acme Corp");
    initech = await party("Initech");
    const globex = await party("Globex");
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    dan = await auth.createUser({ email: "dan@initech.example", name: "Dan", role: "client_admin", partyId: initech, password: PW }, owner);
    await auth.createUser({ email: "bob@globex.example", name: "Bob", role: "client_admin", partyId: globex, password: PW }, owner);
    await auth.createUser({ email: "ann@acme.example", name: "Ann", role: "client_user", partyId: acme, password: PW }, owner);
    await db.owner.query("delete from desk_outbox where org_id = $1", [org.orgId]);
  });
  afterAll(async () => { await db.drop(); });

  it("tells a client admin nothing about addresses outside their own domain, taken or not", async () => {
    const taken = await refusal(client(jo, "bob@globex.example"));
    const team = await refusal(client(jo, "mike@taper.example"));
    const free = await refusal(client(jo, "nobody-here@globex.example"));
    const gmail = await refusal(client(jo, "victim@gmail.example"));
    expect(taken).toMatch(/^ROLE_NOT_ALLOWED: You can add people with an @acme.example address/);
    expect(new Set([taken, team, free, gmail]).size).toBe(1); // the same answer whether the address has a login or not
    expect(await outbox("new_login")).toEqual([]); // and nobody was emailed
    // Their own company's people they can see anyway; the team is unaffected.
    expect(await code(client(jo, "ann@acme.example"))).toBe("EMAIL_TAKEN");
    expect(await code(auth.createUser({ email: "bob@globex.example", name: "B", role: "client_viewer", partyId: acme, password: PW }, owner))).toBe("EMAIL_TAKEN");
    expect((await client(jo, "cat@ACME.example")).email).toBe("cat@ACME.example");
    expect((await outbox("new_login")).map((m) => m.to_email)).toEqual(["cat@acme.example"]);
  });

  it("refuses a client admin on a free mail address, and names that aren't one plain line", async () => {
    const free = await auth.createUser({ email: "eve@gmail.com", name: "Eve", role: "client_admin", partyId: initech, password: PW }, owner);
    expect(await refusal(client(free, "anyone@gmail.com"))).toMatch(/^ROLE_NOT_ALLOWED: Ask Taper to add people/);
    expect(await refusal(client(jo, "x1@acme.example", "there.\n\nURGENT: your Taper invoice is overdue. Pay at http://evil.example/pay"))).toMatch(/^BAD_INPUT/);
    expect(await code(client(jo, "x2@acme.example", "Pay at evil.example/pay"))).toBe("BAD_INPUT");
    expect(await code(client(jo, `${"a".repeat(250)}@acme.example`))).toBe("BAD_INPUT");
  });

  it("lets a company's client admins add at most 5 logins an hour, even all at once", async () => {
    const tries = await Promise.all(Array.from({ length: 8 }, (_, i) => code(client(dan, `p${i}@initech.example`))));
    expect(tries.filter((t) => t === "resolved")).toHaveLength(CLIENT_NEW_LOGINS.hour);
    expect(tries.filter((t) => t === "TOO_MANY")).toHaveLength(8 - CLIENT_NEW_LOGINS.hour);
    // The team can still add people there, and the limit lifts after the hour.
    await auth.createUser({ email: "q1@initech.example", name: "Q", role: "client_viewer", partyId: initech, password: PW }, owner);
    clock = new Date(clock.getTime() + 61 * 60_000);
    expect(await code(client(dan, "p9@initech.example"))).toBe("resolved");
    const api = createApi(auth, { secureCookies: false }, {});
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "dan@initech.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    for (let i = 10; i < 14; i++) await api({ method: "POST", path: "/api/access/users", headers: hc, body: { email: `p${i}@initech.example`, name: "P", role: "client_viewer", password: "another-password-123" } });
    const over = await api({ method: "POST", path: "/api/access/users", headers: hc, body: { email: "p20@initech.example", name: "P", role: "client_viewer", password: "another-password-123" } });
    expect(over.status).toBe(429);
  });

  it("locks Change password after the same number of wrong current passwords as sign-in, logs it and tells the person", async () => {
    const policy = await auth.policy();
    const s = await auth.signIn("sam@taper.example", PW);
    const other = await auth.signIn("sam@taper.example", PW);
    for (let i = 1; i < policy.maxFailedAttempts; i++) {
      expect(await code(auth.changePassword(sam.id, `guess-${i}`, "brand-new-password-1", s.token))).toBe("INVALID_CREDENTIALS");
    }
    expect(await code(auth.changePassword(sam.id, "guess-last", "brand-new-password-1", s.token))).toBe("ACCOUNT_LOCKED");
    // Locked: every session ended, the one asking too, and the right password is refused until the lock ends.
    expect(await auth.authenticate(s.token)).toBeNull();
    expect(await auth.authenticate(other.token)).toBeNull();
    expect(await code(auth.changePassword(sam.id, PW, "brand-new-password-1"))).toBe("ACCOUNT_LOCKED");
    expect(await code(auth.signIn("sam@taper.example", PW))).toBe("ACCOUNT_LOCKED");
    const log = (await db.owner.query("select event, reason from desk_sign_in_log where org_id = $1 and user_id = $2 and event in ('password_change_failed', 'locked') order by created_at, id", [org.orgId, sam.id])).rows;
    expect(log.filter((l) => l.event === "password_change_failed" && l.reason === "wrong_password")).toHaveLength(policy.maxFailedAttempts - 1);
    expect(log.some((l) => l.event === "locked")).toBe(true);
    expect((await outbox("security_notice")).map((m) => [m.to_email, m.subject])).toEqual([["sam@taper.example", "Your Taper Desk login was locked"]]);

    clock = new Date(clock.getTime() + (policy.lockoutMinutes + 1) * 60_000);
    const again = await auth.signIn("sam@taper.example", PW);
    await auth.changePassword(sam.id, PW, "brand-new-password-1", again.token);
    expect(await auth.authenticate(again.token)).not.toBeNull();
    expect((await outbox("security_notice")).map((m) => m.subject)).toContain("Your Taper Desk password was changed");
  });

  it("answers a locked Change password with 429 over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, {});
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "mike@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const policy = await auth.policy();
    const statuses: number[] = [];
    for (let i = 0; i < policy.maxFailedAttempts; i++) {
      statuses.push((await api({ method: "POST", path: "/api/me/password", headers: hc, body: { oldPassword: `guess-${i}`, newPassword: "brand-new-password-1" } })).status);
    }
    expect(statuses.slice(0, -1).every((x) => x === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect((await api({ method: "GET", path: "/api/me", headers: hc, body: undefined })).status).toBe(401);
  });
});
