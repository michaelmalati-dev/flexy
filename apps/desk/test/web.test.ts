import { describe, expect, it } from "vitest";
import type { ApiRequest } from "@flexy/desk";
import { createDeskFunction } from "../server/function";
import { MAX_BODY_BYTES, toWebHandler } from "../server/web";

const seen: ApiRequest[] = [];
const handler = toWebHandler(async (r) => {
  seen.push(r);
  return { status: 201, headers: { "set-cookie": "desk_session=abc; HttpOnly", "cache-control": "no-store" }, body: { ok: true } };
});
const post = (body: string, headers: Record<string, string> = {}) =>
  new Request("https://desk.example/api/time/entries?x=1", { method: "POST", body, headers: { "content-type": "application/json", ...headers } });

describe("the web adapter", () => {
  it("passes method, path, query, headers and parsed JSON through, and the answer back out", async () => {
    seen.length = 0;
    const res = await handler(post('{"a":1}', { cookie: "desk_session=t" }));
    expect(res.status).toBe(201);
    expect(res.headers.get("set-cookie")).toBe("desk_session=abc; HttpOnly");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({ ok: true });
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/time/entries", query: { x: "1" }, body: { a: 1 } });
    expect(seen[0]!.headers.cookie).toBe("desk_session=t");
    expect(seen[0]!.headers.host).toBe("desk.example"); // taken from the URL when none is sent
  });

  it("sends a GET with no body", async () => {
    seen.length = 0;
    await handler(new Request("https://desk.example/api/me"));
    expect(seen[0]).toMatchObject({ method: "GET", path: "/api/me", body: undefined });
  });

  it("refuses bad JSON and oversized bodies without calling the API", async () => {
    seen.length = 0;
    expect((await handler(post("{nope"))).status).toBe(400);
    expect((await handler(post("x".repeat(MAX_BODY_BYTES + 1)))).status).toBe(413);
    expect((await handler(post("{}", { "content-length": String(MAX_BODY_BYTES + 1) }))).status).toBe(413);
    expect(seen).toEqual([]);
  });

  it("takes a 500-row lead import of ordinary size, and says why when a body is too big (QA M11)", async () => {
    seen.length = 0;
    const rows = Array.from({ length: 500 }, (_, i) => ({ company: `Company ${i} Holdings, Incorporated`, contact: "Someone Name", email: `someone${i}@company${i}.example`, stage: "lead", value: "12000", notes: "x".repeat(150) }));
    const big = JSON.stringify({ id: "r", rows });
    expect(big.length).toBeGreaterThan(MAX_BODY_BYTES);
    const ok = await handler(new Request("https://desk.example/api/deals/import", { method: "POST", body: big, headers: { "content-type": "application/json" } }));
    expect(ok.status).toBe(201);
    const tooBig = await handler(post("x".repeat(MAX_BODY_BYTES + 1)));
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toMatchObject({ error: "TOO_LARGE" });
  });

  it("answers 500 without details when the API throws", async () => {
    const res = await toWebHandler(async () => { throw new Error("secret detail"); })(new Request("https://desk.example/api/me"));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toMatch(/secret/);
  });
});

describe("the Netlify function", () => {
  it("says it isn't set up until the database login and organization are configured", async () => {
    for (const env of [{}, { DESK_DATABASE_URL: "postgres://x" }, { DESK_ORG_ID: "o" }]) {
      const res = await createDeskFunction(env)(new Request("https://desk.example/api/me"));
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "NOT_CONFIGURED" });
    }
  });
  it("says so when the time zone setting isn't one it knows", async () => {
    const res = await createDeskFunction({ DESK_DATABASE_URL: "postgres://x", DESK_ORG_ID: "o", DESK_TIME_ZONE: "Tulsa" })(new Request("https://desk.example/api/me"));
    expect(res.status).toBe(503);
    expect((await res.json() as { message: string }).message).toMatch(/DESK_TIME_ZONE "Tulsa"/);
  });
});
