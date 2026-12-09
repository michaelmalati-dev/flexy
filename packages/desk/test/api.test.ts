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

  it("rejects missing fields and unknown routes", async () => {
    expect((await call("POST", "/api/sign-in", { email: 5 })).status).toBe(400);
    expect((await call("GET", "/api/nothing")).status).toBe(404);
  });
});
