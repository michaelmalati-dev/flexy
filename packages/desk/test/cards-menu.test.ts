// B4 slice 0: what every suggestion card shares (dismiss until the data
// changes, per person, team only) and the menu's workspace line and counts.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskCards, DeskCrm, DeskExpenses, DeskIdeas, DeskMenu, DeskTickets,
  createApi, ensureBooks, ensureDeskApp, fingerprintOf, type DeskUser,
} from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("fingerprintOf", () => {
  it("is the same for the same data, whatever the order of its keys", () => {
    const a = fingerprintOf({ bill: "b1", amount: 240000, lines: [{ a: 1, b: 2 }] });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintOf({ lines: [{ b: 2, a: 1 }], amount: 240000, bill: "b1" })).toBe(a);
  });

  it("changes when the data behind the card changes", () => {
    const a = fingerprintOf({ bill: "b1", amount: 240000 });
    expect(fingerprintOf({ bill: "b1", amount: 240001 })).not.toBe(a);
    expect(fingerprintOf({ bill: "b1", amount: 240000, extra: null })).not.toBe(a);
    expect(fingerprintOf([1, 2])).not.toBe(fingerprintOf([2, 1]));
    // A key that is left out and one that is undefined are the same data.
    expect(fingerprintOf({ bill: "b1", amount: 240000, extra: undefined })).toBe(a);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk suggestion cards and menu (B4 slice 0)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let cards: DeskCards;
  let menu: DeskMenu;
  let tickets: DeskTickets, crm: DeskCrm, ideas: DeskIdeas, bills: DeskBills, expenses: DeskExpenses;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });
  const card = (key: string, data: unknown) => ({ key, fingerprint: fingerprintOf(data), title: key });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    cards = new DeskCards(db.pool, org.orgId);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    crm = new DeskCrm(db.pool, org.orgId, () => clock);
    ideas = new DeskIdeas(db.pool, org.orgId, () => clock);
    bills = new DeskBills(db.pool, org.orgId, link(), () => clock);
    expenses = new DeskExpenses(db.pool, org.orgId, link(), () => clock);
    menu = new DeskMenu(db.pool, org.orgId, { tickets, crm, ideas, bills, expenses });
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    const acme = randomUUID();
    const r = await org.commands.execute({ key: "c-acme", principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("hides a dismissed card for that person only, until the data behind it changes", async () => {
    const dup = card("duplicate-bill:b1", { bill: "b1", amount: 240000 });
    const late = card("late-project:p1", { project: "p1", forecast: "2027-02-02" });
    expect(await cards.visible(sam, [dup, late])).toEqual([dup, late]);

    await cards.dismiss(sam, { key: dup.key, fingerprint: dup.fingerprint });
    expect(await cards.visible(sam, [dup, late])).toEqual([late]);
    // Someone else still sees it.
    expect(await cards.visible(priya, [dup, late])).toEqual([dup, late]);

    // The data behind it changes: it comes back.
    const changed = card("duplicate-bill:b1", { bill: "b1", amount: 240100 });
    expect(await cards.visible(sam, [changed])).toEqual([changed]);
    // Dismissed again, it hides again; the old fingerprint no longer hides anything.
    await cards.dismiss(sam, { key: changed.key, fingerprint: changed.fingerprint });
    expect(await cards.visible(sam, [changed])).toEqual([]);
    expect(await cards.visible(sam, [dup])).toEqual([dup]);
    // Dismissing twice is harmless.
    await cards.dismiss(sam, { key: changed.key, fingerprint: changed.fingerprint });
    expect(await cards.visible(sam, [changed, late])).toEqual([late]);
    expect(await cards.visible(sam, [])).toEqual([]);
  });

  it("refuses a malformed key or fingerprint", async () => {
    const fp = fingerprintOf({ a: 1 });
    for (const key of ["", "Upper:case", "space key", "-starts-with-dash", "x".repeat(121), 42, null, undefined]) {
      expect(await code(cards.dismiss(sam, { key, fingerprint: fp }))).toBe("BAD_INPUT");
    }
    for (const fingerprint of ["", "abc", "Z".repeat(64), fp.toUpperCase(), `${fp}0`, 7, null]) {
      expect(await code(cards.dismiss(sam, { key: "ok:1", fingerprint }))).toBe("BAD_INPUT");
    }
  });

  it("never shows a client login a card, in the code or the database", async () => {
    const c = card("quiet-deal:d1", { d: 1 });
    expect(await code(cards.visible(jo, [c]))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(cards.dismiss(jo, { key: c.key, fingerprint: c.fingerprint }))).toBe("ROLE_NOT_ALLOWED");
    const clientSees = await appTransaction(db.pool, org.orgId, async (tx) => {
      await tx.query("select set_config('app.desk_scope', $1, true)", [jo.partyId]);
      return Number((await tx.query("select count(*) as n from desk_card_dismissal")).rows[0]!.n);
    }, { readOnly: true });
    expect(clientSees).toBe(0);
    await expect(appTransaction(db.pool, org.orgId, async (tx) => {
      await tx.query("select set_config('app.desk_scope', $1, true)", [jo.partyId]);
      await tx.query("insert into desk_card_dismissal (org_id, user_id, card_key, fingerprint) values ($1, $2, 'x:1', $3)", [org.orgId, jo.id, c.fingerprint]);
    })).rejects.toThrow();
    const staffSees = await appTransaction(db.pool, org.orgId, async (tx) => {
      await tx.query("select set_config('app.desk_scope', 'staff', true)");
      return Number((await tx.query("select count(*) as n from desk_card_dismissal")).rows[0]!.n);
    }, { readOnly: true });
    expect(staffSees).toBeGreaterThan(0);
  });

  it("keeps each organization's dismissals to itself", async () => {
    const other = await newOrg(db.pool);
    const seen = await appTransaction(db.pool, other.orgId, async (tx) => {
      await tx.query("select set_config('app.desk_scope', 'staff', true)");
      return Number((await tx.query("select count(*) as n from desk_card_dismissal")).rows[0]!.n);
    }, { readOnly: true });
    expect(seen).toBe(0);
  });

  it("gives the menu the number of active team logins, and a client nothing", async () => {
    expect((await menu.facts(owner)).people).toBe(4);
    await auth.setStatus(val.id, "disabled", owner, owner.id);
    expect((await menu.facts(owner)).people).toBe(3);
    await auth.setStatus(val.id, "active", owner, owner.id);
    expect(await menu.facts(jo)).toEqual({ people: null, counts: {} });
  });

  it("gives no books counts until the books are set up, and no error", async () => {
    const f = await menu.facts(owner);
    expect(f.counts.bills).toBeUndefined();
    expect(f.counts.expenses).toBeUndefined();
    expect(f.counts.tickets).toBe(0);
    expect(f.counts.ideas).toBe(0);
    expect(f.counts.leads).toBe(0);
  });

  it("counts what each screen counts: new leads, open tickets, ideas to decide, bills and expenses to approve", async () => {
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    await tickets.create(jo, { id: randomUUID(), subject: "Blank PDF", body: "Hello" });
    await tickets.create(jo, { id: randomUUID(), subject: "Second approver", body: "Hello" });
    await crm.create(sam, { id: randomUUID(), company: "Prairie Bakery", source: "Web form", users: 3, plan: "Starter", monthlyCents: 30000 });
    await ideas.create(sam, { id: randomUUID(), title: "Approve bills from a phone", problem: "Owners are in the field.", build: "Approve on a phone.", doneWhen: "A day clears on a phone.", reach: 5, impact: 4, sure: 4, weeks: 2 });
    const expense = Object.fromEntries((await new DeskBooks(db.pool, org.orgId, link()).accounts(val)).expense.map((a) => [a.name, a.id]));
    const dev = (await bills.addSupplier(owner, { id: randomUUID(), name: "Developer 2 contracting" })).id;
    await bills.enter(sam, { id: randomUUID(), supplierId: dev, reference: "D2-1", billDate: "2026-12-01", dueOn: "2026-12-22", lines: [{ accountId: expense["Contract developers"], description: "Engineering", quantity: "80", unitPrice: "30.00" }] });

    const f = await menu.facts(owner);
    expect(f.counts).toEqual({
      leads: 1,
      tickets: (await tickets.list(owner, { view: "open" })).length,
      ideas: (await ideas.list(owner, { status: "needs_decision" })).length,
      bills: (await bills.list(owner)).needsApprovalCount,
      expenses: (await expenses.list(owner)).waitingCount,
    });
    expect(f.counts).toMatchObject({ tickets: 2, ideas: 1, bills: 1, expenses: 0 });
    // A viewer may see every one of those screens, so gets the same counts.
    expect((await menu.facts(val)).counts).toEqual(f.counts);
  });

  it("serves the menu and dismissals over the API to the team only", async () => {
    const api = createApi(auth, { secureCookies: false }, { cards, menu });
    const session = async (email: string) => {
      const login = await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } });
      expect(login.status).toBe(200);
      const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
      return {
        get: (path: string) => api({ method: "GET", path, body: undefined, headers: { host: "x", cookie } }),
        post: (path: string, body: Record<string, unknown>) => api({ method: "POST", path, body, headers: { host: "x", cookie, "content-type": "application/json" } }),
      };
    };
    const signedOut = await api({ method: "GET", path: "/api/menu", body: undefined, headers: { host: "x" } });
    expect(signedOut.status).toBe(401);

    const fp = fingerprintOf({ api: 1 });
    const member = await session("sam@taper.example");
    const m = await member.get("/api/menu");
    expect(m.status).toBe(200);
    expect((m.body as { people: number }).people).toBe(4);
    expect((await member.post("/api/cards/dismiss", { key: "api:1", fingerprint: fp })).status).toBe(200);
    expect((await member.post("/api/cards/dismiss", { key: "API 1", fingerprint: fp })).status).toBe(400);
    expect((await member.post("/api/cards/dismiss", {})).status).toBe(400);
    expect(await cards.visible(sam, [{ key: "api:1", fingerprint: fp }])).toEqual([]);

    const client = await session("jo@acme.example");
    expect((await client.get("/api/menu")).body).toEqual({ people: null, counts: {} });
    expect((await client.post("/api/cards/dismiss", { key: "api:1", fingerprint: fp })).status).toBe(403);
  });
});
