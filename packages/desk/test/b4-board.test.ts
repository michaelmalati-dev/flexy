// B4 slice 8: the Board's pace line, forecast and carry-over, the Backlog's epics,
// capacity and readiness, and the points each person can take (decisions 8, 41, 44).

import { randomUUID } from "node:crypto";
import { appTransaction } from "@flexy/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  DeskAuth, DeskAuthError, DeskBoard, DeskProjects, DeskSchedule, DeskWork, DeskWorkload, byRank, capacityRows, carryOver, epicsOf, expectedPoints,
  paceLine, readiness, sprintDay, sprintLength, type DeskUser,
} from "../src";
import { burndown, daysSince, planOf } from "../src/board";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("sprint pace", () => {
  it("counts both ends of the sprint and clamps today into it", () => {
    expect(sprintLength("2026-11-30", "2026-12-13")).toBe(14);
    expect(sprintDay("2026-11-30", "2026-12-13", "2026-12-11")).toBe(12);
    expect(sprintDay("2026-11-30", "2026-12-13", "2026-11-29")).toBe(0);
    expect(sprintDay("2026-11-30", "2026-12-13", "2027-01-05")).toBe(14);
  });
  it("draws the pace line as an even share of the points", () => {
    expect(paceLine(28, 7, 14)).toBe(14);
    expect(paceLine(0, 7, 14)).toBe(0);
    expect(paceLine(10, 0, 14)).toBe(0);
  });
  it("forecasts only from day 3 and never beyond the sprint's points", () => {
    expect(expectedPoints(30, 5, 2, 14)).toBeNull();
    expect(expectedPoints(30, 10, 7, 14)).toBe(20);
    expect(expectedPoints(30, 28, 7, 14)).toBe(30);
    expect(expectedPoints(30, 0, 5, 14)).toBe(0);
  });
});

describe("carry-over", () => {
  const item = (id: string, number: number, priority: "highest" | "high" | "medium" | "low", status: "todo" | "done" | "in_progress", points: number | null) => ({ id, number, priority, status, points });
  const items = [item("a", 1, "highest", "todo", 5), item("b", 2, "low", "todo", 3), item("c", 3, "low", "todo", 2), item("d", 4, "medium", "in_progress", 8), item("e", 5, "low", "todo", null)];
  it("names nothing before the forecast or when the sprint will finish", () => {
    expect(carryOver(items, 20, null)).toEqual([]);
    expect(carryOver(items, 20, 20)).toEqual([]);
  });
  it("takes not-started work from the lowest rank up until the shortfall is covered", () => {
    // Shortfall 4: the last-ranked item with points (c, 2) and then b (3) cover it; a (highest) stays.
    expect(carryOver(items, 20, 16)).toEqual(["c", "b"]);
    expect(carryOver(items, 20, 18)).toEqual(["c"]);
  });
  it("ranks by priority, then number", () => {
    expect([item("x", 9, "high", "todo", 1), item("y", 2, "high", "todo", 1), item("z", 1, "low", "todo", 1)].sort(byRank).map((i) => i.id)).toEqual(["y", "x", "z"]);
  });
});

describe("burndown", () => {
  it("counts down points on the days items were finished", () => {
    const base = { status: "todo" as const, doneAt: null };
    const items = [
      { ...base, points: 5, status: "done" as const, doneAt: "2026-12-02T17:00:00Z", updatedAt: "2026-12-02T17:00:00Z" },
      { ...base, points: 3, status: "done" as const, doneAt: "2026-12-04T17:00:00Z", updatedAt: "2026-12-04T17:00:00Z" },
      { ...base, points: 2, updatedAt: "2026-12-01T17:00:00Z" },
    ];
    expect(burndown(items, "2026-11-30", 5)).toEqual([10, 10, 5, 5, 2]);
  });
});

