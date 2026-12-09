// The Customers screens' data: team-only, with counts of contacts and logins.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskCustomers, createApi, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String(e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk customers", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let customers: DeskCustomers;
  let acme: string, globex: string, supplier: string, archived: string;
  let owner: DeskUser, viewer: DeskUser, jo: DeskUser;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    customers = new DeskCustomers(db.pool, org.orgId);
    acme = randomUUID(); globex = randomUUID(); supplier = randomUUID(); archived = randomUUID();
    const engine = org.commands;
    let n = 0;
    const run = async (command: Parameters<typeof engine.execute>[0]["command"]) => {
      const r = await engine.execute({ key: `cust-${n++}`, principalId: org.ids.michael!, command });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    };
    const jo1 = randomUUID(), ad1 = randomUUID(), ad2 = randomUUID();
    await run({ type: "party.create", party: {
      id: acme, name: "Acme Corp", email: "billing@acme.example", taxId: "12-3456789",
      roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 45 }],
      contacts: [{ id: jo1, name: "Jo Park", email: "jo@acme.example", phone: "+1 918 555 0100", roles: ["primary", "billing"] }],
      addresses: [
        { id: ad1, kind: "billing", lines: ["1 Main St"], city: "Tulsa", region: "OK", postalCode: "74103", country: "US", isDefault: true },
        { id: ad2, kind: "shipping", label: "Dock", lines: ["9 Port Rd"], city: "Houston", region: "TX", postalCode: "77002", country: "US", isDefault: true },
      ],
    } });
    await run({ type: "party.create", party: { id: globex, name: "Globex", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } });
    await run({ type: "party.create", party: { id: archived, name: "Zed Gone", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } });
    await db.owner.query("update party set archived = true where id = $1", [archived]);
    // A supplier is not a customer.
    await db.owner.query("insert into party (id, org_id, name) values ($1, $2, 'Supplier Co')", [supplier, org.orgId]);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    viewer = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    await auth.createUser({ email: "ann@acme.example", name: "Ann", role: "client_user", partyId: acme, password: PW }, jo);
    await auth.setStatus((await auth.listUsers(owner)).find((u) => u.email === "ann@acme.example")!.id, "disabled", owner, owner.id);
  });
  afterAll(async () => { await db.drop(); });

  it("lists customers with contact and login counts, leaving out suppliers and archived ones", async () => {
    const list = await customers.list(owner);
    expect(list.map((c) => c.name)).toEqual(["Acme Corp", "Globex"]);
    expect(list[0]).toMatchObject({ id: acme, contacts: 1, logins: 2, activeLogins: 1, termsDays: 45 });
    expect(list[1]).toMatchObject({ id: globex, contacts: 0, logins: 0, activeLogins: 0 });
  });

  it("shows one customer's contacts and addresses in order", async () => {
    const c = await customers.get(acme, owner);
    expect(c.taxId).toBe("12-3456789");
    expect(c.contactList).toEqual([{ id: expect.any(String), name: "Jo Park", email: "jo@acme.example", phone: "+1 918 555 0100", roles: ["primary", "billing"] }]);
    expect(c.addresses.map((a) => [a.kind, a.city, a.isDefault])).toEqual([["billing", "Tulsa", true], ["shipping", "Houston", true]]);
  });

  it("lets any team role see customers, and no client login", async () => {
    expect((await customers.list(viewer)).length).toBe(2);
    expect(await code(customers.list(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(customers.get(acme, jo))).toBe("ROLE_NOT_ALLOWED");
  });

  it("says not found for an unknown, archived, supplier or other organization's customer", async () => {
    for (const id of [randomUUID(), archived, supplier]) expect(await code(customers.get(id, owner))).toBe("NOT_FOUND");
    const other = await newOrg(db.pool);
    expect(await code(new DeskCustomers(db.pool, other.orgId).get(acme, owner))).toBe("NOT_FOUND");
    expect(await new DeskCustomers(db.pool, other.orgId).list(owner)).toEqual([]);
  });

  it("serves them through the API, to the team only", async () => {
    const api = createApi(auth, { secureCookies: false }, { customers });
    const send = (cookie: string | undefined, path: string) => api({ method: "GET", path, body: undefined, headers: { host: "x", ...(cookie ? { cookie } : {}) } });
    const login = async (email: string) => {
      const r = await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } });
      return (r.headers["set-cookie"] ?? "").split(";")[0]!;
    };
    expect((await send(undefined, "/api/customers")).status).toBe(401);
    const team = await login("val@taper.example");
    const list = await send(team, "/api/customers");
    expect(list.status).toBe(200);
    expect((list.body as { customers: unknown[] }).customers).toHaveLength(2);
    expect((await send(team, `/api/customers/${acme}`)).status).toBe(200);
    expect((await send(team, `/api/customers/${randomUUID()}`)).status).toBe(404);
    const client = await login("jo@acme.example");
    expect((await send(client, "/api/customers")).status).toBe(403);
    expect((await send(client, `/api/customers/${acme}`)).status).toBe(403);
  });
});
