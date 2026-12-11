// Overview: the home page is put together from the other services, so these
// tests make a little of everything (tickets, a bill, an idea, a sprint) and
// check that each person sees what is theirs to do, in order, and nothing their
// role would be refused.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskCollections, DeskExpenses, DeskIdeas, DeskOverview, DeskReports, DeskRoadmap, DeskStatements,
  DeskTickets, DeskWork, DeskWorkload, createApi, ensureBooks, ensureDeskApp, sprintPace, type DeskUser,
} from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("sprint pace", () => {
  it("compares points done with an even pace, counting today", () => {
    expect(sprintPace(12, 4, "2026-12-07", "2026-12-18", "2026-12-09")).toBe(1);
    expect(sprintPace(12, 0, "2026-12-07", "2026-12-18", "2026-12-18")).toBe(-12);
    expect(sprintPace(12, 0, "2026-12-07", "2026-12-18", "2026-12-01")).toBe(0);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk overview", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let overview: DeskOverview;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  const clock = new Date("2026-12-09T20:00:00Z"); // 2 pm on Wednesday in Tulsa
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    const now = () => clock, o = org.orgId, p = db.pool;
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    const acme = randomUUID();
    const r = await org.commands.execute({ key: "c-acme", principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);

    // Opened at 9 am Tulsa time. Business hours (8 to 5): the high one's reply was due at 1 pm, an hour ago;
    // the medium one's is due at 5 pm, in three hours.
    const tickets = new DeskTickets(p, o, () => new Date("2026-12-09T15:00:00Z"));
    await tickets.create(jo, { id: randomUUID(), subject: "Invoices won't send", priority: "high", body: "Help" });
    await tickets.create(jo, { id: randomUUID(), subject: "Question about roles", priority: "medium", body: "Hi" });

    const work = new DeskWork(p, o, now);
    const sprint = await work.createSprint(priya, { id: randomUUID(), name: "Sprint 4", startsOn: "2026-12-07", endsOn: "2026-12-18" });
    await work.startSprint(priya, sprint.id);
    const item = (title: string, points: number) => work.create(priya, { id: randomUUID(), title, points, assigneeId: sam.id, sprintId: sprint.id });
    const doing = await item("Ledger export", 3);
    await work.update(sam, doing.id, { status: "in_progress" });
    await item("Bank rules", 5);
    const done = await item("Fix login copy", 4);
    await work.update(sam, done.id, { status: "done" });

    const ideas = new DeskIdeas(p, o, now);
    await ideas.create(sam, { id: randomUUID(), title: "Approve bills from a phone", problem: "Partners travel", reach: 4, impact: 3, sure: 4, weeks: 2 });

    const link_ = link();
    const bills = new DeskBills(p, o, link_, now), expenses = new DeskExpenses(p, o, link_, now), collections = new DeskCollections(p, o, link_, now);
    const books = new DeskBooks(p, o, link_, now);
    const dev = (await bills.addSupplier(priya, { id: randomUUID(), name: "Developer 2" })).id;
    const acct = (await books.accounts(val)).expense[0]!.id;
    await bills.enter(sam, { id: randomUUID(), supplierId: dev, reference: "D2-1", billDate: "2026-12-01", dueOn: "2026-12-22", lines: [{ accountId: acct, description: "Engineering", quantity: "1", unitPrice: "800.00" }] });

    const reports = new DeskReports(p, o, now);
    const statements = new DeskStatements(p, o, link_, now, { bills, expenses, collections });
    overview = new DeskOverview({ work, tickets: new DeskTickets(p, o, now), roadmap: new DeskRoadmap(p, o, now), workload: new DeskWorkload(p, o, now), ideas, reports, bills, expenses, collections, statements }, now);
  });
  afterAll(async () => { await db.drop(); });

  it("gives a member the tickets nobody has, past target first, and their own work, but no approvals or decisions", async () => {
    expect(await code(overview.get(jo))).toBe("ROLE_NOT_ALLOWED");
    const o = await overview.get(sam);
    expect(o.name).toBe("Sam");
    expect(o.todayList.map((x) => [x.kind, x.late])).toEqual([["ticket", true], ["ticket", false], ["work", false]]);
    expect(o.todayList[0]!.title).toMatch(/^Reply to HELP-1, Invoices won't send/);
    expect(o.todayList[0]!.detail).toMatch(/nobody has it yet.*passed 1 hour ago/);
    expect(o.todayList[2]!.title).toBe("Carry on with TD-1, Ledger export");
    expect(o.todayList[2]!.detail).toBe("1 in progress or review, 1 more to do in Sprint 4.");
  });

  it("gives a partner the bill to approve and the idea to decide, in that order after the tickets", async () => {
    const o = await overview.get(priya);
    expect(o.todayList.map((x) => x.kind)).toEqual(["ticket", "ticket", "bills", "idea"]);
    expect(o.todayList[2]).toMatchObject({ title: "Approve a bill", page: "approve-bills" });
    expect(o.todayList[2]!.detail).toMatch(/^\$800\.00, the first due Dec 22\./);
    expect(o.todayList[3]!.title).toBe('Decide on "Approve bills from a phone"');
  });

  it("shows the tiles from the same numbers, and nothing to do for a viewer", async () => {
    const o = await overview.get(val);
    expect(o.todayList).toEqual([]);
    // Each tile carries the series its sparkline draws (B4 slice 6).
    expect(o.cash).toEqual({ cents: 0, changeCents: 0, weekly: [0, 0, 0, 0, 0, 0, 0, 0] });
    expect(o.tickets).toEqual({ open: 2, firstRepliesOnTimePct: 0, perDay: [0, 0, 0, 0, 0, 0, 2] });
    expect(o.sprint).toEqual({ name: "Sprint 4", donePoints: 4, points: 12, endsOn: "2026-12-18", aheadBy: 1, doneByDay: [0, 0, 4] });
    expect(o.slipping).toEqual([]);
    expect(o.overloaded).toEqual([]);
  });

  it("serves the overview over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { overview });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "val@taper.example", password: PW } });
    const cookie = String(si.headers["set-cookie"]).split(";")[0]!;
    const r = await api({ method: "GET", path: "/api/overview", headers: { ...h, cookie }, body: undefined });
    expect(r.status).toBe(200);
    expect((r.body as { name: string }).name).toBe("Val");
  });
});
