// B4 slice 1 (Time): what the Time screens need beyond B1 and decision 9.
// Meetings and admin on internal time (migration 0073), weekly hours on the
// week, the approvals view for one week, the report by project with product
// work, capacity and per-person flags, and B3 card 6.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  DeskAuth, DeskAuthError, DeskCards, DeskProjects, DeskTickets, DeskTime, DeskWork, DeskWorkload, createApi, projectHoursCards,
  type DeskUser, type Project,
} from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

const project = (o: Partial<Project>): Project => ({
  id: "p1", name: "Documents and payments", description: null, status: "active", health: "on_track", ownerId: null, ownerName: null,
  partyId: null, companyName: null, startsOn: null, targetOn: null, budgetHours: 200, items: 19, doneItems: 12, progress: 63, hoursUsed: 148, version: 1, code: null, team: [], weeklyHours: [], overdueItems: 0, ...o,
});

describe("projectHoursCards (B3 card 6)", () => {
  it("shows a project that has used 70% or more of its budget, ahead of its progress", () => {
    const [c] = projectHoursCards([project({})]);
    expect(c).toMatchObject({ key: "project-hours:p1", usedPct: 74, hoursUsed: 148, budgetHours: 200, progress: 63, projectedHours: 235 });
    expect(c!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("shows nothing under 70%, when work is ahead of hours, with no budget, or for a project not active", () => {
    expect(projectHoursCards([project({ hoursUsed: 138 })])).toEqual([]); // 69%
    expect(projectHoursCards([project({ progress: 80 })])).toEqual([]);
    expect(projectHoursCards([project({ progress: 74 })])).toEqual([]); // level is not ahead
    expect(projectHoursCards([project({ budgetHours: null })])).toEqual([]);
    expect(projectHoursCards([project({ budgetHours: 0 })])).toEqual([]);
    expect(projectHoursCards([project({ status: "planned" })])).toEqual([]);
    expect(projectHoursCards([project({ status: "done" })])).toEqual([]);
  });

  it("says nothing about pace while no work is done, and changes its fingerprint when the data moves", () => {
    const a = projectHoursCards([project({ progress: 0 })])[0]!;
    expect(a.projectedHours).toBeNull();
    const b = projectHoursCards([project({ progress: 0, hoursUsed: 150 })])[0]!;
    expect(b.fingerprint).not.toBe(a.fingerprint);
    // Less than a whole percent more used: the same card.
    expect(projectHoursCards([project({ progress: 0, hoursUsed: 148.4 })])[0]!.fingerprint).toBe(a.fingerprint);
  });

  it("puts the most used first", () => {
    const list = projectHoursCards([project({ id: "a", name: "A", hoursUsed: 150 }), project({ id: "b", name: "B", hoursUsed: 190 })]);
    expect(list.map((c) => c.projectId)).toEqual(["b", "a"]);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk time, B4 slice 1", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let time: DeskTime;
  let work: DeskWork;
  let workload: DeskWorkload;
  let projects: DeskProjects;
  let cards: DeskCards;
  let acme: string;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let ticketId: string, itemId: string, projectId: string;
  const now = new Date("2026-12-09T15:00:00Z"); // Wednesday; last week starts Nov 30
  const LAST = "2026-11-30";

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    time = new DeskTime(db.pool, org.orgId, () => now);
    work = new DeskWork(db.pool, org.orgId, () => now);
    workload = new DeskWorkload(db.pool, org.orgId, () => now);
    projects = new DeskProjects(db.pool, org.orgId, () => now);
    cards = new DeskCards(db.pool, org.orgId);
    const tickets = new DeskTickets(db.pool, org.orgId, () => now);
    acme = randomUUID();
    const r = await org.commands.execute({
      key: "t-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    ticketId = (await tickets.create(jo, { id: randomUUID(), subject: "Blank PDFs", body: "Help" })).id;
    itemId = (await work.create(sam, { id: randomUUID(), title: "Fix PDFs" })).id;
    projectId = (await projects.create(priya, { id: randomUUID(), name: "Documents and payments", budgetHours: 10, status: "active" })).id;
    await projects.addItem(priya, projectId, itemId);
  });
  afterAll(async () => { await db.drop(); });

  const log = (by: DeskUser, workDate: string, minutes: number, extra: Record<string, unknown> = {}) =>
    time.addEntry(by, { id: randomUUID(), workDate, minutes, ...extra });

  it("keeps meetings and admin on internal time only", async () => {
    const m = await log(sam, "2026-12-01", 60, { internalKind: "meetings", description: "Standup" });
    expect(m.internalKind).toBe("meetings");
    expect((await log(sam, "2026-12-01", 30, { internalKind: "admin" })).internalKind).toBe("admin");
    expect((await log(sam, "2026-12-01", 30)).internalKind).toBeNull();
    for (const extra of [{ partyId: acme }, { workItemId: itemId }, { ticketId }]) {
      expect(await code(log(sam, "2026-12-01", 15, { internalKind: "meetings", ...extra }))).toBe("BAD_INPUT");
    }
    for (const internalKind of ["lunch", 3, true]) expect(await code(log(sam, "2026-12-01", 15, { internalKind }))).toBe("BAD_INPUT");
    // The database holds the same line, whatever the code does.
    await expect(appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("update desk_time_entry set party_id = $2 where id = $1", [m.id, acme]);
    })).rejects.toThrow();
  });

  it("drops the kind when an entry becomes tied to work, and refuses both at once", async () => {
    const e = await log(sam, "2026-12-02", 45, { internalKind: "admin" });
    const tied = await time.updateEntry(sam, e.id, { workItemId: itemId });
    expect(tied).toMatchObject({ workItemId: itemId, internalKind: null });
    expect(await code(time.updateEntry(sam, e.id, { internalKind: "admin" }))).toBe("BAD_INPUT");
    const back = await time.updateEntry(sam, e.id, { workItemId: null, internalKind: "meetings" });
    expect(back).toMatchObject({ workItemId: null, internalKind: "meetings" });
    // A change to minutes only keeps the kind.
    expect((await time.updateEntry(sam, e.id, { minutes: 50 })).internalKind).toBe("meetings");
    await time.updateEntry(sam, e.id, { internalKind: null, workItemId: itemId });
  });

  it("carries the kind from the timer to the entry it logs", async () => {
    expect(await code(time.startTimer(sam, { internalKind: "meetings", partyId: acme }))).toBe("BAD_INPUT");
    const t = await time.startTimer(sam, { internalKind: "meetings", description: "Planning" });
    expect(t.internalKind).toBe("meetings");
    const e = await time.stopTimer(sam, { id: randomUUID(), workDate: "2026-12-09" });
    expect(e.internalKind).toBe("meetings");
    await time.deleteEntry(sam, e.id);
  });

  it("gives the week the person's weekly hours and when it was submitted", async () => {
    const w = await time.week(sam, LAST);
    expect(w).toMatchObject({ weeklyHours: 40, submittedAt: null, status: "open" });
    await workload.setWeeklyHours(owner, sam.id, 32);
    expect((await time.week(sam, LAST)).weeklyHours).toBe(32);
    await workload.setWeeklyHours(owner, sam.id, 40);
  });

  it("lists everyone who logs time for one week, split into product, support and internal", async () => {
    await log(sam, "2026-12-01", 120, { workItemId: itemId });
    await log(sam, "2026-12-02", 90, { ticketId });
    await log(priya, "2026-12-01", 60);
    await time.submitWeek(sam, LAST);
    const a = await time.approvals(owner);
    expect(a.weekStart).toBe(LAST);
    // Owner, partner and member log time; a viewer doesn't, and a client is never listed.
    expect(a.rows.map((r) => r.userName)).toEqual(["Mike", "Priya", "Sam"]);
    const s = a.rows.find((r) => r.userId === sam.id)!;
    expect(s).toMatchObject({ status: "submitted", weeklyHours: 40, mine: false });
    expect(s.productMinutes).toBe(120 + 50); // the work item, and the entry moved onto it above
    expect(s.supportMinutes).toBe(90);
    expect(s.internalMinutes).toBe(s.minutes - s.productMinutes - s.supportMinutes);
    expect(s.submittedAt).not.toBeNull();
    expect(a.rows.find((r) => r.userId === owner.id)!).toMatchObject({ mine: true, minutes: 0, status: "open" });
    expect(a.rows.find((r) => r.userId === priya.id)!).toMatchObject({ status: "open", minutes: 60 });
    // Another week asked for, and sheets waiting in other weeks are listed too.
    const thisWeek = await time.approvals(owner, "2026-12-09");
    expect(thisWeek.weekStart).toBe("2026-12-07");
    expect(thisWeek.otherWeeks.map((x) => [x.userName, x.weekStart])).toEqual([["Sam", LAST]]);
  });

  it("shows the approvals view to partners and owners only", async () => {
    expect(await code(time.approvals(sam))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(time.approvals(val))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(time.approvals(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(time.approvals(owner, "Dec 1"))).toBe("BAD_INPUT");
    expect((await time.approvals(priya)).rows.find((r) => r.userId === priya.id)!.mine).toBe(true);
  });

  it("groups the report by project, with product work, support, the period before and capacity", async () => {
    await log(sam, "2026-11-24", 60, { workItemId: itemId }); // the week before, for "the days before"
    const rep = await time.report(owner, { from: LAST, to: "2026-12-06", groupBy: "project" });
    const docs = rep.rows.find((r) => r.key === projectId)!;
    expect(docs.label).toBe("Documents and payments");
    expect(docs.productMinutes).toBe(docs.minutes);
    expect(rep.rows.find((r) => r.key === "")!.label).toBe("No project");
    expect(rep.productMinutes).toBe(170);
    expect(rep.supportMinutes).toBe(90);
    expect(rep.previousMinutes).toBe(60);
    // Three people log time at 40 hours a week; Nov 30 to Dec 4 are five working days, the weekend none.
    expect(rep.capacityMinutes).toBe(3 * 40 * 60);
    expect(await code(time.report(owner, { from: LAST, to: "2026-12-06", groupBy: "epic" }))).toBe("BAD_INPUT");
  });

  it("flags hours past the weekly hours and whole past weeks never submitted", async () => {
    await log(priya, "2026-11-23", 1440);
    for (const d of ["2026-11-24", "2026-11-25"]) await log(priya, d, 1440); // 72 hours in the week of Nov 23
    const rep = await time.report(owner, { from: "2026-11-23", to: "2026-12-06", groupBy: "person" });
    const p = rep.people.find((x) => x.userId === priya.id)!;
    expect(p.overMinutes).toBe(72 * 60 - 40 * 60);
    expect(p.missingWeeks).toBe(2); // neither Nov 23 nor Nov 30 was submitted
    const s = rep.people.find((x) => x.userId === sam.id)!;
    expect(s.missingWeeks).toBe(1); // Nov 30 was; Nov 23 wasn't
    expect(s.productMinutes + s.otherMinutes).toBe(s.minutes);
    expect(rep.people.map((x) => x.name)).not.toContain("Val");
    // A member sees only their own line.
    const mine = await time.report(sam, { from: "2026-11-23", to: "2026-12-06" });
    expect(mine.people.map((x) => x.userId)).toEqual([sam.id]);
    expect(mine.capacityMinutes).toBe(10 * 8 * 60);
  });

  it("serves card 6 with the report to those who can change a project, and Dismiss hides it", async () => {
    // 8 of the project's 10 budget hours used, none of its work done.
    await log(sam, "2026-12-08", 300, { workItemId: itemId }); // this week: last week is submitted, so locked
    const api = createApi(auth, { secureCookies: false }, { time, projects, cards });
    const session = async (email: string) => {
      const login = await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } });
      const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
      return (url: string) => {
        const [path, qs] = url.split("?");
        return api({ method: "GET", path: path!, query: Object.fromEntries(new URLSearchParams(qs ?? "")), body: undefined, headers: { host: "x", cookie } });
      };
    };
    const get = await session("sam@taper.example");
    const r = await get("/api/time/report?from=2026-11-01&to=2026-12-09");
    expect(r.status).toBe(200);
    const shown = (r.body as { cards: { key: string; usedPct: number; projectedHours: number | null; fingerprint: string }[] }).cards;
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ key: `project-hours:${projectId}`, projectedHours: null });
    expect(shown[0]!.usedPct).toBeGreaterThanOrEqual(70);
    await cards.dismiss(sam, { key: shown[0]!.key, fingerprint: shown[0]!.fingerprint });
    expect(((await get("/api/time/report?from=2026-11-01&to=2026-12-09")).body as { cards: unknown[] }).cards).toEqual([]);
    // Priya still sees it.
    const pget = await session("priya@taper.example");
    expect(((await pget("/api/time/report?from=2026-11-01&to=2026-12-09")).body as { cards: unknown[] }).cards).toHaveLength(1);
    // Approvals over the API: partners and owners only.
    expect((await pget("/api/time/approvals")).status).toBe(200);
    expect((await get("/api/time/approvals")).status).toBe(403);
  });
});
