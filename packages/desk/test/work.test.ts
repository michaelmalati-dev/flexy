// The board and backlog: sprints, work items, who may change them, and that a
// client login can't reach any of it, in the code or in the database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskTickets, DeskWork, createApi, type DeskUser, type WorkItem } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk work", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let work: DeskWork;
  let tickets: DeskTickets;
  let acme: string;
  let owner: DeskUser, sam: DeskUser, val: DeskUser, gone: DeskUser, jo: DeskUser;
  let ticketNumber: number;
  const clock = new Date("2026-12-09T15:00:00Z");

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    work = new DeskWork(db.pool, org.orgId, () => clock);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    acme = randomUUID();
    const r = await org.commands.execute({
      key: "w-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    gone = await auth.createUser({ email: "gone@taper.example", name: "Gone", role: "member", password: PW }, owner);
    await auth.disableUser(gone.id, owner, owner.id);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    ticketNumber = (await tickets.create(jo, { id: randomUUID(), subject: "Blank PDFs", body: "Help" })).number;
  });
  afterAll(async () => { await db.drop(); });

  const sprint = (by: DeskUser, name: string, extra: Record<string, unknown> = {}) =>
    work.createSprint(by, { id: randomUUID(), name, startsOn: "2026-12-07", endsOn: "2026-12-18", ...extra });
  const add = (by: DeskUser, title: string, extra: Record<string, unknown> = {}) =>
    work.create(by, { id: randomUUID(), title, ...extra });

  it("numbers items, defaults them into the backlog, and sorts by priority", async () => {
    const a = await add(sam, "Low thing", { priority: "low" });
    const b = await add(sam, "Urgent thing", { priority: "highest", kind: "bug", points: 3 });
    expect([a.number, b.number]).toEqual([1, 2]);
    expect(b).toMatchObject({ kind: "bug", status: "todo", sprintId: null, points: 3, createdByName: "Sam" });
    const backlog = await work.list(owner, { sprint: "backlog" });
    expect(backlog.map((i) => i.title)).toEqual(["Urgent thing", "Low thing"]);
    expect(await work.list(owner)).toEqual([]); // no active sprint yet
  });

  it("starts one sprint at a time and runs the board from the active one", async () => {
    const s1 = await sprint(sam, "Sprint 1", { goal: "Ship tickets" });
    const s2 = await sprint(sam, "Sprint 2");
    const i1 = await add(sam, "Board item", { sprintId: s1.id, priority: "high", points: 5 });
    const i2 = await add(sam, "Second", { sprintId: s1.id, points: 2 });
    expect((await work.board(owner)).sprint).toBeNull();
    await work.startSprint(sam, s1.id);
    expect(await code(work.startSprint(sam, s2.id))).toBe("SPRINT_ACTIVE");
    const board = await work.board(owner);
    expect(board.sprint).toMatchObject({ name: "Sprint 1", status: "active", items: 2, doneItems: 0, points: 7, donePoints: 0 });
    expect(board.items.map((i) => i.id)).toEqual([i1.id, i2.id]);
    // Starting it again changes nothing.
    expect((await work.startSprint(sam, s1.id)).status).toBe("active");

    // Move along the board, finish one.
    await work.update(sam, i1.id, { status: "in_progress", assigneeId: sam.id });
    const done = await work.update(sam, i1.id, { status: "done" });
    expect(done.doneAt).toBe(clock.toISOString());
    expect((await work.board(owner)).sprint).toMatchObject({ doneItems: 1, donePoints: 5 });
    expect((await work.board(sam, { mine: true })).items.map((i) => i.id)).toEqual([i1.id]);
    const detail = await work.get(i1.id, val);
    expect(detail.events.map((e) => [e.kind, e.from, e.to, e.actorName])).toEqual([
      ["status", "todo", "in_progress", "Sam"], ["assignee", null, "Sam", "Sam"], ["status", "in_progress", "done", "Sam"],
    ]);
    // Reopening clears the finished time.
    expect((await work.update(sam, i1.id, { status: "review" })).doneAt).toBeNull();
    await work.update(sam, i1.id, { status: "done" });

    // Completing: done stays, the rest move to the next sprint, back at todo.
    await work.update(sam, i2.id, { status: "in_progress" });
    expect(await code(work.completeSprint(sam, s1.id, { moveTo: s1.id }))).toBe("BAD_INPUT");
    const result = await work.completeSprint(sam, s1.id, { moveTo: s2.id });
    expect(result).toMatchObject({ moved: 1, sprint: { status: "completed", items: 1, doneItems: 1 } });
    const moved = (await work.get(i2.id, owner)).item;
    expect([moved.sprintId, moved.status]).toEqual([s2.id, "todo"]);
    expect(await code(work.completeSprint(sam, s1.id))).toBe("BAD_INPUT");
    // A finished sprint takes no new work and can't restart.
    expect(await code(add(sam, "Late", { sprintId: s1.id }))).toBe("SPRINT_COMPLETED");
    expect(await code(work.update(sam, i2.id, { sprintId: s1.id }))).toBe("SPRINT_COMPLETED");
    expect(await code(work.startSprint(sam, s1.id))).toBe("SPRINT_COMPLETED");
    // Sprint 2 can now start; list shows active first, then planned, then completed.
    await work.startSprint(sam, s2.id);
    expect((await work.sprints(owner)).map((s) => [s.name, s.status])).toEqual([["Sprint 2", "active"], ["Sprint 1", "completed"]]);
  });

  it("sends unfinished work back to the backlog, and a backlog item is never in progress", async () => {
    const active = (await work.board(owner)).sprint!;
    const it = await add(sam, "Rolls back", { sprintId: active.id });
    await work.update(sam, it.id, { status: "review" });
    const back = await work.update(sam, it.id, { sprintId: null });
    expect([back.sprintId, back.status]).toEqual([null, "todo"]);
    // Setting a status on a backlog item in the same change doesn't stick either.
    expect((await work.update(sam, it.id, { status: "in_progress" })).status).toBe("todo");
    const s = await sprint(sam, "Later");
    await work.completeSprint(sam, active.id); // to the backlog this time
    expect((await work.list(owner, { sprint: "backlog" })).every((i) => i.sprintId === null && (i.status === "todo" || i.status === "done"))).toBe(true);
    expect((await work.list(owner, { sprint: s.id })).length).toBe(0);
  });

  it("lets viewers read and nobody else outside the team touch anything", async () => {
    const it = await add(sam, "Guarded");
    for (const [name, call] of [
      ["create", () => add(val, "x")],
      ["update", () => work.update(val, it.id, { status: "done" })],
      ["sprint", () => sprint(val, "x")],
      ["start", () => work.startSprint(val, randomUUID())],
    ] as const) expect(await code(call()), name).toBe("ROLE_NOT_ALLOWED");
    expect((await work.get(it.id, val)).item.title).toBe("Guarded");
    for (const call of [() => work.board(jo), () => work.list(jo), () => work.get(it.id, jo), () => work.sprints(jo), () => add(jo, "x"), () => work.update(jo, it.id, { status: "done" })]) {
      expect(await code(call())).toBe("ROLE_NOT_ALLOWED");
    }
  });

  it("assigns only active team logins and checks its input", async () => {
    expect(await code(add(sam, "x", { assigneeId: jo.id }))).toBe("BAD_INPUT");
    expect(await code(add(sam, "x", { assigneeId: gone.id }))).toBe("BAD_INPUT");
    expect(await code(add(sam, " "))).toBe("BAD_INPUT");
    expect(await code(add(sam, "x", { kind: "epic" }))).toBe("BAD_INPUT");
    expect(await code(add(sam, "x", { points: 1.5 }))).toBe("BAD_INPUT");
    expect(await code(add(sam, "x", { points: 101 }))).toBe("BAD_INPUT");
    expect(await code(add(sam, "x", { sprintId: randomUUID() }))).toBe("NOT_FOUND");
    expect(await code(work.createSprint(sam, { id: randomUUID(), name: "Backwards", startsOn: "2026-12-18", endsOn: "2026-12-07" }))).toBe("BAD_INPUT");
    expect(await code(work.createSprint(sam, { id: randomUUID(), name: "Bad date", startsOn: "tomorrow", endsOn: "2026-12-07" }))).toBe("BAD_INPUT");
    expect(await code(work.get("nope", owner))).toBe("BAD_INPUT");
    expect(await code(work.get(randomUUID(), owner))).toBe("NOT_FOUND");
  });

  it("links an item to a ticket by number, and adds nothing when a request is sent twice", async () => {
    const wid = randomUUID();
    const first = await work.create(sam, { id: wid, title: "Fix blank PDFs", ticketNumber });
    expect(first.ticketNumber).toBe(ticketNumber);
    const again = await work.create(sam, { id: wid, title: "Fix blank PDFs", ticketNumber });
    expect(again.number).toBe(first.number);
    expect(await code(work.create(owner, { id: wid, title: "Mine now" }))).toBe("ID_TAKEN");
    expect(await code(add(sam, "x", { ticketNumber: 9999 }))).toBe("NOT_FOUND");
    // A refused request doesn't use up a number.
    expect((await add(sam, "Next")).number).toBe(first.number + 1);
    const sid = randomUUID();
    await work.createSprint(sam, { id: sid, name: "Once", startsOn: "2026-12-07", endsOn: "2026-12-18" });
    await work.createSprint(sam, { id: sid, name: "Once", startsOn: "2026-12-07", endsOn: "2026-12-18" });
    expect((await work.sprints(owner)).filter((s) => s.name === "Once")).toHaveLength(1);
  });

  describe("in the database itself", () => {
    const asScope = <T>(scope: string | null, run: (q: (sql: string, p?: unknown[]) => Promise<Record<string, unknown>[]>) => Promise<T>) =>
      appTransaction(db.pool, org.orgId, async (c) => {
        if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
        return run(async (sql, p = []) => (await c.query(sql, p)).rows);
      });

    it("shows a client session, or one with no scope, no work at all", async () => {
      expect((await asScope("staff", (q) => q("select 1 from desk_work_item"))).length).toBeGreaterThan(0);
      for (const scope of [acme, null]) {
        expect(await asScope(scope, (q) => q("select 1 from desk_work_item"))).toHaveLength(0);
        expect(await asScope(scope, (q) => q("select 1 from desk_sprint"))).toHaveLength(0);
        expect(await asScope(scope, (q) => q("select 1 from desk_work_event"))).toHaveLength(0);
      }
      expect(await code(asScope(acme, (q) => q(
        "insert into desk_work_item (id, org_id, number, title, created_by) values ($1, $2, 9000, 'x', $3)", [randomUUID(), org.orgId, sam.id])))).toMatch(/DESK_SCOPE|row-level security/);
    });

    it("refuses a client login creating work or being assigned it, and keeps one active sprint and the history append-only", async () => {
      const insert = "insert into desk_work_item (id, org_id, number, title, created_by, assignee_id) values ($1, $2, $3, 'x', $4, $5)";
      expect(await code(asScope("staff", (q) => q(insert, [randomUUID(), org.orgId, 9001, jo.id, null])))).toMatch(/DESK_SCOPE/);
      expect(await code(asScope("staff", (q) => q(insert, [randomUUID(), org.orgId, 9002, sam.id, jo.id])))).toMatch(/DESK_SCOPE/);
      await work.startSprint(sam, (await sprint(sam, "DB sprint")).id);
      expect((await work.board(owner)).sprint).not.toBeNull();
      expect(await code(db.owner.query(
        "insert into desk_sprint (id, org_id, name, starts_on, ends_on, status, started_at) values ($1, $2, 'Second active', '2026-12-07', '2026-12-18', 'active', now())",
        [randomUUID(), org.orgId]))).toMatch(/desk_sprint_one_active/);
      expect(await code(db.owner.query("update desk_work_event set to_value = 'x'"))).toMatch(/APPEND_ONLY/);
      expect(await code(db.owner.query("delete from desk_work_event"))).toMatch(/APPEND_ONLY/);
      expect(await code(db.owner.query("truncate desk_work_event cascade"))).toMatch(/APPEND_ONLY/);
    });
  });

  it("serves work through the API, to the team only", async () => {
    const api = createApi(auth, { secureCookies: false }, { work });
    const login = async (email: string) => {
      const r = await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } });
      return (r.headers["set-cookie"] ?? "").split(";")[0]!;
    };
    const call = (cookie: string, method: string, path: string, body?: unknown, query?: Record<string, string>) =>
      api({ method, path, body, ...(query ? { query } : {}), headers: { host: "x", cookie, ...(body ? { "content-type": "application/json" } : {}) } });
    const samC = await login("sam@taper.example"), valC = await login("val@taper.example"), joC = await login("jo@acme.example");

    const wid = randomUUID();
    const created = await call(samC, "POST", "/api/work/items", { id: wid, title: "Via the API", kind: "bug" });
    expect(created.status).toBe(201);
    expect((await call(samC, "POST", `/api/work/items/${wid}`, { status: "todo", points: 2 })).status).toBe(200);
    expect(((await call(valC, "GET", `/api/work/items/${wid}`)).body as { item: WorkItem }).item.points).toBe(2);
    expect((await call(valC, "POST", `/api/work/items/${wid}`, { points: 3 })).status).toBe(403);
    expect((await call(joC, "GET", "/api/work/board")).status).toBe(403);
    expect((await call(joC, "GET", "/api/work/items", undefined, { sprint: "all" })).status).toBe(403);
    expect((await call(joC, "POST", "/api/work/items", { id: randomUUID(), title: "x" })).status).toBe(403);
    expect((await call(samC, "GET", "/api/work/items", undefined, { sprint: "backlog" })).status).toBe(200);
    const none = await call(samC, "POST", `/api/work/sprints/${randomUUID()}/start`, {});
    expect(none.status).toBe(404);
    // The earlier test left a sprint active; this one can't start.
    const busy = await call(samC, "POST", "/api/work/sprints", { id: randomUUID(), name: "API sprint", startsOn: "2026-12-21", endsOn: "2026-12-31" });
    expect(busy.status).toBe(201);
    const sid = (busy.body as { sprint: { id: string } }).sprint.id;
    const conflict = await call(samC, "POST", `/api/work/sprints/${sid}/start`, {});
    expect([conflict.status, (conflict.body as { error: string }).error]).toEqual([409, "SPRINT_ACTIVE"]);
  });
});
