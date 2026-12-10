// A login's ledger roles follow its Desk role: an active partner or owner may
// change customers and suppliers in the ledger; a member, a viewer, or anyone
// demoted or disabled holds nothing there.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskCustomers, createApi, ensureDeskApp, ensurePerson, ledgerRolesFor, syncAllPeople, type DeskUser } from "../src";

const PW = "correct horse battery";

describe("ledger roles for a Desk role", () => {
  it("gives customers and suppliers to active partners and owners only", () => {
    expect(ledgerRolesFor({ id: "x", name: "x", kind: "staff", role: "owner", status: "active" })).toEqual(["manage_parties", "manage_rates", "close_periods"]);
    expect(ledgerRolesFor({ id: "x", name: "x", kind: "staff", role: "partner" })).toEqual(["manage_parties", "manage_rates", "close_periods"]);
    expect(ledgerRolesFor({ id: "x", name: "x", kind: "staff", role: "member" })).toEqual([]);
    expect(ledgerRolesFor({ id: "x", name: "x", kind: "staff", role: "viewer" })).toEqual([]);
    expect(ledgerRolesFor({ id: "x", name: "x", kind: "staff", role: "partner", status: "disabled" })).toEqual([]);
    expect(ledgerRolesFor({ id: "x", name: "x", kind: "client", role: "client_admin" })).toEqual([]);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk ledger roles", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser;
  const link = () => ({ store: org.store, commands: org.commands });
  const roles = async (id: string) => (await org.store.setup()).principal(id)?.roles ?? null;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("makes a member's ledger person with no roles and a partner's with customers", async () => {
    await ensurePerson(link(), sam);
    await ensurePerson(link(), priya);
    expect(await roles(sam.id)).toEqual([]);
    expect(await roles(priya.id)).toEqual(["manage_parties", "manage_rates", "close_periods"]);
  });

  it("takes the role away when Access demotes or disables a partner, and gives it back", async () => {
    const api = createApi(auth, { secureCookies: false }, { ledger: link() });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "mike@taper.example", password: PW } });
    const cookie = String(si.headers["set-cookie"]).split(";")[0]!;
    const post = (path: string, body: unknown) => api({ method: "POST", path, headers: { ...h, cookie }, body });
    expect((await post(`/api/access/users/${priya.id}/role`, { role: "member" })).status).toBe(200);
    expect(await roles(priya.id)).toEqual([]);
    expect((await post(`/api/access/users/${priya.id}/role`, { role: "partner" })).status).toBe(200);
    expect(await roles(priya.id)).toEqual(["manage_parties", "manage_rates", "close_periods"]);
    expect((await post(`/api/access/users/${priya.id}/status`, { status: "disabled" })).status).toBe(200);
    expect(await roles(priya.id)).toEqual([]);
    expect((await post(`/api/access/users/${priya.id}/status`, { status: "active" })).status).toBe(200);
    expect(await roles(priya.id)).toEqual(["manage_parties", "manage_rates", "close_periods"]);
  });

  it("means a demoted login's ledger person can't change customers even outside Desk", async () => {
    await auth.setRole(priya.id, "member", owner, owner.id);
    expect(await syncAllPeople(link(), db.pool, org.orgId)).toBe(1);
    expect(await syncAllPeople(link(), db.pool, org.orgId)).toBe(0);
    const r = await org.commands.execute({
      key: `direct-${randomUUID()}`, principalId: priya.id,
      command: { type: "party.create", party: { id: randomUUID(), name: "Sneaky", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    expect(r.status).toBe("refused");
    // Promoted again, the first write through Desk puts the role back.
    await auth.setRole(priya.id, "partner", owner, owner.id);
    const promoted = { ...priya, role: "partner" as const };
    const made = await new DeskCustomers(db.pool, org.orgId, link()).create(promoted, { id: randomUUID(), name: "Initech" });
    expect(made.name).toBe("Initech");
    expect(await roles(priya.id)).toEqual(["manage_parties", "manage_rates", "close_periods"]);
  });
});
