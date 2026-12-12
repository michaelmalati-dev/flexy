// CRM: Taper's own pipeline. Stages, forecast, quiet deals, closing, and who may change what.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskCrm, DeskCustomers, STAGE_ODDS, createApi, ensureDeskApp, pipelineHistory, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}
const deal = (o: Record<string, unknown> = {}) => ({ id: randomUUID(), company: "Prairie Bakery", contactName: "Dana Whitt", contactEmail: "dana@prairie.example", source: "Web form", industry: "Bakery", users: 3, plan: "Starter", monthlyCents: 30000, ...o });

describe.skipIf(!DATABASE_URL)("Taper Desk CRM", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let crm: DeskCrm;
  let owner: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let acmeId: string;
  let linked: DeskCrm;
  let clock = new Date("2026-12-09T15:00:00Z");

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    crm = new DeskCrm(db.pool, org.orgId, () => clock);
    const acme = randomUUID();
    const r = await org.commands.execute({
      key: "c-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    acmeId = acme;
    const link = { store: org.store, commands: org.commands };
    await ensureDeskApp(link);
    linked = new DeskCrm(db.pool, org.orgId, () => clock, new DeskCustomers(db.pool, org.orgId, link));
  });
  afterAll(async () => { await db.drop(); });

  it("adds a deal as a lead, and a retry adds nothing", async () => {
    const i = deal({ lastContactOn: "2026-12-08", score: 72, scoreNote: "Asked about invoices" });
    const d = await crm.create(sam, i);
    expect(d.stage).toBe("lead");
    expect(d.odds).toBe(STAGE_ODDS.lead);
    expect(d.lastContactOn).toBe("2026-12-08");
    expect(d.quietDays).toBeNull();
    expect((await crm.create(sam, i)).id).toBe(d.id);
    expect(await code(crm.create(owner, i))).toBe("ID_TAKEN");
    const g = await crm.get(val, d.id);
    expect(g.events.map((e) => e.kind)).toEqual(["created"]);
  });

  it("checks the input", async () => {
    for (const bad of [{ company: " " }, { contactEmail: "nope" }, { users: 0 }, { monthlyCents: -1 }, { monthlyCents: 1.5 }, { score: 101 }, { lastContactOn: "tomorrow" }, { ownerId: randomUUID() }, { id: "x" }]) {
      expect(["BAD_INPUT"]).toContain(await code(crm.create(sam, deal(bad))));
    }
  });

  it("moves through the stages with a history, and losing needs a reason", async () => {
    const d = await crm.create(sam, deal({ company: "Tulsa Tile" }));
    expect((await crm.move(sam, d.id, { stage: "demo" })).stage).toBe("demo");
    expect((await crm.move(sam, d.id, { stage: "demo" })).version).toBe(2); // same stage again changes nothing
    expect((await crm.move(sam, d.id, { stage: "proposal", note: "Sent pricing" })).odds).toBe(STAGE_ODDS.proposal);
    expect(await code(crm.move(sam, d.id, { stage: "lost" }))).toBe("BAD_INPUT");
    expect(await code(crm.move(sam, d.id, { stage: "later" }))).toBe("BAD_INPUT");
    const lost = await crm.move(sam, d.id, { stage: "lost", note: "Went with a competitor" });
    expect(lost.stage).toBe("lost");
    expect(lost.lostReason).toBe("Went with a competitor");
    expect(lost.odds).toBeNull();
    const g = await crm.get(sam, d.id);
    expect(g.events.map((e) => `${e.fromStage ?? "-"}>${e.toStage ?? "-"}`)).toEqual(["->lead", "lead>demo", "demo>proposal", "proposal>lost"]);
    // Closed is final.
    expect(await code(crm.move(sam, d.id, { stage: "lead" }))).toBe("DEAL_CLOSED");
    expect(await code(crm.update(sam, d.id, deal()))).toBe("DEAL_CLOSED");
    expect(await code(crm.contact(sam, d.id))).toBe("DEAL_CLOSED");
  });

  it("edits with a version check and sets an owner", async () => {
    const d = await crm.create(sam, deal({ company: "Cedar Law" }));
    const e = await crm.update(sam, d.id, { ...deal({ company: "Cedar Law LLP", ownerId: owner.id }), expectedVersion: d.version });
    expect(e.company).toBe("Cedar Law LLP");
    expect(e.ownerName).toBe("Mike");
    expect(await code(crm.update(sam, d.id, { ...deal(), expectedVersion: d.version }))).toBe("VERSION_STALE");
    expect(await code(crm.update(sam, d.id, { ...deal({ ownerId: jo.id }) }))).toBe("BAD_INPUT"); // a client login can't own a deal
  });

  it("logs contact, and flags a deal quiet after a week", async () => {
    const d = await crm.create(sam, deal({ company: "Pioneer Oilfield", lastContactOn: "2026-11-28" }));
    expect((await crm.move(sam, d.id, { stage: "proposal" })).quietDays).toBe(11);
    const c = await crm.contact(sam, d.id, { note: "Called, left a message" });
    expect(c.lastContactOn).toBe("2026-12-09");
    expect(c.quietDays).toBeNull();
    expect(await code(crm.contact(sam, d.id, { on: "2026-12-20" }))).toBe("BAD_INPUT");
    // An older contact date doesn't move the last contact back.
    expect((await crm.contact(sam, d.id, { on: "2026-12-01" })).lastContactOn).toBe("2026-12-09");
    expect((await crm.get(sam, d.id)).events.filter((e) => e.kind === "contact")).toHaveLength(2);
  });

  it("works out the forecast: open value, odds, win rate and time to close", async () => {
    const fresh = await scratchDatabase();
    try {
      const o2 = await newOrg(fresh.pool);
      const a2 = new DeskAuth(fresh.pool, o2.orgId);
      const own = await a2.createUser({ email: "o@taper.example", name: "O", role: "owner", password: PW }, null);
      const c2 = new DeskCrm(fresh.pool, o2.orgId, () => clock);
      const mk = (company: string, cents: number) => c2.create(own, deal({ company, monthlyCents: cents }));
      const a = await mk("A", 30000), b = await mk("B", 75000), c = await mk("C", 30000), w = await mk("W", 75000), l = await mk("L", 30000);
      await c2.move(own, b.id, { stage: "proposal" }); // 70%
      await c2.move(own, c.id, { stage: "demo" }); // 40%
      void a; // lead, 20%
      clock = new Date("2026-12-15T12:00:00Z");
      await c2.move(own, w.id, { stage: "won" });
      await c2.move(own, l.id, { stage: "lost", note: "No budget" });
      const f = (await c2.pipeline(own)).forecast;
      expect(f.openDeals).toBe(3);
      expect(f.monthlyCents).toBe(135000);
      expect(f.weightedCents).toBe(Math.round(30000 * 0.2 + 75000 * 0.7 + 30000 * 0.4)); // 70500
      expect(f.closedLast90).toBe(2);
      expect(f.winRatePct).toBe(50);
      expect(f.avgDaysToClose).toBe(6);
      expect(f.avgDaysToClosePrev).toBeNull(); // nothing won in the 90 days before
      // The sparklines: eight weekly points ending today, last = today's open count and weighted value.
      expect(f.history.openDeals).toHaveLength(8);
      expect(f.history.openDeals.at(-1)).toBe(3);
      expect(f.history.weightedCents.at(-1)).toBe(f.weightedCents);
      // Closed deals older than 90 days drop out of the rates.
      clock = new Date("2027-04-01T12:00:00Z");
      expect((await c2.pipeline(own)).forecast).toMatchObject({ closedLast90: 0, winRatePct: null, avgDaysToClose: null });
    } finally { await fresh.drop(); clock = new Date("2026-12-09T15:00:00Z"); }
  });

  it("lets the team read, members change, and keeps clients out", async () => {
    expect((await crm.pipeline(val)).deals.length).toBeGreaterThan(0);
    expect(await code(crm.create(val, deal()))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(crm.pipeline(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(crm.get(sam, randomUUID()))).toBe("NOT_FOUND");
  });

  it("holds the rules in the database too", async () => {
    const d = await crm.create(sam, deal({ company: "DB Rules" }));
    const run = (sql: string, params: unknown[]) => appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      return c.query(sql, params);
    }).then(() => "ok", (e: Error) => e.message);
    expect(await run("update desk_deal set stage = 'lost', closed_at = now() where id = $1", [d.id])).toContain("check"); // a loss needs a reason
    expect(await run("update desk_deal_event set note = 'x' where deal_id = $1", [d.id])).toContain("permission denied");
    const lost = await crm.move(sam, d.id, { stage: "lost", note: "No fit" });
    expect(await run("update desk_deal set company = 'Changed' where id = $1", [lost.id])).toContain("DEAL_CLOSED");
    const count = (scope: string | null) => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return Number((await c.query("select count(*) as n from desk_deal")).rows[0]!.n);
    }, { readOnly: true });
    expect(await count("staff")).toBeGreaterThan(0);
    expect(await count(null)).toBe(0);
    expect(await count(jo.partyId ?? "x")).toBe(0);
  });

  it("serves the routes", async () => {
    const api = createApi(auth, { secureCookies: false }, { crm });
    const h = { host: "x", "content-type": "application/json" };
    expect((await api({ method: "GET", path: "/api/deals", headers: h, body: undefined })).status).toBe(401);
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "sam@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const made = await api({ method: "POST", path: "/api/deals", headers: hc, body: deal({ company: "Via API" }) });
    expect(made.status).toBe(200);
    const did = (made.body as { deal: { id: string } }).deal.id;
    expect((await api({ method: "GET", path: `/api/deals/${did}`, headers: hc, body: undefined })).status).toBe(200);
    expect((await api({ method: "POST", path: `/api/deals/${did}/move`, headers: hc, body: { stage: "trial" } })).status).toBe(200);
    expect((await api({ method: "POST", path: `/api/deals/${did}/contact`, headers: hc, body: { note: "Hi" } })).status).toBe(200);
    expect((await api({ method: "POST", path: `/api/deals/${did}/move`, headers: hc, body: { stage: "lost" } })).status).toBe(400);
    expect((await api({ method: "POST", path: `/api/deals/${did}/move`, headers: hc, body: { stage: "won" } })).status).toBe(200);
    expect((await api({ method: "POST", path: `/api/deals/${did}`, headers: hc, body: deal() })).status).toBe(409);
    const body = (await api({ method: "GET", path: "/api/deals", headers: hc, body: undefined })).body as { forecast: { openDeals: number } };
    expect(typeof body.forecast.openDeals).toBe("number");
  });

  it("links a won deal to an existing customer, or adds it as a new one (partners and owners)", async () => {
    // Only a won deal names a customer.
    const a = await linked.create(sam, deal({ company: "Acme Corp" }));
    expect(await code(linked.move(sam, a.id, { stage: "demo", customerId: acmeId }))).toBe("BAD_INPUT");
    const wonA = await linked.move(sam, a.id, { stage: "won", customerId: acmeId });
    expect(wonA).toMatchObject({ stage: "won", customerId: acmeId, customerName: "Acme Corp" });

    // A member can't add a customer; an owner can, and a retry adds no second one.
    const b = await linked.create(sam, deal({ company: "Harbor Dental", contactName: "Lee Park", contactEmail: "lee@harbor.example" }));
    expect(await code(linked.move(sam, b.id, { stage: "won", newCustomer: true }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(linked.move(owner, b.id, { stage: "won", newCustomer: true, customerId: acmeId }))).toBe("BAD_INPUT");
    const wonB = await linked.move(owner, b.id, { stage: "won", newCustomer: true });
    expect(wonB).toMatchObject({ stage: "won", customerId: b.id, customerName: "Harbor Dental" });
    expect((await linked.move(owner, b.id, { stage: "won", newCustomer: true })).customerId).toBe(b.id);
    const party = (await org.store.setup()).party(b.id)!;
    expect(party).toMatchObject({ name: "Harbor Dental", email: "lee@harbor.example" });
    expect(party.roles[0]!.role).toBe("customer");
    expect((party.contacts ?? []).map((c) => c.name)).toEqual(["Lee Park"]);

    // Won without a customer is still allowed; a lost deal never names one.
    const c = await linked.create(sam, deal({ company: "Walk-in" }));
    expect((await linked.move(sam, c.id, { stage: "won" })).customerId).toBeNull();
    const l = await linked.create(sam, deal({ company: "Gone" }));
    expect(await code(linked.move(sam, l.id, { stage: "lost", note: "Price", customerId: acmeId }))).toBe("BAD_INPUT");
    // A customer id that isn't a customer is refused.
    const d = await linked.create(sam, deal({ company: "Ghost" }));
    expect(await code(linked.move(sam, d.id, { stage: "won", customerId: randomUUID() }))).toBe("BAD_INPUT");
  });

  it("lists the team for the owner picker and keeps the owner picked", async () => {
    const p = await crm.pipeline(val);
    expect(p.team.map((t) => t.name)).toEqual(["Mike", "Sam", "Val"]);
    const d = await crm.create(sam, deal({ ownerId: owner.id }));
    expect(d.ownerName).toBe("Mike");
    expect((await crm.update(sam, d.id, { ...deal({ ownerId: sam.id }), expectedVersion: d.version })).ownerName).toBe("Sam");
  });

  it("imports leads all or nothing, skips companies already in the pipeline, and a retry adds nothing", async () => {
    const before = (await crm.pipeline(val)).deals.length;
    const rows = [
      { company: "Import One", contactName: "Ann", contactEmail: "ann@one.example", monthlyCents: 20000, score: 40 },
      { company: "Prairie Bakery" }, // already in the pipeline from the first test
      { company: "Import Two", source: "Trade show", lastContactOn: "2026-12-01" },
    ];
    expect(await code(crm.importLeads(val, { id: randomUUID(), rows }))).toBe("ROLE_NOT_ALLOWED");
    const bad = await crm.importLeads(sam, { id: randomUUID(), rows: [...rows, { company: " " }, { company: "X", contactEmail: "nope" }] }).catch((e: Error) => e.message);
    expect(bad).toMatch(/Row 4: .*Row 5: /);
    expect((await crm.pipeline(val)).deals.length).toBe(before); // nothing added
    expect(await code(crm.importLeads(sam, { id: randomUUID(), rows: [{ company: "Later", lastContactOn: "2026-12-31" }] }))).toBe("BAD_INPUT");
    const req = { id: randomUUID(), rows };
    const r = await crm.importLeads(sam, req);
    expect(r).toEqual({ added: 2, skipped: [{ row: 2, company: "Prairie Bakery", reason: "already in the pipeline" }] });
    expect(await crm.importLeads(sam, req)).toEqual({ added: 0, skipped: [{ row: 2, company: "Prairie Bakery", reason: "already in the pipeline" }] });
    const p = await crm.pipeline(val);
    expect(p.deals.length).toBe(before + 2);
    const one = p.deals.find((d) => d.company === "Import One")!;
    expect(one).toMatchObject({ stage: "lead", source: "Import", contactEmail: "ann@one.example", monthlyCents: 20000, score: 40 });
    expect(p.deals.find((d) => d.company === "Import Two")).toMatchObject({ source: "Trade show", lastContactOn: "2026-12-01" });
    expect((await crm.get(val, one.id)).events[0]).toMatchObject({ kind: "created", note: "Imported", actorName: "Sam" });
    expect(await code(crm.importLeads(sam, { id: randomUUID(), rows: Array.from({ length: 501 }, (_, i) => ({ company: `C${i}` })) }))).toBe("BAD_INPUT");
  });
});


describe("pipelineHistory", () => {
  const D = (iso: string) => `${iso}T12:00:00.000Z`;
  it("counts a deal from when it was added until it closed, at the odds of the stage it was in then", () => {
    const deals = [
      // Added Nov 20 as a lead, moved to proposal Dec 2, won Dec 9.
      { createdAt: D("2026-11-20"), closedAt: D("2026-12-09"), monthlyCents: 10000, steps: [{ at: D("2026-11-20"), stage: "lead" as const }, { at: D("2026-12-02"), stage: "proposal" as const }, { at: D("2026-12-09"), stage: "won" as const }] },
      // Added Dec 5, still a lead.
      { createdAt: D("2026-12-05"), closedAt: null, monthlyCents: 20000, steps: [{ at: D("2026-12-05"), stage: "lead" as const }] },
    ];
    const h = pipelineHistory(deals, "2026-12-10", 4); // weeks ending Nov 19, Nov 26, Dec 3, Dec 10
    expect(h.openDeals).toEqual([0, 1, 1, 1]);
    // Nov 26: lead 20% of 100; Dec 3: proposal 70% of 100; Dec 10: the second deal only, 20% of 200.
    expect(h.weightedCents).toEqual([0, 2000, 7000, 4000]);
  });
});
