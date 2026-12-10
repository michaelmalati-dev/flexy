// Creating, changing and archiving customers from Desk. Every change is a
// ledger party command run as the person who made it, so these tests look at
// the ledger's own audit trail too.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DESK_APP_NAME, DeskAuth, DeskAuthError, DeskCustomers, ensureDeskApp, createApi, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk customer changes", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let customers: DeskCustomers;
  let unlinked: DeskCustomers;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    unlinked = new DeskCustomers(db.pool, org.orgId, { store: org.store, commands: org.commands });
    customers = unlinked;
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  const newCustomer = (extra: Record<string, unknown> = {}) => ({ id: randomUUID(), name: "Initech", ...extra });

  it("says Desk isn't linked to the ledger until the link is made, and the link is made once", async () => {
    expect(await code(customers.create(priya, newCustomer()))).toBe("NOT_CONFIGURED");
    const app = await ensureDeskApp({ store: org.store, commands: org.commands });
    expect(await ensureDeskApp({ store: org.store, commands: org.commands })).toBe(app);
    const principals = (await org.store.setup()).principals().filter((p) => p.name === DESK_APP_NAME);
    expect(principals).toHaveLength(1);
    expect(principals[0]).toMatchObject({ kind: "app", roles: ["manage_access", "manage_parties"] });
  });

  it("creates a customer through the ledger, as the person who asked", async () => {
    const id = randomUUID();
    const c = await customers.create(priya, {
      id, name: "  Initech  ", email: "ap@initech.example", taxId: "98-7654321", termsDays: 45,
      contacts: [{ name: "Dan Ortiz", email: "dan@initech.example", phone: "+1 555 0101", roles: ["primary", "billing"] }],
      billingAddress: { lines: ["1 Office Way", ""], city: "Austin", region: "TX", postalCode: "78701", country: "us" },
    });
    expect(c).toMatchObject({ id, name: "Initech", email: "ap@initech.example", taxId: "98-7654321", termsDays: 45, version: 1, contacts: 1 });
    expect(c.addresses).toMatchObject([{ kind: "billing", lines: ["1 Office Way"], city: "Austin", country: "US", isDefault: true }]);
    // The ledger knows Priya as a person, and its audit entry names her.
    const setup = await org.store.setup();
    expect(setup.principal(priya.id)).toMatchObject({ kind: "person", name: "Priya", roles: ["manage_parties", "manage_rates", "close_periods"] });
    const { rows } = await db.owner.query("select principal_id, command from audit_log where target_id = $1", [id]);
    expect(rows).toEqual([{ principal_id: priya.id, command: "party.create" }]);
  });

  it("is idempotent on the id, and an id someone else used is refused", async () => {
    const input = newCustomer({ name: "Hooli" });
    await customers.create(priya, input);
    expect((await customers.create(priya, input)).name).toBe("Hooli"); // a retry changes nothing
    expect((await customers.list(priya)).filter((x) => x.name === "Hooli")).toHaveLength(1);
    // A different person using the same id wasn't a retry: the ledger already has that party.
    expect(await code(customers.create(owner, { ...input, name: "Other" }))).toBe("ID_TAKEN");
  });

  it("refuses bad input with the reason", async () => {
    expect(await code(customers.create(priya, newCustomer({ name: "   " })))).toBe("BAD_INPUT");
    expect(await code(customers.create(priya, newCustomer({ id: "nope" })))).toBe("BAD_INPUT");
    expect(await code(customers.create(priya, newCustomer({ termsDays: 9999 })))).toBe("BAD_INPUT");
    expect(await code(customers.create(priya, newCustomer({ termsDays: 1.5 })))).toBe("BAD_INPUT");
    expect(await code(customers.create(priya, newCustomer({ contacts: [{ name: "X", roles: ["boss"] }] })))).toBe("BAD_INPUT");
    expect(await code(customers.create(priya, newCustomer({ contacts: [{ email: "a@b.example" }] })))).toBe("BAD_INPUT");
    expect(await code(customers.create(priya, newCustomer({ billingAddress: { lines: [], city: "Austin" } })))).toBe("BAD_INPUT");
    // The ledger's own checks come through in its words.
    expect(await code(customers.create(priya, newCustomer({ contacts: [{ name: "X", email: "not-an-email" }] })))).toBe("BAD_INPUT");
    expect(await code(customers.create(priya, newCustomer({ billingAddress: { lines: ["1 St"], country: "ZZ" } })))).toBe("BAD_INPUT");
  });

  it("changes a customer from the version it started on, and refuses a stale one", async () => {
    const created = await customers.create(priya, newCustomer({ name: "Umbrella", contacts: [{ name: "Eve", email: "eve@umbrella.example", roles: ["primary"] }], billingAddress: { lines: ["5 Lab Rd"], city: "Tulsa", country: "US" } }));
    const edit = (by: DeskUser, version: number, patch: Record<string, unknown>) =>
      customers.update(by, created.id, { requestId: randomUUID(), expectedVersion: version, ...patch });
    const a = await edit(priya, created.version, { name: "Umbrella Corp", termsDays: 60, taxId: null });
    expect(a).toMatchObject({ name: "Umbrella Corp", termsDays: 60, taxId: null, version: 2 });
    expect(a.contactList).toHaveLength(1); // the contact and the address weren't touched
    expect(a.addresses).toHaveLength(1);
    // Someone else still holding version 1 can't overwrite the change.
    expect(await code(edit(owner, created.version, { name: "Mine" }))).toBe("VERSION_STALE");
    // Contacts go whole; a contact kept keeps its id, a new one gets one, one left out is gone.
    const keep = a.contactList[0]!;
    const b = await edit(owner, a.version, { contacts: [{ id: keep.id, name: "Eve Stone", email: keep.email, roles: ["primary"] }, { name: "Fay Kim", roles: ["billing"] }] });
    expect(b.contactList.map((x) => x.name)).toEqual(["Eve Stone", "Fay Kim"]);
    expect(b.contactList[0]!.id).toBe(keep.id);
    const c = await edit(priya, b.version, { contacts: [], billingAddress: null });
    expect(c.contactList).toEqual([]);
    expect(c.addresses).toEqual([]);
    // A retry of the same request id adds no version.
    const rid = randomUUID();
    const first = await customers.update(priya, created.id, { requestId: rid, expectedVersion: c.version, name: "Umbrella Inc" });
    const again = await customers.update(priya, created.id, { requestId: rid, expectedVersion: c.version, name: "Umbrella Inc" });
    expect(again.version).toBe(first.version);
    // Changes leave audit entries that name the person.
    const { rows } = await db.owner.query("select principal_id from audit_log where target_id = $1 and command = 'party.update'", [created.id]);
    // Mike's one successful edit (the contacts) is his; his stale attempt wrote nothing.
    expect(rows.filter((r) => r.principal_id === owner.id)).toHaveLength(1);
    expect(rows.filter((r) => r.principal_id === priya.id).length).toBeGreaterThanOrEqual(3);
  });

  it("leaves shipping addresses alone and needs an existing customer", async () => {
    const id = randomUUID();
    await org.commands.execute({ key: `ship-${id}`, principalId: org.ids.michael!, command: { type: "party.create", party: {
      id, name: "Shipper", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }],
      addresses: [{ id: randomUUID(), kind: "shipping", label: "Dock", lines: ["9 Port Rd"], country: "US", isDefault: true }],
    } } });
    const out = await customers.update(priya, id, { requestId: randomUUID(), expectedVersion: 1, billingAddress: { lines: ["2 Bill St"], country: "US" } });
    expect(out.addresses.map((a) => a.kind).sort()).toEqual(["billing", "shipping"]);
    expect(await code(customers.update(priya, randomUUID(), { requestId: randomUUID(), expectedVersion: 1, name: "X" }))).toBe("NOT_FOUND");
  });

  it("edits the default shipping address and keeps any other shipping address", async () => {
    const id = randomUUID();
    await org.commands.execute({ key: `ship2-${id}`, principalId: org.ids.michael!, command: { type: "party.create", party: {
      id, name: "Two docks", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }],
      addresses: [
        { id: randomUUID(), kind: "shipping", label: "Main dock", lines: ["9 Port Rd"], country: "US", isDefault: true },
        { id: randomUUID(), kind: "shipping", label: "Overflow", lines: ["11 Port Rd"], country: "US", isDefault: false },
      ],
    } } });
    let out = await customers.update(priya, id, { requestId: randomUUID(), expectedVersion: 1, shippingAddress: { lines: ["10 Port Rd"], city: "Tulsa", country: "us" } });
    expect(out.addresses.filter((a) => a.kind === "shipping").map((a) => [a.lines[0], a.isDefault]).sort()).toEqual([["10 Port Rd", true], ["11 Port Rd", false]]);
    out = await customers.update(priya, id, { requestId: randomUUID(), expectedVersion: 2, shippingAddress: null });
    expect(out.addresses.map((a) => a.lines[0])).toEqual(["11 Port Rd"]);
    expect(await code(customers.update(priya, id, { requestId: randomUUID(), expectedVersion: 3, shippingAddress: { lines: [], city: "Tulsa" } }))).toBe("BAD_INPUT");
    const made = await customers.create(priya, newCustomer({ name: "Ships elsewhere", shippingAddress: { lines: ["1 Dock St"], country: "US" } }));
    expect(made.addresses.map((a) => a.kind)).toEqual(["shipping"]);
  });

  it("archives a customer only once its portal logins are disabled", async () => {
    const c = await customers.create(priya, newCustomer({ name: "Soylent" }));
    jo = await auth.createUser({ email: "jo@soylent.example", name: "Jo", role: "client_admin", partyId: c.id, password: PW }, owner);
    const req = () => ({ requestId: randomUUID(), expectedVersion: c.version });
    expect(await code(customers.archive(priya, c.id, req()))).toBe("BAD_INPUT"); // an active login
    await auth.setStatus(jo.id, "disabled", owner, owner.id);
    await customers.archive(priya, c.id, req());
    expect((await customers.list(priya)).some((x) => x.id === c.id)).toBe(false);
    expect(await code(customers.get(c.id, priya))).toBe("NOT_FOUND");
  });

  it("lets only partners and owners change customers, and never a client", async () => {
    for (const who of [sam, val, jo]) {
      expect(await code(customers.create(who, newCustomer()))).toBe("ROLE_NOT_ALLOWED");
    }
    const c = await customers.create(owner, newCustomer({ name: "Gringotts" }));
    for (const who of [sam, val, jo]) {
      expect(await code(customers.update(who, c.id, { requestId: randomUUID(), expectedVersion: c.version, name: "x" }))).toBe("ROLE_NOT_ALLOWED");
      expect(await code(customers.archive(who, c.id, { requestId: randomUUID(), expectedVersion: c.version }))).toBe("ROLE_NOT_ALLOWED");
    }
    // A member never got a ledger identity from trying.
    expect((await org.store.setup()).principal(sam.id)).toBeUndefined();
  });

  it("serves it over the API with the right statuses", async () => {
    const api = createApi(auth, { secureCookies: false }, { customers });
    const signIn = async (email: string) => (await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } })).headers["set-cookie"]!.split(";")[0]!;
    const priyaC = await signIn("priya@taper.example"), samC = await signIn("sam@taper.example");
    const call = (cookie: string, path: string, body: unknown) => api({ method: "POST", path, body, headers: { host: "x", cookie, "content-type": "application/json" } });
    const id = randomUUID();
    expect((await call(samC, "/api/customers", { id, name: "Via API" })).status).toBe(403);
    const made = await call(priyaC, "/api/customers", { id, name: "Via API", termsDays: 14 });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ customer: { name: "Via API", termsDays: 14, version: 1 } });
    expect((await call(priyaC, `/api/customers/${id}`, { requestId: randomUUID(), expectedVersion: 1, name: "Renamed" })).status).toBe(200);
    expect((await call(priyaC, `/api/customers/${id}`, { requestId: randomUUID(), expectedVersion: 1, name: "Stale" })).status).toBe(409);
    expect((await call(priyaC, "/api/customers", { id: "nope", name: "x" })).status).toBe(400);
    expect((await call(priyaC, `/api/customers/${id}/archive`, { requestId: randomUUID(), expectedVersion: 2 })).status).toBe(200);
  });
});
