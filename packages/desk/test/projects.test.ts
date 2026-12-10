// Projects: creating and editing, adding work, progress/hours/health worked out
// on read, and that only the right people can see or change them, in the code
// and in the database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskProjects, DeskSchedule, DeskTime, DeskWork, createApi, healthOf, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("healthOf", () => {
  const base = { status: "active" as const, targetOn: "2026-12-31", progress: 50, hoursUsed: 50, budgetHours: 100 };
  it("is on track, at risk or late", () => {
    expect(healthOf(base, "2026-12-09")).toBe("on_track");
    expect(healthOf({ ...base, hoursUsed: 80 }, "2026-12-09")).toBe("at_risk");
    expect(healthOf(base, "2027-01-02")).toBe("late");
    expect(healthOf({ ...base, budgetHours: null, hoursUsed: 500 }, "2026-12-09")).toBe("on_track");
  });
  it("keeps planned and done as they are", () => {
    expect(healthOf({ ...base, status: "planned" }, "2027-06-01")).toBe("planned");
    expect(healthOf({ ...base, status: "done" }, "2027-06-01")).toBe("done");
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk projects", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let projects: DeskProjects, work: DeskWork, time: DeskTime;
  let acme: string;
  let owner: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  const now = new Date("2026-12-09T15:00:00Z");

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    projects = new DeskProjects(db.pool, org.orgId, () => now);
    work = new DeskWork(db.pool, org.orgId, () => now);
    time = new DeskTime(db.pool, org.orgId, () => now);
    acme = randomUUID();
    const r = await org.commands.execute({
      key: "p-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("creates a project, and a retry adds nothing", async () => {
    const pid = randomUUID();
    const input = { id: pid, name: "Banking", ownerId: sam.id, partyId: acme, startsOn: "2026-12-01", targetOn: "2027-03-17", budgetHours: 120, status: "active" };
    const p = await projects.create(sam, input);
    expect(p).toMatchObject({ name: "Banking", ownerName: "Sam", companyName: "Acme Corp", status: "active", budgetHours: 120, items: 0, progress: 0, hoursUsed: 0, health: "on_track" });
    expect((await projects.create(sam, input)).id).toBe(pid);
    expect(await code(projects.create(owner, input))).toBe("ID_TAKEN");
    expect((await projects.list(val)).filter((x) => x.id === pid)).toHaveLength(1);
  });

  it("checks the input", async () => {
    const base = { id: randomUUID(), name: "X" };
    expect(await code(projects.create(sam, { ...base, name: " " }))).toBe("BAD_INPUT");
    expect(await code(projects.create(sam, { ...base, id: "nope" }))).toBe("BAD_INPUT");
    expect(await code(projects.create(sam, { ...base, startsOn: "2026-12-10", targetOn: "2026-12-01" }))).toBe("BAD_INPUT");
    expect(await code(projects.create(sam, { ...base, budgetHours: 0 }))).toBe("BAD_INPUT");
    expect(await code(projects.create(sam, { ...base, status: "later" }))).toBe("BAD_INPUT");
    expect(await code(projects.create(sam, { ...base, ownerId: jo.id }))).toBe("BAD_INPUT");
    expect(await code(projects.create(sam, { ...base, partyId: randomUUID() }))).toBe("BAD_INPUT");
  });

  it("works out progress, hours and health from the work", async () => {
    const pid = randomUUID();
    await projects.create(sam, { id: pid, name: "Documents", status: "active", budgetHours: 10, targetOn: "2027-01-31" });
    const a = await work.create(sam, { id: randomUUID(), title: "A" });
    const b = await work.create(sam, { id: randomUUID(), title: "B" });
    await projects.addItem(sam, pid, a.id);
    let p = await projects.addItem(sam, pid, b.id);
    expect(p).toMatchObject({ items: 2, doneItems: 0, progress: 0 });
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-09", minutes: 150, workItemId: a.id });
    await work.update(sam, a.id, { sprintId: null, status: "done" });
    p = (await projects.get(pid, sam)).project;
    expect(p).toMatchObject({ doneItems: 1, progress: 50, hoursUsed: 2.5, health: "on_track" });
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-09", minutes: 300, workItemId: b.id });
    expect((await projects.get(pid, sam)).project).toMatchObject({ hoursUsed: 7.5, health: "at_risk" });
    const detail = await projects.get(pid, sam);
    expect(detail.items.map((i) => i.title)).toEqual(["A", "B"]);
    expect(detail.available.some((i) => i.id === a.id)).toBe(false);
  });

  it("uses points when every item has them", async () => {
    const pid = randomUUID();
    await projects.create(sam, { id: pid, name: "Pointed" });
    const a = await work.create(sam, { id: randomUUID(), title: "Big", points: 8 });
    const b = await work.create(sam, { id: randomUUID(), title: "Small", points: 2 });
    await projects.addItem(sam, pid, a.id); await projects.addItem(sam, pid, b.id);
    await work.update(sam, a.id, { status: "done" });
    expect((await projects.get(pid, sam)).project.progress).toBe(80); // 8 of 10 points
  });

  it("moves work in and out, and keeps an item in one project", async () => {
    const p1 = randomUUID(), p2 = randomUUID();
    await projects.create(sam, { id: p1, name: "One" }); await projects.create(sam, { id: p2, name: "Two" });
    const w = await work.create(sam, { id: randomUUID(), title: "Shared" });
    await projects.addItem(sam, p1, w.id);
    expect(await code(projects.addItem(sam, p2, w.id))).toBe("BAD_INPUT");
    expect((await projects.removeItem(sam, p1, w.id)).items).toBe(0);
    expect((await projects.addItem(sam, p2, w.id)).items).toBe(1);
    expect(await code(projects.addItem(sam, randomUUID(), w.id))).toBe("NOT_FOUND");
    expect(await code(projects.addItem(sam, p1, randomUUID()))).toBe("NOT_FOUND");
  });

  it("moves an item straight from one project to another, dropping its links there", async () => {
    const p1 = randomUUID(), p2 = randomUUID();
    await projects.create(sam, { id: p1, name: "Wave 1" }); await projects.create(sam, { id: p2, name: "Wave 2" });
    const a = await work.create(sam, { id: randomUUID(), title: "Export" });
    const b = await work.create(sam, { id: randomUUID(), title: "Import" });
    await projects.addItem(sam, p1, a.id); await projects.addItem(sam, p1, b.id);
    await new DeskSchedule(db.pool, org.orgId).addLink(sam, b.id, a.id);
    expect((await work.get(b.id, sam)).item).toMatchObject({ projectId: p1, projectName: "Wave 1" });
    expect(await projects.moveItem(sam, b.id, p2)).toEqual({ projectId: p2 });
    expect((await work.get(b.id, sam)).item).toMatchObject({ projectId: p2, projectName: "Wave 2" });
    expect(Number((await db.owner.query("select count(*) from desk_work_dependency where item_id = $1", [b.id])).rows[0]!.count)).toBe(0);
    expect(await projects.moveItem(sam, b.id, p2)).toEqual({ projectId: p2 }); // already there: nothing changes
    expect(await projects.moveItem(sam, b.id, null)).toEqual({ projectId: null });
    expect(await code(projects.moveItem(sam, b.id, randomUUID()))).toBe("NOT_FOUND");
    expect(await code(projects.moveItem(val, b.id, p1))).toBe("ROLE_NOT_ALLOWED");
  });

  it("edits, refuses a stale version, and marks a project done", async () => {
    const pid = randomUUID();
    const p = await projects.create(sam, { id: pid, name: "Edit me" });
    const e = await projects.update(sam, pid, { name: "Edited", targetOn: "2027-02-01", expectedVersion: p.version });
    expect(e).toMatchObject({ name: "Edited", targetOn: "2027-02-01", version: p.version + 1 });
    expect(await code(projects.update(sam, pid, { name: "Again", expectedVersion: p.version }))).toBe("VERSION_STALE");
    expect((await projects.update(sam, pid, { status: "done" })).health).toBe("done");
    expect((await projects.update(sam, pid, { targetOn: null })).targetOn).toBeNull();
    expect(await code(projects.update(sam, randomUUID(), { name: "x" }))).toBe("NOT_FOUND");
  });

  it("lists by status", async () => {
    const done = await projects.list(sam, { status: "done" });
    expect(done.length).toBeGreaterThan(0);
    expect(done.every((x) => x.status === "done")).toBe(true);
  });

  it("lets viewers read but not change, and keeps clients out", async () => {
    const pid = (await projects.list(sam))[0]!.id;
    expect((await projects.get(pid, val)).project.id).toBe(pid);
    expect(await code(projects.create(val, { id: randomUUID(), name: "Nope" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(projects.update(val, pid, { name: "Nope" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(projects.addItem(val, pid, randomUUID()))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(projects.list(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(projects.get(pid, jo))).toBe("ROLE_NOT_ALLOWED");
  });

  it("shows a client session or an unscoped session no projects at the database", async () => {
    const count = (scope: string | null) => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return Number((await c.query("select count(*) as n from desk_project")).rows[0]!.n);
    }, { readOnly: true });
    expect(await count("staff")).toBeGreaterThan(0);
    expect(await count(null)).toBe(0);
    expect(await count(acme)).toBe(0);
  });

  it("serves the routes", async () => {
    const api = createApi(auth, { secureCookies: false }, { projects });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "sam@taper.example", password: PW } });
    const cookie = String(si.headers["set-cookie"]).split(";")[0]!;
    const hc = { ...h, cookie };
    const pid = randomUUID();
    const made = await api({ method: "POST", path: "/api/projects", headers: hc, body: { id: pid, name: "Via API", budgetHours: 40 } });
    expect(made.status).toBe(201);
    const got = await api({ method: "GET", path: `/api/projects/${pid}`, headers: hc, body: undefined });
    expect(got.status).toBe(200);
    expect((got.body as { project: { name: string } }).project.name).toBe("Via API");
    const upd = await api({ method: "POST", path: `/api/projects/${pid}`, headers: hc, body: { status: "active" } });
    expect((upd.body as { project: { status: string } }).project.status).toBe("active");
    const list = await api({ method: "GET", path: "/api/projects", headers: hc, query: { status: "active" }, body: undefined });
    expect((list.body as { projects: unknown[] }).projects.length).toBeGreaterThan(0);
    const bad = await api({ method: "POST", path: "/api/projects", headers: hc, body: { id: randomUUID(), name: "" } });
    expect(bad.status).toBe(400);
    const anon = await api({ method: "GET", path: "/api/projects", headers: h, body: undefined });
    expect(anon.status).toBe(401);
  });
});
