// Reports: delivery, support and money over a window of days, against the same
// number of days just before. Work items, tickets and time are written straight
// into the database with fixed times (as the owner, for the fixtures only) so
// the medians, targets and burndown can be checked exactly; revenue comes from
// invoices created through Desk on the ledger.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBooks, DeskReports, createApi, daysIn, ensureBooks, ensureDeskApp, median, sparkWeeks, windowOf, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}
const t = (s: string) => Date.parse(s);

describe("report arithmetic", () => {
  it("takes medians, time in a status and the comparison window", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([3, 4])).toBe(3.5);
    const changes = [{ to: "in_progress", at: t("2026-12-02") }, { to: "review", at: t("2026-12-03") }, { to: "in_progress", at: t("2026-12-04") }, { to: "review", at: t("2026-12-05") }];
    expect(daysIn("review", changes, t("2026-12-06"))).toBe(2);
    expect(daysIn("review", [], t("2026-12-06"))).toBe(0);
    expect(windowOf(30, "2026-12-09")).toEqual({ days: 30, from: "2026-11-10", to: "2026-12-09", priorFrom: "2026-10-11", priorTo: "2026-11-09" });
  });
  it("takes eight seven-day weeks ending today for the sparklines (B4 slice 13)", () => {
    const w = sparkWeeks("2026-12-09");
    expect(w).toHaveLength(8);
    expect(w.at(-1)).toEqual({ from: "2026-12-03", to: "2026-12-09" });
    expect(w[0]).toEqual({ from: "2026-10-15", to: "2026-10-21" });
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk reports", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let reports: DeskReports;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    reports = new DeskReports(db.pool, org.orgId, () => clock);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    const party = async (name: string) => {
      const id = randomUUID();
      const r = await org.commands.execute({ key: `p-${id}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
      return id;
    };
    const acme = await party("Acme"), globex = await party("Globex");
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    const q = (sql: string, args: unknown[]) => db.owner.query(sql, args);
    const o = org.orgId;

    // Sprints: Sprint 3 done, Sprint 4 running Dec 1 to Dec 14.
    const s3 = randomUUID(), s4 = randomUUID();
    await q(`insert into desk_sprint (id, org_id, name, starts_on, ends_on, status, started_at) values ($1, $2, 'Sprint 3', '2026-11-17', '2026-11-30', 'active', '2026-11-17')`, [s3, o]);
    let n = 0;
    const item = async (points: number, sprint: string | null, created: string, done: string | null, moves: [string, string][]) => {
      const id = randomUUID();
      await q(`insert into desk_work_item (id, org_id, number, title, status, points, sprint_id, created_by, created_at, done_at)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [id, o, ++n, `Item ${n}`, done ? "done" : "todo", points, sprint, sam.id, `${created}T12:00:00Z`, done && `${done}T12:00:00Z`]);
      let from = "todo";
      for (const [to, when] of moves) {
        await q("insert into desk_work_event (org_id, item_id, actor_id, kind, from_value, to_value, created_at) values ($1, $2, $3, 'status', $4, $5, $6)", [o, id, sam.id, from, to, `${when}T12:00:00Z`]); // midday, so the day is the same in Tulsa
        from = to;
      }
    };
    // In the window: 3 days from start to done with 1 in review; 4 days with 2 in review (sent back once).
    await item(3, s3, "2026-11-20", "2026-11-24", [["in_progress", "2026-11-21"], ["review", "2026-11-23"], ["done", "2026-11-24"]]);
    await q("update desk_sprint set status = 'completed', completed_at = '2026-11-30' where id = $1", [s3]);
    await q(`insert into desk_sprint (id, org_id, name, starts_on, ends_on, status, started_at) values ($1, $2, 'Sprint 4', '2026-12-01', '2026-12-14', 'active', '2026-12-01')`, [s4, o]);
    await item(5, s4, "2026-12-01", "2026-12-06", [["in_progress", "2026-12-02"], ["review", "2026-12-03"], ["in_progress", "2026-12-04"], ["review", "2026-12-05"], ["done", "2026-12-06"]]);
    // The window before: never moved to In progress, so 5 days from being made.
    await item(2, null, "2026-10-20", "2026-10-25", []);
    // Not done yet.
    await item(8, s4, "2026-12-01", null, []);

    // Tickets.
    let tn = 0;
    const ticket = async (priority: string, created: string, replyH: number, fixH: number, replied: string | null, resolved: string | null) => {
      const c = t(created);
      await q(`insert into desk_ticket (id, org_id, number, client_number, party_id, subject, priority, status, created_by, created_at, reply_due_at, fix_due_at, first_response_at, resolved_at)
               values ($1, $2, $3, $3, $4, 'Help', $5, $6, $7, $8, $9, $10, $11, $12)`,
        [randomUUID(), o, ++tn, acme, priority, resolved ? "resolved" : "open", jo.id, created, new Date(c + replyH * 3_600_000).toISOString(), new Date(c + fixH * 3_600_000).toISOString(), replied, resolved]);
    };
    await ticket("high", "2026-12-01T10:00:00Z", 4, 24, "2026-12-01T11:00:00Z", "2026-12-03T10:00:00Z"); // reply met, fix missed
    await ticket("high", "2026-12-09T14:00:00Z", 4, 24, null, null); // not due yet: not counted
    await ticket("low", "2026-12-02T00:00:00Z", 24, 168, null, null); // both passed: missed
    await ticket("medium", "2026-10-20T00:00:00Z", 8, 72, "2026-10-20T01:00:00Z", "2026-11-15T00:00:00Z"); // opened before, solved in the window

    // Money: $1,000 billed to Acme on Dec 2; $500 to Globex on Nov 1 (outside the window).
    const books = new DeskBooks(db.pool, o, link(), () => clock);
    const revenue = (await books.accounts(val)).revenue[0]!.id;
    for (const [customerId, issuedOn, price] of [[acme, "2026-12-02", "1000.00"], [globex, "2026-11-01", "500.00"]] as const) {
      const d = await books.createDraft(sam, { id: randomUUID(), customerId, issuedOn, dueOn: "2026-12-31", lines: [{ accountId: revenue, description: "Work", quantity: "1", unitPrice: price }] });
      await books.create(priya, d.id, { expectedVersion: 1 });
    }
    const time = (party: string | null, date: string, minutes: number) => q(
      "insert into desk_time_entry (id, org_id, user_id, work_date, minutes, party_id, cost_minor, currency) values ($1, $2, $3, $4, $5, $6, $7, 'USD')",
      [randomUUID(), o, sam.id, date, minutes, party, minutes * 150]);
    await time(acme, "2026-12-03", 120);
    await time(null, "2026-12-04", 60);
    await time(globex, "2026-12-05", 30);
  });
  afterAll(async () => { await db.drop(); });

  it("reports delivery: work finished, cycle time, review wait, sprints and the burndown", async () => {
    expect(await code(reports.get(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(reports.get(val, { days: 14 }))).toBe("BAD_INPUT");
    const { window, delivery: d } = await reports.get(val);
    expect(window).toMatchObject({ from: "2026-11-10", to: "2026-12-09" });
    expect(d).toMatchObject({ itemsDone: 2, priorItemsDone: 1, pointsDone: 8, priorPointsDone: 2, cycleDays: 3.5, priorCycleDays: 5, reviewDays: 1.5, priorReviewDays: 0 });
    expect(d.sprints).toEqual([
      expect.objectContaining({ name: "Sprint 3", status: "completed", points: 3, items: 1 }),
      expect.objectContaining({ name: "Sprint 4", status: "active", points: 5, items: 1 }),
    ]);
    expect(d.burndown).toMatchObject({ sprintName: "Sprint 4", totalPoints: 13 });
    expect(d.burndown!.days.map((x) => x.left)).toEqual([13, 13, 13, 13, 13, 8, 8, 8, 8]);
    expect(d.burndown!.days[0]).toEqual({ date: "2026-12-01", left: 13, ideal: 13 });
    expect(d.burndown!.days.at(-1)).toEqual({ date: "2026-12-09", left: 8, ideal: 5 });
    // Taper's forecast is the Board's plain pace: 5 points in 9 days carried over the 5 left of 14 (B4 slice 13).
    expect(d.burndown!.expected).toBe(7);
    expect(d.weekly).toHaveLength(8);
    expect(d.weekly.at(-1)!.weekOf).toBe("2026-12-03");
    expect(d.weekly.every((w) => w.cycleDays === null || w.cycleDays >= 0)).toBe(true);
    expect(d.weekly.some((w) => w.cycleDays !== null)).toBe(true);
  });

  it("reports support: opened, solved and the targets met, counting a waiting ticket only once its target passes", async () => {
    const { support: s } = await reports.get(val);
    expect(s).toMatchObject({ opened: 3, priorOpened: 1, solved: 2, priorSolved: 0 });
    expect(s.perWeek.reduce((a, w) => a + w.opened, 0)).toBe(3);
    const by = Object.fromEntries(s.targets.map((x) => [x.priority, x]));
    expect(by.high).toMatchObject({ tickets: 2, replyMet: 1, replyCounted: 1, fixMet: 0, fixCounted: 1 });
    expect(by.low).toMatchObject({ tickets: 1, replyMet: 0, replyCounted: 1, fixMet: 0, fixCounted: 1 });
    expect(by.medium).toMatchObject({ tickets: 0, replyCounted: 0 });
    expect(s.solvedWeekly).toHaveLength(8);
    expect(s.solvedWeekly.reduce((a, w) => a + w.solved, 0)).toBeGreaterThanOrEqual(s.solved);
  });

  it("shows revenue against time cost by customer to partners and owners only", async () => {
    expect((await reports.get(sam)).money).toBeNull();
    expect((await reports.get(val)).money).toBeNull();
    const m = (await reports.get(priya)).money!;
    expect(m.rows.map((r) => [r.customerName, r.revenueCents, r.minutes, r.timeCostCents, r.marginCents])).toEqual([
      ["Acme", 100000, 120, 18000, 82000],
      ["Globex", 0, 30, 4500, -4500],
      ["Not for a customer", 0, 60, 9000, -9000],
    ]);
    expect(m).toMatchObject({ revenueCents: 100000, timeCostCents: 31500, marginCents: 68500, minutes: 210 });
    // Ninety days reaches Globex's November invoice.
    expect((await reports.get(priya, { days: 90 })).money!.rows.find((r) => r.customerName === "Globex")!.revenueCents).toBe(50000);
  });

  it("serves reports over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { reports });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "priya@taper.example", password: PW } });
    const cookie = String(si.headers["set-cookie"]).split(";")[0]!;
    const r = await api({ method: "GET", path: "/api/reports", headers: { ...h, cookie }, body: undefined, query: { days: "7" } });
    expect(r.status).toBe(200);
    expect((r.body as { window: { days: number } }).window.days).toBe(7);
    expect((await api({ method: "GET", path: "/api/reports", headers: { ...h, cookie }, body: undefined, query: { days: "5" } })).status).toBe(400);
  });
});
