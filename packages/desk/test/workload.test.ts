// Workload: assigned hours against available hours by week, time off, weekly
// hours, and who may see or change what, in the code and in the database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  DeskAuth, DeskAuthError, DeskProjects, DeskSchedule, DeskWork, DeskWorkload, bandOf, createApi, personWeeks, workdayIndex, type DeskUser,
} from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("bandOf", () => {
  it("bands the percentages", () => {
    expect([null, 0, 69, 70, 89, 90, 100, 101].map(bandOf)).toEqual(["off", "under", "under", "ok", "ok", "full", "full", "over"]);
  });
});

describe("personWeeks", () => {
  const monday = workdayIndex("2026-12-07"); // a Monday
  const weeks = [monday, monday + 5, monday + 10];
  const p = { id: "p", name: "P", weeklyHours: 40 };
  const task = (hours: number, startIdx: number, endIdx: number, assigneeId = "p") => ({ id: `${startIdx}-${hours}`, number: 1, title: "T", assigneeId, hours, startIdx, endIdx });

  it("spreads a task's hours evenly over the working days it is planned for", () => {
    // 20 hours over 10 working days = 2 hours a day: 10 hours in each of two weeks.
    const cells = personWeeks(p, [task(20, monday, monday + 9)], [], weeks);
    expect(cells.map((c) => c.assignedHours)).toEqual([10, 10, 0]);
    expect(cells[0]).toMatchObject({ capacityHours: 40, percent: 25, band: "under" });
  });

  it("counts only the days inside the shown week and ignores other people's work", () => {
    const cells = personWeeks(p, [task(40, monday + 3, monday + 7), task(99, monday, monday, "someone-else")], [], weeks);
    expect(cells.map((c) => c.assignedHours)).toEqual([16, 24, 0]);
    expect(cells[1]).toMatchObject({ percent: 60, band: "under" });
  });

  it("takes time off out of the available hours, weekends excluded", () => {
    const off = [{ userId: "p", startsOn: "2026-12-14", endsOn: "2026-12-20" }]; // Monday to Sunday
    const cells = personWeeks(p, [task(40, monday + 5, monday + 9)], off, weeks);
    expect(cells[1]).toMatchObject({ capacityHours: 0, percent: null, band: "off" });
    const part = personWeeks(p, [task(24, monday, monday + 2)], [{ userId: "p", startsOn: "2026-12-10", endsOn: "2026-12-11" }], weeks);
    expect(part[0]).toMatchObject({ capacityHours: 24, assignedHours: 24, percent: 100, band: "full" });
  });

  it("flags more work than hours and lists what is in the week, biggest first", () => {
    const cells = personWeeks(p, [task(30, monday, monday + 4), task(20, monday, monday + 4)], [], weeks);
    expect(cells[0]).toMatchObject({ assignedHours: 50, percent: 125, band: "over" });
    expect(cells[0]!.items.map((i) => i.hours)).toEqual([30, 20]);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk workload", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let workload: DeskWorkload, work: DeskWork, projects: DeskProjects, schedule: DeskSchedule;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  const now = new Date("2026-12-09T15:00:00Z"); // Wednesday; the week starts Dec 7
  let pid: string, a: string, b: string, sprintItem: string, loose: string;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    workload = new DeskWorkload(db.pool, org.orgId, () => now);
    work = new DeskWork(db.pool, org.orgId, () => now);
    projects = new DeskProjects(db.pool, org.orgId, () => now);
    schedule = new DeskSchedule(db.pool, org.orgId, () => now);
    const acme = randomUUID();
    const r = await org.commands.execute({
      key: "w-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);

    pid = randomUUID();
    await projects.create(priya, { id: pid, name: "Documents", status: "active" });
    a = (await work.create(sam, { id: randomUUID(), title: "Capture", assigneeId: sam.id })).id;
    b = (await work.create(sam, { id: randomUUID(), title: "Approve", assigneeId: sam.id })).id;
    for (const i of [a, b]) await projects.addItem(priya, pid, i);
    await schedule.setEstimate(priya, a, 16); await schedule.setEstimate(priya, b, 24);
    await schedule.addLink(priya, b, a);
    // a: Wed Dec 9 to Thu Dec 10 (2 days); b: Fri Dec 11 to Tue Dec 15 (3 days).
    const sp = randomUUID();
    await work.createSprint(sam, { id: sp, name: "S1", startsOn: "2026-12-07", endsOn: "2026-12-18" });
    sprintItem = (await work.create(sam, { id: randomUUID(), title: "In sprint", assigneeId: priya.id, sprintId: sp })).id;
    await schedule.setEstimate(priya, sprintItem, 20);
    loose = (await work.create(sam, { id: randomUUID(), title: "Loose", assigneeId: priya.id })).id;
    void loose;
  });
  afterAll(async () => { await db.drop(); });

  it("works out each person's load by week from the schedule and the sprint", async () => {
    const w = await workload.get(sam);
    expect(w.weeks).toEqual(["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]);
    expect(w.people.map((p) => p.name)).toEqual(["Mike", "Priya", "Sam", "Val"]);
    const s = w.people.find((p) => p.name === "Sam")!;
    // a: 16h over Wed-Thu = 16h in week 1. b: 24h over Fri-Tue = 8h/day: 8h in week 1, 16h in week 2.
    expect(s.cells.map((c) => c.assignedHours)).toEqual([24, 16, 0, 0]);
    expect(s.cells[0]).toMatchObject({ capacityHours: 40, percent: 60, band: "under" });
    const pr = w.people.find((p) => p.name === "Priya")!;
    // 20h over the sprint's 10 working days from today (Wed) to Fri Dec 18 = 8 days: 2.5h a day.
    expect(pr.cells[0]!.assignedHours).toBe(7.5);
    expect(pr.cells[1]!.assignedHours).toBe(12.5);
    expect(pr).toMatchObject({ unscheduledItems: 1, unscheduledHours: 8 });
  });

  it("starts the weeks from a given date", async () => {
    const w = await workload.get(sam, { from: "2026-12-16" });
    expect(w.weeks[0]).toBe("2026-12-14");
    expect(await code(workload.get(sam, { from: "soon" }))).toBe("BAD_INPUT");
  });

  it("sets weekly hours (partners and owners) and time off", async () => {
    await workload.setWeeklyHours(priya, sam.id, 32);
    await workload.addTimeOff(sam, { id: randomUUID(), startsOn: "2026-12-14", endsOn: "2026-12-14", note: "Dentist" });
    const s = (await workload.get(sam)).people.find((p) => p.name === "Sam")!;
    expect(s.weeklyHours).toBe(32);
    expect(s.cells[1]!.capacityHours).toBe(25.6);
    expect(s.timeOff).toEqual([expect.objectContaining({ startsOn: "2026-12-14", note: "Dentist" })]);
    expect(await code(workload.setWeeklyHours(sam, sam.id, 20))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(workload.setWeeklyHours(priya, sam.id, 0))).toBe("BAD_INPUT");
    expect(await code(workload.setWeeklyHours(priya, randomUUID(), 20))).toBe("NOT_FOUND");
    expect(await code(workload.setWeeklyHours(priya, jo.id, 20))).toBe("NOT_FOUND");
  });

  it("lets you add your own time off, a retry adds nothing, and others' needs a partner", async () => {
    const tid = randomUUID();
    const input = { id: tid, startsOn: "2026-12-24", endsOn: "2026-12-31" };
    await workload.addTimeOff(sam, input);
    await workload.addTimeOff(sam, input);
    expect(await code(workload.addTimeOff(priya, input))).toBe("ID_TAKEN");
    expect(await code(workload.addTimeOff(sam, { id: randomUUID(), userId: priya.id, startsOn: "2026-12-24", endsOn: "2026-12-24" }))).toBe("ROLE_NOT_ALLOWED");
    await workload.addTimeOff(priya, { id: randomUUID(), userId: sam.id, startsOn: "2027-01-04", endsOn: "2027-01-05" });
    expect(await code(workload.addTimeOff(sam, { id: randomUUID(), startsOn: "2026-12-10", endsOn: "2026-12-01" }))).toBe("BAD_INPUT");
    expect(await code(workload.addTimeOff(sam, { id: randomUUID(), startsOn: "x", endsOn: "2026-12-01" }))).toBe("BAD_INPUT");
    expect(await code(workload.addTimeOff(sam, { id: randomUUID(), userId: jo.id, startsOn: "2026-12-10", endsOn: "2026-12-11" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(workload.removeTimeOff(val, tid))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(workload.removeTimeOff(priya, randomUUID()))).toBe("NOT_FOUND");
    await workload.removeTimeOff(sam, tid);
    const s = (await workload.get(sam)).people.find((p) => p.name === "Sam")!;
    expect(s.timeOff.some((o) => o.startsOn === "2026-12-24")).toBe(false);
  });

  it("holds the team-only rule in the database too", async () => {
    const err = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("insert into desk_capacity (org_id, user_id, weekly_hours) values ($1, $2, 40)", [org.orgId, jo.id]);
    }).then(() => "ok", (e: Error) => e.message);
    expect(err).toContain("DESK_SCOPE");
    const count = (scope: string | null) => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return Number((await c.query("select (select count(*) from desk_capacity) + (select count(*) from desk_time_off) as n")).rows[0]!.n);
    }, { readOnly: true });
    expect(await count("staff")).toBeGreaterThan(0);
    expect(await count(null)).toBe(0);
    expect(await count(jo.partyId ?? "x")).toBe(0);
  });

  it("keeps each person's skills (decision 41, B4 slice 12): partners and owners set them, the team reads them", async () => {
    expect((await workload.get(sam)).people.find((p) => p.name === "Sam")).toMatchObject({ role: "member", skills: [] });
    expect(await workload.setSkills(priya, sam.id, " Banking, ledger ,banking ")).toEqual(["Banking", "ledger"]);
    expect((await workload.get(val)).people.find((p) => p.name === "Sam")!.skills).toEqual(["Banking", "ledger"]);
    expect(await workload.setSkills(owner, sam.id, ["Billing"])).toEqual(["Billing"]);
    expect((await workload.get(sam)).people.find((p) => p.name === "Sam")!.skills).toEqual(["Billing"]);
    expect(await code(workload.setSkills(sam, sam.id, ["Billing"]))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(workload.setSkills(val, sam.id, ["Billing"]))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(workload.setSkills(jo, sam.id, ["Billing"]))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(workload.setSkills(priya, jo.id, ["Billing"]))).toBe("NOT_FOUND");
    expect(await code(workload.setSkills(priya, "nope", ["Billing"]))).toBe("BAD_INPUT");
    expect(await code(workload.setSkills(priya, sam.id, ["a", "b", "c", "d", "e", "f", "g"]))).toBe("BAD_INPUT");
    // An empty list takes them away.
    expect(await workload.setSkills(priya, sam.id, [])).toEqual([]);
    expect((await workload.get(sam)).people.find((p) => p.name === "Sam")!.skills).toEqual([]);
    // The work behind a cell carries its project's name, for matching skills.
    const s = (await workload.get(sam)).people.find((p) => p.name === "Sam")!;
    expect(s.cells[0]!.items.every((i) => "project" in i)).toBe(true);
  });

  it("holds the skills rules in the database too", async () => {
    const write = (sql: string, args: unknown[], scope = "staff") => appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      await c.query(sql, args);
    }).then(() => "ok", (e: Error) => e.message);
    const ins = "insert into desk_person_skills (org_id, user_id, skills, set_by) values ($1, $2, $3, $4)";
    expect(await write(ins, [org.orgId, jo.id, ["Billing"], priya.id])).toContain("DESK_SCOPE");
    expect(await write(ins, [org.orgId, val.id, [" padded"], priya.id])).toContain("DESK_INPUT");
    expect(await write(ins, [org.orgId, val.id, [], priya.id])).toContain("check");
    expect(await write(ins, [org.orgId, val.id, ["Reports"], priya.id], jo.partyId ?? "x")).toMatch(/DESK_SCOPE|row-level security/);
    expect(await write(ins, [org.orgId, val.id, ["Reports"], priya.id])).toBe("ok");
    const seen = (scope: string | null) => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return Number((await c.query("select count(*) as n from desk_person_skills")).rows[0]!.n);
    }, { readOnly: true });
    expect(await seen("staff")).toBe(1);
    expect(await seen(null)).toBe(0);
    expect(await seen(jo.partyId ?? "x")).toBe(0);
  });

  it("lets viewers read, and keeps clients out", async () => {
    expect((await workload.get(val)).people.length).toBe(4);
    expect(await code(workload.get(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(workload.addTimeOff(jo, { id: randomUUID(), startsOn: "2026-12-10", endsOn: "2026-12-11" }))).toBe("ROLE_NOT_ALLOWED");
  });

  it("serves the routes", async () => {
    const api = createApi(auth, { secureCookies: false }, { workload });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "priya@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const g = await api({ method: "GET", path: "/api/workload", headers: hc, query: { from: "2026-12-09" }, body: undefined });
    expect(g.status).toBe(200);
    expect((g.body as { weeks: string[] }).weeks).toHaveLength(4);
    expect((await api({ method: "POST", path: "/api/workload/hours", headers: hc, body: { userId: val.id, weeklyHours: 30 } })).status).toBe(200);
    const tid = randomUUID();
    expect((await api({ method: "POST", path: "/api/workload/time-off", headers: hc, body: { id: tid, startsOn: "2026-12-22", endsOn: "2026-12-23" } })).status).toBe(201);
    expect((await api({ method: "POST", path: `/api/workload/time-off/${tid}/remove`, headers: hc, body: {} })).status).toBe(200);
    expect((await api({ method: "POST", path: "/api/workload/hours", headers: hc, body: { userId: val.id, weeklyHours: 99 } })).status).toBe(400);
    const sk = await api({ method: "POST", path: "/api/workload/skills", headers: hc, body: { userId: val.id, skills: ["Reports", "roles"] } });
    expect(sk.status).toBe(200);
    expect(sk.body).toEqual({ skills: ["Reports", "roles"] });
    expect((await api({ method: "POST", path: "/api/workload/skills", headers: hc, body: { userId: val.id, skills: 7 } })).status).toBe(400);
    expect((await api({ method: "GET", path: "/api/workload", headers: h, body: undefined })).status).toBe(401);
  });
});