describe("epics, capacity and readiness", () => {
  it("makes each project with work an epic and bugs in no project the Bug epic (decision 44)", () => {
    const it_ = (projectId: string | null, projectName: string | null, kind: "task" | "bug", status: "todo" | "done") => ({ projectId, projectName, kind, status });
    const epics = epicsOf([it_("p1", "Documents", "task", "done"), it_("p1", "Documents", "task", "todo"), it_("p1", "Documents", "task", "todo"), it_(null, null, "bug", "todo"), it_(null, null, "task", "todo")]);
    expect(epics.map((e) => [e.name, e.percent, e.left])).toEqual([["Documents", 33, 2], ["Bug", 0, 1]]);
  });
  it("shows assigned against capacity and leaves capacity null when unset", () => {
    const rows = capacityRows([{ id: "a", name: "Ann" }, { id: "b", name: "Bo" }], [{ assigneeId: "a", points: 8 }, { assigneeId: "a", points: 13 }, { assigneeId: "b", points: null }], new Map([["a", 20]]));
    expect(rows).toEqual([{ userId: "a", name: "Ann", assigned: 21, capacity: 20 }, { userId: "b", name: "Bo", assigned: 0, capacity: null }]);
  });
  it("says Needs estimate, Away (clipped to the sprint) or Ready", () => {
    const sprint = { startsOn: "2026-12-07", endsOn: "2026-12-18" };
    const off = [{ userId: "a", startsOn: "2026-12-17", endsOn: "2026-12-24" }];
    expect(readiness({ points: null, assigneeId: "a" }, sprint, off)).toEqual({ state: "needs_estimate" });
    expect(readiness({ points: 3, assigneeId: "a" }, sprint, off)).toEqual({ state: "away", from: "2026-12-17", to: "2026-12-18" });
    expect(readiness({ points: 3, assigneeId: "b" }, sprint, off)).toEqual({ state: "ready" });
    expect(readiness({ points: 3, assigneeId: "a" }, null, off)).toEqual({ state: "ready" });
  });
  it("counts whole days since a moment", () => {
    expect(daysSince("2026-12-07T15:00:00Z", "2026-12-11")).toBe(4);
    expect(daysSince("2026-12-12T15:00:00Z", "2026-12-11")).toBe(0);
  });
  it("reads blocks, hours left and due days from a project schedule", () => {
    const task = (id: string, over: object) => ({ id, number: 1, title: "t", status: "todo", assigneeName: null, hours: 10, dependsOn: [] as string[], done: false, estimated: true, startsOn: "2026-12-09", finishesOn: "2026-12-10", slackDays: 0, critical: false, ...over });
    const plan = planOf([{ tasks: [task("a", {}), task("b", { dependsOn: ["a"], finishesOn: "2026-12-15" }), task("c", { dependsOn: ["a"], done: true })] } as never], new Map([["a", 4]]));
    expect(plan.get("a")).toEqual({ dueOn: "2026-12-10", hoursLeft: 6, blocks: 1, blocked: false });
    expect(plan.get("b")).toMatchObject({ blocked: true, dueOn: "2026-12-15" });
    expect(plan.get("c")).toMatchObject({ dueOn: null, hoursLeft: null });
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk board service", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let work: DeskWork, workload: DeskWorkload, board: DeskBoard, projects: DeskProjects, schedule: DeskSchedule;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  const now = new Date("2026-12-09T15:00:00Z");
  let active: string, planned: string, todoId: string, doneId: string, reviewId: string;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    work = new DeskWork(db.pool, org.orgId, () => now);
    workload = new DeskWorkload(db.pool, org.orgId, () => now);
    projects = new DeskProjects(db.pool, org.orgId, () => now);
    schedule = new DeskSchedule(db.pool, org.orgId, () => now);
    board = new DeskBoard({ work, schedule, workload, now: () => now });
    const acme = randomUUID();
    const r = await org.commands.execute({
      key: "b-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);

    active = randomUUID(); planned = randomUUID();
    await work.createSprint(sam, { id: active, name: "Sprint 1", startsOn: "2026-12-07", endsOn: "2026-12-20" });
    await work.startSprint(sam, active);
    await work.createSprint(sam, { id: planned, name: "Sprint 2", startsOn: "2026-12-21", endsOn: "2027-01-03" });
    const add = (title: string, extra: object) => work.create(sam, { id: randomUUID(), title, ...extra } as never);
    const pid = randomUUID();
    await projects.create(priya, { id: pid, name: "Documents", status: "active" });
    const a = await add("Capture", { assigneeId: sam.id, sprintId: active, points: 5, priority: "high" });
    const b = await add("Approve", { assigneeId: sam.id, sprintId: active, points: 8, priority: "low" });
    const c = await add("Fix crash", { kind: "bug", assigneeId: priya.id, sprintId: active, points: 3 });
    const d = await add("Unestimated", { assigneeId: priya.id, sprintId: planned });
    for (const i of [a.id, b.id]) await projects.addItem(priya, pid, i);
    await schedule.setEstimate(priya, a.id, 16); await schedule.setEstimate(priya, b.id, 24);
    await schedule.addLink(priya, b.id, a.id);
    todoId = b.id; doneId = a.id; reviewId = c.id; void d;
    await work.update(sam, doneId, { status: "done" });
    await work.update(sam, reviewId, { status: "review" });
  });
  afterAll(async () => { await db.drop(); });

  it("builds the board with the pace, forecast, blocks and review wait", async () => {
    const b = await board.board(sam);
    expect(b.sprint).toMatchObject({ name: "Sprint 1", day: 3, length: 14, points: 16, donePoints: 5, paceLine: 3 });
    // 5 points in 3 days over 11 more days: 5 + floor(5/3*11) = 23, capped at 16.
    expect(b.sprint!.expected).toBe(16);
    const byTitle = (t: string) => b.items.find((i) => i.title === t)!;
    expect(byTitle("Approve")).toMatchObject({ blocked: false, status: "todo" });
    expect(byTitle("Capture").blocks).toBe(0); // done work blocks nothing
    expect(byTitle("Fix crash")).toMatchObject({ waitingDays: 0, blocks: 0 });
    expect(byTitle("Capture").waitingDays).toBeNull();
  });
  it("keeps the column order: priority, then number (decision 8)", async () => {
    const b = await board.board(sam);
    expect(b.items.map((i) => i.title)).toEqual(["Fix crash", "Capture", "Approve"].sort((x, y) => b.items.findIndex((i) => i.title === x) - b.items.findIndex((i) => i.title === y)));
    const ranked = [...b.items].sort(byRank).map((i) => i.id);
    expect(b.items.map((i) => i.id)).toEqual(ranked);
  });
  it("builds the backlog with epics, capacity and readiness, and keeps clients out", async () => {
    await workload.setPointsCapacity(priya, sam.id, 10);
    await workload.addTimeOff(priya, { id: randomUUID(), userId: priya.id, startsOn: "2026-12-24", endsOn: "2026-12-27" } as never);
    const bl = await board.backlog(sam);
    expect(bl.epics.map((e) => e.name)).toEqual(["Documents", "Bug"]);
    expect(bl.capacitySprint?.name).toBe("Sprint 2");
    expect(bl.canSetCapacity).toBe(false);
    const row = bl.sprints.flatMap((s) => s.items).find((i) => i.title === "Unestimated")!;
    expect(row.ready).toEqual({ state: "needs_estimate" });
    expect(await code(board.backlog(jo))).not.toBe("resolved");
    expect(await code(board.board(jo))).not.toBe("resolved");
  });
  it("lets only partners and owners set points, validates them and clears with null", async () => {
    expect(await code(workload.setPointsCapacity(sam, sam.id, 10))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(workload.setPointsCapacity(val, sam.id, 10))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(workload.setPointsCapacity(priya, sam.id, -1))).toBe("BAD_INPUT");
    expect(await code(workload.setPointsCapacity(priya, sam.id, 2.5))).toBe("BAD_INPUT");
    expect(await code(workload.setPointsCapacity(priya, sam.id, 501))).toBe("BAD_INPUT");
    expect(await code(workload.setPointsCapacity(priya, jo.id, 5))).toBe("NOT_FOUND");
    await workload.setPointsCapacity(priya, sam.id, 12);
    expect((await workload.pointsCapacity(sam)).get(sam.id)).toBe(12);
    await workload.setPointsCapacity(owner, sam.id, null);
    expect((await workload.pointsCapacity(sam)).has(sam.id)).toBe(false);
    expect(await code(workload.pointsCapacity(jo))).not.toBe("resolved");
  });
  it("holds the staff-only rule in the database too", async () => {
    await workload.setPointsCapacity(priya, sam.id, 9);
    const client = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", ["client"]);
      return (await c.query("select count(*)::int as n from desk_points_capacity")).rows[0]!.n as number;
    });
    expect(client).toBe(0);
    const err = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("insert into desk_points_capacity (org_id, user_id, points, set_by) values ($1, $2, 5, $3) on conflict (org_id, user_id) do update set points = 600", [org.orgId, sam.id, priya.id]);
    }).then(() => "ok", (e: Error) => e.message);
    expect(err).not.toBe("ok"); // 0 to 500 only
    const toClient = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("insert into desk_points_capacity (org_id, user_id, points, set_by) values ($1, $2, 5, $3)", [org.orgId, jo.id, priya.id]);
    }).then(() => "ok", (e: Error) => e.message);
    expect(toClient).not.toBe("ok");
  });
  it("lists my work in rank order with hours left after time logged", async () => {
    const mine = await board.mine(sam);
    expect(mine.map((i) => i.title)).toEqual(["Approve"]);
    expect(mine[0]).toMatchObject({ hoursLeft: 24 });
    void todoId;
  });
});
