// Change request B1: an hourly rate per client. No rate uses the default; a
// changed rate applies only to time logged from then on; hours already logged
// keep the rate they had; members can't change a rate; a client login never
// sees one, in the code, over the API or in the database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskCustomers, DeskSettings, DeskTime, createApi, valueOf, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("valueOf", () => {
  it("values minutes at an hourly rate to the nearest cent", () => {
    expect(valueOf(150, 14000)).toBe(35000); // 2.5 h at $140 is $350
    expect(valueOf(1, 12000)).toBe(200);
    expect(valueOf(7, 12500)).toBe(1458); // 1,458.33 rounds down
    expect(valueOf(1, 3)).toBe(0); // 0.05 rounds to nothing
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk client rates (B1)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let time: DeskTime;
  let customers: DeskCustomers;
  let settings: DeskSettings;
  let acme: string, globex: string, initech: string;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let now = new Date("2026-12-09T15:00:00Z"); // Wednesday morning in Tulsa
  const at = (iso: string) => { now = new Date(iso); };

  async function customer(name: string): Promise<string> {
    const id = randomUUID();
    const r = await org.commands.execute({
      key: `c-${id}`, principalId: org.ids.michael!,
      command: { type: "party.create", party: { id, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    return id;
  }
  const log = (workDate: string, minutes: number, partyId: string | null) => time.addEntry(sam, { id: randomUUID(), workDate, minutes, partyId });
  const setRate = (by: DeskUser, id: string, cents: unknown, requestId: unknown = randomUUID()) => customers.setRate(by, id, { cents, requestId });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    time = new DeskTime(db.pool, org.orgId, () => now);
    customers = new DeskCustomers(db.pool, org.orgId, undefined, () => now);
    settings = new DeskSettings(db.pool, org.orgId, () => now);
    acme = await customer("Acme Corp");
    globex = await customer("Globex");
    initech = await customer("Initech");
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("uses the $120 default for a customer without a rate", async () => {
    const e = await log("2026-12-08", 150, acme);
    expect(e.clientRateCents).toBe(12000);
    expect(e.valueMinor).toBe(30000);
    const internal = await log("2026-12-08", 60, null);
    expect(internal.clientRateCents).toBeNull();
    expect(internal.valueMinor).toBeNull();
    const list = await customers.list(owner);
    expect(list.find((c) => c.id === acme)!.hourlyRate).toEqual({ cents: 12000, isDefault: true });
    const d = await customers.get(acme, owner);
    expect(d.rate).toMatchObject({ cents: 12000, isDefault: true, from: null, setByName: null, costCents: 9000, canChange: true, history: [] });
    expect((await settings.get(owner)).defaultClientRate.cents).toBe(12000);
  });

  it("applies a changed rate only to time logged from then on, and old hours keep the old rate", async () => {
    const before = await log("2026-12-07", 60, acme);
    at("2026-12-09T18:00:00Z");
    const d = await setRate(owner, acme, 14000);
    expect(d.rate).toMatchObject({ cents: 14000, isDefault: false, from: "2026-12-09", setByName: "Mike" });
    expect(d.rate.history.map((h) => h.cents)).toEqual([14000]);
    expect(d.hourlyRate).toEqual({ cents: 14000, isDefault: false });

    // Logged afterwards, even for an earlier day: the new rate.
    at("2026-12-09T19:00:00Z");
    const after = await log("2026-12-07", 150, acme);
    expect(after.clientRateCents).toBe(14000);
    expect(after.valueMinor).toBe(35000); // 2.5 h at $140

    // Logged before: still $120, also after an edit.
    const week = await time.week(sam, "2026-12-07");
    expect(week.entries.find((x) => x.id === before.id)!.clientRateCents).toBe(12000);
    const edited = await time.updateEntry(sam, before.id, { workDate: "2026-12-08", minutes: 90, partyId: acme });
    expect(edited.clientRateCents).toBe(12000);
    expect(edited.valueMinor).toBe(18000);

    // A later change leaves both earlier entries alone.
    at("2026-12-10T15:00:00Z");
    await setRate(priya, acme, 15000);
    const again = await time.week(sam, "2026-12-07");
    expect(again.entries.find((x) => x.id === after.id)!.clientRateCents).toBe(14000);
    expect(again.entries.find((x) => x.id === before.id)!.clientRateCents).toBe(12000);
    expect((await customers.get(acme, owner)).rate).toMatchObject({ cents: 15000, setByName: "Priya", from: "2026-12-10" });
  });

  it("changing the default reprices nothing already logged and leaves own rates alone", async () => {
    at("2026-12-10T16:00:00Z");
    const old = await log("2026-12-09", 60, globex);
    expect(old.clientRateCents).toBe(12000);
    at("2026-12-10T17:00:00Z");
    const s = await settings.setDefaultClientRate(owner, { cents: 13000, requestId: randomUUID() });
    expect(s.defaultClientRate).toMatchObject({ cents: 13000, isDefault: true, setByName: "Mike" });
    at("2026-12-10T18:00:00Z");
    const fresh = await log("2026-12-10", 60, globex);
    expect(fresh.clientRateCents).toBe(13000);
    expect((await log("2026-12-10", 60, acme)).clientRateCents).toBe(15000);
    const week = await time.week(sam, "2026-12-07");
    expect(week.entries.find((x) => x.id === old.id)!.clientRateCents).toBe(12000);
    const list = await customers.list(owner);
    expect(list.find((c) => c.id === globex)!.hourlyRate).toEqual({ cents: 13000, isDefault: true });
    expect(list.find((c) => c.id === acme)!.hourlyRate).toEqual({ cents: 15000, isDefault: false });
  });

  it("keeps the later of two changes made at the same moment", async () => {
    at("2026-12-10T19:00:00Z");
    await setRate(owner, initech, 12500);
    await setRate(owner, initech, 12600);
    expect((await customers.get(initech, owner)).rate.cents).toBe(12600);
    expect((await log("2026-12-10", 30, initech)).clientRateCents).toBe(12600);
  });

  it("values client hours at their rates in the time report", async () => {
    const r = await time.report(owner, { from: "2026-12-01", to: "2026-12-13" });
    const ch = r.clientHours;
    // Acme 150 + 90 min at $120, 150 at $140, 60 at $150; Initech 30 at $126; Globex 60 at $120 and 60 at $130.
    expect(ch.rows.map((x) => x.label)).toEqual(["Acme Corp", "Initech", "Globex"]);
    expect(ch.rows[0]).toMatchObject({ minutes: 450, rates: [12000, 14000, 15000], valueMinor: 30000 + 18000 + 35000 + 15000, isDefault: false });
    expect(ch.rows[1]).toMatchObject({ minutes: 30, rates: [12600], valueMinor: 6300, isDefault: false });
    expect(ch.rows[2]).toMatchObject({ minutes: 120, rates: [12000, 13000], valueMinor: 25000, isDefault: true });
    expect(ch.minutes).toBe(600);
    expect(ch.valueMinor).toBe(98000 + 6300 + 25000);
    expect(ch.costMinor).toBe(90000);
    expect(ch.aboveCostMinor).toBe(129300 - 90000);
    expect(ch.costRateCents).toBe(9000);
    // Internal time isn't client time.
    expect(r.minutes).toBe(660);
  });

  it("folds customers on the default into one row once there are two or more", async () => {
    const umbrella = await customer("Umbrella");
    at("2026-12-11T15:00:00Z");
    await log("2026-12-11", 60, umbrella);
    const ch = (await time.report(owner, { from: "2026-12-01", to: "2026-12-13" })).clientHours;
    const other = ch.rows.at(-1)!;
    expect(other).toMatchObject({ key: "default", label: "Other customers", minutes: 180, isDefault: true, rates: [12000, 13000] });
  });

  it("offers the rate history on the entry form's choices", async () => {
    const c = await time.choices(sam);
    expect(c.customers.find((x) => x.id === acme)!.rates.map((r) => r.cents)).toEqual([14000, 15000]);
    expect(c.customers.find((x) => x.id === globex)!.rates).toEqual([]);
    expect(c.defaultRates.map((r) => r.cents)).toEqual([13000]);
    expect(c.baseRateCents).toBe(12000);
    expect(c.costRateCents).toBe(9000);
  });

  it("lets only partners and owners change a rate", async () => {
    for (const who of [sam, val, jo]) {
      expect(await code(setRate(who, acme, 20000))).toBe("ROLE_NOT_ALLOWED");
      expect(await code(settings.setDefaultClientRate(who, { cents: 20000, requestId: randomUUID() }))).toBe("ROLE_NOT_ALLOWED");
    }
    expect((await customers.get(acme, sam)).rate).toMatchObject({ cents: 15000, canChange: false });
  });

  it("checks the amount and makes a retry a no-op", async () => {
    for (const bad of [0, -100, 12.5, 100_001, "140", null]) expect(await code(setRate(owner, initech, bad))).toBe("BAD_INPUT");
    expect(await code(setRate(owner, initech, 13000, "nope"))).toBe("BAD_INPUT");
    expect(await code(setRate(owner, randomUUID(), 13000))).toBe("NOT_FOUND");
    const key = randomUUID();
    await setRate(owner, initech, 13100, key);
    const d = await setRate(owner, initech, 13100, key);
    expect(d.rate.history.filter((h) => h.cents === 13100)).toHaveLength(1);
    expect(await code(setRate(owner, initech, 13200, key))).toBe("BAD_INPUT");
  });

  it("never lets a rate change once set", async () => {
    const staffQuery = (sql: string) => appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query(sql);
    });
    await expect(staffQuery("update desk_client_rate set rate_minor_per_hour = 1")).rejects.toThrow();
    await expect(staffQuery("delete from desk_client_rate")).rejects.toThrow();
    expect((await customers.get(acme, owner)).rate.history).toHaveLength(2);
  });

  it("never shows a client login any rate", async () => {
    expect(await code(customers.get(acme, jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(customers.list(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(time.choices(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(time.report(jo, { from: "2026-12-01", to: "2026-12-13" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(settings.get(jo))).toBe("ROLE_NOT_ALLOWED");
    // The database: a session without the staff scope (a client's) sees no rows and can't add one.
    const seen = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", [acme]);
      return Number((await c.query("select count(*) as n from desk_client_rate")).rows[0]!.n);
    }, { readOnly: true });
    expect(seen).toBe(0);
    await expect(appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", [acme]);
      await c.query(
        "insert into desk_client_rate (id, org_id, party_id, rate_minor_per_hour, currency, effective_from, set_by) values ($1, $2, $3, 1, 'USD', '2026-12-10', $4)",
        [randomUUID(), org.orgId, acme, jo.id]);
    })).rejects.toThrow();
    const staff = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      return Number((await c.query("select count(*) as n from desk_client_rate")).rows[0]!.n);
    }, { readOnly: true });
    expect(staff).toBeGreaterThan(0);
  });

  it("serves rates over the API to the team only", async () => {
    const api = createApi(auth, { secureCookies: false }, { customers, time, settings });
    const session = async (email: string) => {
      const login = await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } });
      expect(login.status).toBe(200);
      const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
      return {
        get: (path: string) => api({ method: "GET", path, body: undefined, headers: { host: "x", cookie } }),
        post: (path: string, body: Record<string, unknown>) => api({ method: "POST", path, body, headers: { host: "x", cookie, "content-type": "application/json" } }),
      };
    };
    const client = await session("jo@acme.example");
    for (const path of [`/api/customers/${acme}`, "/api/customers", "/api/time/choices", "/api/settings"]) {
      const r = await client.get(path);
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.body)).not.toMatch(/rate|cents/i);
    }
    expect((await client.post(`/api/customers/${acme}/rate`, { cents: 1, requestId: randomUUID() })).status).toBe(403);

    const member = await session("sam@taper.example");
    expect((await member.post(`/api/customers/${acme}/rate`, { cents: 20000, requestId: randomUUID() })).status).toBe(403);
    expect((await member.post("/api/settings/client-rate", { cents: 20000, requestId: randomUUID() })).status).toBe(403);
    const seen = await member.get(`/api/customers/${acme}`);
    expect(seen.status).toBe(200);
    expect((seen.body as { customer: { rate: { cents: number } } }).customer.rate.cents).toBe(15000);

    const partner = await session("priya@taper.example");
    const r = await partner.post(`/api/customers/${acme}/rate`, { cents: 16000, requestId: randomUUID() });
    expect(r.status).toBe(200);
    expect((r.body as { customer: { rate: { cents: number } } }).customer.rate.cents).toBe(16000);
    expect((await partner.post(`/api/customers/${acme}/rate`, { cents: "lots", requestId: randomUUID() })).status).toBe(400);
  });
});
