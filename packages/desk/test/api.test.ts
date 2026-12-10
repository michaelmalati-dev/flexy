// The Taper Desk API: sign in with a cookie, who am I, sign out, and the
// same-site and JSON rules.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, createApi, type ApiResponse } from "../src";

const PW = "correct horse battery";

describe.skipIf(!DATABASE_URL)("Taper Desk API", () => {
  let db: ScratchDatabase;
  let api: ReturnType<typeof createApi>;

  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResponse> =>
    api({ method, path, body, headers: { host: "desk.example", ...(method === "GET" ? {} : { "content-type": "application/json" }), ...headers } });
  const cookieFrom = (r: ApiResponse) => (r.headers["set-cookie"] ?? "").split(";")[0]!;

  beforeAll(async () => {
    db = await scratchDatabase();
    const org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId);
    await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    await auth.createUser({ email: "nina@taper.example", name: "Nina", role: "member", password: PW }, null);
    api = createApi(auth, { secureCookies: true });
  });
  afterAll(async () => { await db.drop(); });

  it("signs in with an HttpOnly cookie and says who is signed in", async () => {
    const r = await call("POST", "/api/sign-in", { email: "mike@taper.example", password: PW });
    expect(r.status).toBe(200);
    expect(r.headers["set-cookie"]).toMatch(/HttpOnly/);
    expect(r.headers["set-cookie"]).toMatch(/Secure/);
    expect(r.headers["set-cookie"]).toMatch(/SameSite=Lax/);
    expect(JSON.stringify(r.body)).not.toContain(cookieFrom(r).split("=")[1]!);
    const me = await call("GET", "/api/me", undefined, { cookie: cookieFrom(r) });
    expect(me.status).toBe(200);
    expect((me.body as { user: { role: string }; can: string[] }).user.role).toBe("owner");
    expect((me.body as { can: string[] }).can).toContain("access:manage");
  });

  it("answers 401 for a wrong password and for no cookie", async () => {
    expect((await call("POST", "/api/sign-in", { email: "mike@taper.example", password: "nope nope nope" })).status).toBe(401);
    expect((await call("GET", "/api/me")).status).toBe(401);
    expect((await call("GET", "/api/me", undefined, { cookie: "desk_session=garbage" })).status).toBe(401);
    expect((await call("GET", "/api/me", undefined, { cookie: "desk_session=%E0%A4%A" })).status).toBe(401); // QA M13
  });

  it("signs out, and the cookie stops working", async () => {
    const r = await call("POST", "/api/sign-in", { email: "mike@taper.example", password: PW });
    const cookie = cookieFrom(r);
    const out = await call("POST", "/api/sign-out", {}, { cookie });
    expect(out.headers["set-cookie"]).toMatch(/Max-Age=0/);
    expect((await call("GET", "/api/me", undefined, { cookie })).status).toBe(401);
  });

  it("answers 429 with a retry time once the login is locked", async () => {
    for (let i = 0; i < 5; i++) await call("POST", "/api/sign-in", { email: "mike@taper.example", password: "wrong wrong wrong" });
    const r = await call("POST", "/api/sign-in", { email: "mike@taper.example", password: PW });
    expect(r.status).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("refuses posts that are not JSON or come from another site", async () => {
    const form = await api({ method: "POST", path: "/api/sign-in", body: {}, headers: { host: "desk.example", "content-type": "application/x-www-form-urlencoded" } });
    expect(form.status).toBe(415);
    const cross = await call("POST", "/api/sign-in", { email: "a@b.c", password: "x" }, { origin: "https://evil.example" });
    expect(cross.status).toBe(403);
    const same = await call("POST", "/api/sign-in", { email: "a@b.c", password: "x" }, { origin: "https://desk.example" });
    expect(same.status).toBe(401);
  });

  it("accepts a listed development origin and still refuses others", async () => {
    const dev = createApi(new DeskAuth(db.pool, (await newOrg(db.pool)).orgId), { secureCookies: false, allowedOrigins: ["http://localhost:5173"] });
    const post = (origin: string) => dev({ method: "POST", path: "/api/sign-in", body: { email: "a@b.c", password: "x" }, headers: { host: "localhost:8787", "content-type": "application/json", origin } });
    expect((await post("http://localhost:5173")).status).toBe(401);
    expect((await post("http://localhost:9999")).status).toBe(403);
    expect((await post("not a url")).status).toBe(403);
  });

  it("manages logins through the API, scoped by who is signed in", async () => {
    // A fresh organization with an owner and one customer company.
    const org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId);
    const apiX = createApi(auth, { secureCookies: false });
    const acme = (await import("node:crypto")).randomUUID();
    await db.owner.query("insert into party (id, org_id, name) values ($1, $2, 'Acme')", [acme, org.orgId]);
    await db.owner.query("insert into party_role (party_id, org_id, role, control_account_id, terms_days) values ($1, $2, 'customer', $3, 30)", [acme, org.orgId, org.ids.receivables]);
    await auth.createUser({ email: "boss@taper.example", name: "Boss", role: "owner", password: PW }, null);
    const send = (cookie: string | undefined, method: string, path: string, body?: unknown) =>
      apiX({ method, path, body, headers: { host: "x", ...(method === "GET" ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) } });
    const login = async (email: string, password = PW) => cookieFrom(await send(undefined, "POST", "/api/sign-in", { email, password }));

    expect((await send(undefined, "GET", "/api/access/users")).status).toBe(401);
    const boss = await login("boss@taper.example");
    const made = await send(boss, "POST", "/api/access/users", { email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW });
    expect(made.status).toBe(200);
    expect((await send(boss, "POST", "/api/access/users", { email: "JO@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW })).status).toBe(409);
    expect(((await send(boss, "GET", "/api/access/users")).body as { users: unknown[] }).users).toHaveLength(2);

    // A client admin adds a person to their own company without naming it, and sees only that company.
    const jo = await login("jo@acme.example");
    const ann = await send(jo, "POST", "/api/access/users", { email: "ann@acme.example", name: "Ann", role: "client_user", password: PW });
    expect((ann.body as { user: { partyId: string } }).user.partyId).toBe(acme);
    expect(((await send(jo, "GET", "/api/access/users")).body as { users: unknown[] }).users).toHaveLength(3 - 1);
    expect((await send(jo, "POST", "/api/access/users", { email: "x@taper.example", name: "X", role: "owner", password: PW })).status).toBe(403);
    expect((await send(jo, "POST", "/api/access/policy", { sessionHours: 2 })).status).toBe(403);
    const roles = (await send(jo, "GET", "/api/access/roles")).body as { roles: { role: string }[]; policy: unknown };
    expect(roles.roles.map((r) => r.role)).toEqual(["client_admin", "client_user", "client_viewer"]);
    expect(roles.policy).toBeNull();

    // The owner changes a role and the security rules; nobody changes themselves.
    const annId = (ann.body as { user: { id: string } }).user.id;
    expect((await send(boss, "POST", `/api/access/users/${annId}/role`, { role: "client_viewer" })).status).toBe(200);
    expect((await send(boss, "POST", `/api/access/users/${annId}/status`, { status: "disabled" })).status).toBe(200);
    expect((await send(boss, "POST", `/api/access/users/${annId}/status`, { status: "bogus" })).status).toBe(400);
    expect((await send(boss, "POST", `/api/access/users/${annId}/password`, { password: "a brand new password" })).status).toBe(200);
    expect((await send(boss, "POST", "/api/access/users/00000000-0000-0000-0000-000000000000/status", { status: "disabled" })).status).toBe(404);
    const me = ((await send(boss, "GET", "/api/me")).body as { user: { id: string } }).user.id;
    expect((await send(boss, "POST", `/api/access/users/${me}/status`, { status: "disabled" })).status).toBe(409);
    expect((await send(boss, "POST", "/api/access/policy", { minPasswordLength: 16 })).status).toBe(200);
    expect((await send(boss, "POST", "/api/access/policy", { minPasswordLength: 2 })).status).toBe(400);

    // Changing one's own password keeps this session and ends the others.
    const other = await login("boss@taper.example");
    expect((await send(boss, "POST", "/api/me/password", { oldPassword: PW, newPassword: "another long password!!" })).status).toBe(200);
    expect((await send(boss, "GET", "/api/me")).status).toBe(200);
    expect((await send(other, "GET", "/api/me")).status).toBe(401);
    expect((await send(boss, "POST", "/api/me/password", { oldPassword: "wrong wrong wrong", newPassword: "yet another long password" })).status).toBe(401);
  });

  it("rejects missing fields and unknown routes", async () => {
    expect((await call("POST", "/api/sign-in", { email: 5 })).status).toBe(400);
    // Signed out, an unknown route looks the same as a protected one.
    expect((await call("GET", "/api/nothing")).status).toBe(401);
    const cookie = cookieFrom(await call("POST", "/api/sign-in", { email: "nina@taper.example", password: PW }));
    expect((await call("GET", "/api/nothing", undefined, { cookie })).status).toBe(404);
  });
});
