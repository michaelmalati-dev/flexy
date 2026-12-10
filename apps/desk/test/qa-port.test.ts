// Fixes ported from branch qa-fixes-dec10 (QA round 1, M12 and the archived-company
// login rule): an impossible date or a value the database can't hold is the
// request's fault (400), not the server's (500); and a login whose company is
// archived can't be switched back on until the customer is restored.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../../packages/db/test/support";
import { DeskAuthError, createApi, ensureBooks, ensureDeskApp, type ApiResponse, type DeskUser } from "@flexy/desk";
import { createServices } from "../server/services";

const PW = "correct horse battery";

describe.skipIf(!DATABASE_URL)("ported round 1 fixes", () => {
  let db: ScratchDatabase;
  let org: Org;
  let api: ReturnType<typeof createApi>;
  let cookie = "";
  let acme: string;
  let auth: ReturnType<typeof createServices>["auth"];
  let owner: DeskUser;

  const call = (method: string, target: string, body?: unknown): Promise<ApiResponse> => {
    const [path, qs] = target.split("?");
    return api({ method, path: path!, query: Object.fromEntries(new URLSearchParams(qs ?? "")), body,
      headers: { host: "desk.example", cookie, ...(method === "GET" ? {} : { "content-type": "application/json" }) } });
  };

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const link = { store: org.store, commands: org.commands };
    await ensureDeskApp(link);
    await ensureBooks(link, db.pool, org.orgId, "2026-12-09");
    const made = createServices(db.pool, org.orgId);
    auth = made.auth;
    api = createApi(auth, { secureCookies: false }, made.services);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    acme = randomUUID();
    const r = await org.commands.execute({ key: `p-${acme}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    const si = await call("POST", "/api/sign-in", { email: "mike@taper.example", password: PW });
    cookie = String(si.headers["set-cookie"]).split(";")[0]!;
  });
  afterAll(async () => { await db.drop(); });

  it("answers 400, not 500, for impossible dates", async () => {
    for (const to of ["2026-02-30", "2026-04-31", "2025-02-29"]) expect((await call("GET", `/api/statements?to=${to}`)).status, to).toBe(400);
    expect((await call("POST", "/api/settings/holidays", { day: "0000-01-01", name: "qa_test_ year zero" })).status).toBe(400);
    expect((await call("POST", "/api/settings/holidays", { day: "2026-02-30", name: "qa_test_ no such day" })).status).toBe(400);
  });

  it("answers 400, not 500, for text the database can't keep", async () => {
    const r = await call("POST", "/api/tickets", { id: randomUUID(), partyId: acme, subject: "qa_test_ nul \u0000 here", body: "x" });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: "BAD_INPUT" });
  });

  it("won't switch a login back on while its company is archived", async () => {
    const jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    await auth.disableUser(jo.id, owner, owner.id);
    await db.owner.query("update party set archived = true where id = $1", [acme]);
    let said = "";
    try { await auth.setStatus(jo.id, "active", owner, owner.id); } catch (e) { said = e instanceof DeskAuthError ? e.code : String(e); }
    expect(said).toBe("BAD_INPUT");
    await db.owner.query("update party set archived = false where id = $1", [acme]);
    await auth.setStatus(jo.id, "active", owner, owner.id);
  });
});
