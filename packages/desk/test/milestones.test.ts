// Milestones (decision 37): dated goals inside a project, reached when their
// work is done, forecast from the Schedule, shown on the Roadmap.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskMilestones, DeskProjects, DeskRoadmap, DeskSchedule, DeskWork, createApi, milestoneState, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("milestoneState", () => {
  const sched = { tasks: [
    { id: "a", done: true, finishesOn: "2026-12-01" }, { id: "b", done: true, finishesOn: "2026-12-04" },
    { id: "c", done: false, finishesOn: "2026-12-18" },
  ] } as never;
  it("is reached when every item is done, on the last one's day", () => {
    expect(milestoneState({ dueOn: "2026-12-10", markedOn: null, itemIds: ["a", "b"] }, sched, "2026-12-09"))
      .toMatchObject({ state: "reached", reachedOn: "2026-12-04", forecastOn: null, doneItems: 2 });
  });
  it("is late when an open item is forecast past the date, missed once the date has passed", () => {
    expect(milestoneState({ dueOn: "2026-12-15", markedOn: null, itemIds: ["a", "c"] }, sched, "2026-12-09"))
      .toMatchObject({ state: "late", forecastOn: "2026-12-18", daysLate: 3, doneItems: 1 });
    expect(milestoneState({ dueOn: "2026-12-20", markedOn: null, itemIds: ["c"] }, sched, "2026-12-09")).toMatchObject({ state: "on_track", daysLate: null });
    expect(milestoneState({ dueOn: "2026-12-05", markedOn: null, itemIds: ["c"] }, sched, "2026-12-09")).toMatchObject({ state: "missed", daysLate: 13 });
  });
  it("with no items, is reached only when marked", () => {
    expect(milestoneState({ dueOn: "2026-12-20", markedOn: null, itemIds: [] }, sched, "2026-12-09")).toMatchObject({ state: "on_track", forecastOn: null });
    expect(milestoneState({ dueOn: "2026-12-01", markedOn: null, itemIds: [] }, sched, "2026-12-09")).toMatchObject({ state: "missed", daysLate: 8 });
    expect(milestoneState({ dueOn: "2026-12-01", markedOn: "2026-12-02", itemIds: [] }, sched, "2026-12-09")).toMatchObject({ state: "reached", reachedOn: "2026-12-02" });
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk milestones", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let ms: DeskMilestones;
  let projects: DeskProjects;
  let work: DeskWork;
  let owner: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let banking: string, docs: string;
  const items: Record<string, string> = {};
  const now = new Date("2026-12-09T15:00:00Z"); // Wednesday

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    ms = new DeskMilestones(db.pool, org.orgId, () => now);
    projects = new DeskProjects(db.pool, org.orgId, () => now);
    work = new DeskWork(db.pool, org.orgId, () => now);
    const schedule = new DeskSchedule(db.pool, org.orgId, () => now);
    const acme = randomUUID();
    const r = await org.commands.execute({
      key: "m-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);

    banking = randomUUID();
    await projects.create(sam, { id: banking, name: "Banking", status: "active", startsOn: "2026-12-09", targetOn: "2027-01-29" });
    docs = randomUUID();
    await projects.create(sam, { id: docs, name: "Documents", status: "active", startsOn: "2026-12-01", targetOn: "2027-03-01" });
    // Feeds: 3 days (Dec 9 to 11); Matching: 5 days (Dec 9 to 15); Done already: Setup.
    for (const [key, title, hours, project] of [["feeds", "Feeds", 24, banking], ["match", "Matching", 40, banking], ["setup", "Setup", 8, banking], ["tmpl", "Templates", 8, docs]] as const) {
      const it = await work.create(sam, { id: randomUUID(), title });
      await projects.addItem(sam, project, it.id);
      await schedule.setEstimate(sam, it.id, hours);
      items[key] = it.id;
    }
    await work.update(sam, items.setup!, { status: "done" });
  });
  afterAll(async () => { await db.drop(); });

  it("adds a milestone with work, forecast from the schedule; a retried add adds nothing", async () => {
    const req = { id: randomUUID(), name: "Feeds live", dueOn: "2026-12-14", itemIds: [items.feeds, items.setup] };
    const m = await ms.create(sam, banking, req);
    expect(m).toMatchObject({ name: "Feeds live", dueOn: "2026-12-14", state: "on_track", forecastOn: "2026-12-11", doneItems: 1, markedReached: false });
    expect(m.items.map((i) => i.title)).toEqual(["Feeds", "Setup"]);
    await ms.create(sam, banking, req);
    expect(await ms.list(val, banking)).toHaveLength(1);
  });

  it("is forecast late when its work runs past its date", async () => {
    // Matching runs beside Feeds: five working days from Wed Dec 9 is Tue Dec 15.
    const m = await ms.create(sam, banking, { id: randomUUID(), name: "Matching done", dueOn: "2026-12-14", itemIds: [items.match] });
    expect(m).toMatchObject({ state: "late", forecastOn: "2026-12-15", daysLate: 1 });
    // Moving the date fixes it; a stale version is refused.
    expect(await code(ms.update(sam, m.id, { dueOn: "2026-12-21", expectedVersion: m.version + 1 }))).toBe("VERSION_STALE");
    expect(await ms.update(sam, m.id, { dueOn: "2026-12-21", expectedVersion: m.version })).toMatchObject({ state: "on_track", daysLate: null });
  });

  it("keeps work in its own project and in one milestone", async () => {
    const [feeds] = (await ms.list(val, banking)).filter((m) => m.name === "Feeds live");
    // Another project's item, and an item already in another milestone, are refused.
    expect(await code(ms.create(sam, banking, { id: randomUUID(), name: "X", dueOn: "2027-01-05", itemIds: [items.tmpl] }))).toBe("BAD_INPUT");
    expect(await code(ms.create(sam, banking, { id: randomUUID(), name: "X", dueOn: "2027-01-05", itemIds: [items.feeds] }))).toBe("BAD_INPUT");
    // The database holds the same line.
    const direct = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("update desk_work_item set milestone_id = $1 where id = $2", [feeds!.id, items.tmpl]);
    }).then(() => "resolved", (e: Error) => e.message);
    expect(direct).toMatch(/only be in a milestone of its own project/);
    // An item that leaves the project leaves the milestone.
    await projects.moveItem(sam, items.feeds!, docs);
    const after = (await ms.list(val, banking)).find((m) => m.id === feeds!.id)!;
    expect(after.items.map((i) => i.title)).toEqual(["Setup"]);
    expect(after).toMatchObject({ state: "reached", reachedOn: expect.any(String) }); // what's left is all done
    await projects.moveItem(sam, items.feeds!, banking);
    expect((await ms.update(sam, feeds!.id, { itemIds: [items.feeds, items.setup] })).state).toBe("on_track");
  });

  it("is marked reached by hand only when it has no work", async () => {
    const m = await ms.create(sam, banking, { id: randomUUID(), name: "Contract signed", dueOn: "2026-12-01" });
    expect(m).toMatchObject({ state: "missed", daysLate: 8 });
    const r = await ms.update(sam, m.id, { reached: true });
    expect(r).toMatchObject({ state: "reached", reachedOn: "2026-12-09", markedReached: true });
    expect(await ms.update(sam, m.id, { reached: false })).toMatchObject({ state: "missed", markedReached: false });
    const [withWork] = (await ms.list(val, banking)).filter((x) => x.name === "Matching done");
    expect(await code(ms.update(sam, withWork!.id, { reached: true }))).toBe("DOCUMENT_STATE");
    // Giving a marked milestone work clears the mark: from then on its work decides.
    await ms.update(sam, m.id, { reached: true });
    const signOff = await work.create(sam, { id: randomUUID(), title: "Sign-off" });
    await projects.addItem(sam, banking, signOff.id);
    expect(await ms.update(sam, m.id, { itemIds: [signOff.id] })).toMatchObject({ state: "missed", markedReached: false, reachedOn: null });
    await ms.update(sam, m.id, { itemIds: [] });
  });

  it("removes a milestone and leaves its work in the project", async () => {
    const m = await ms.create(sam, docs, { id: randomUUID(), name: "Gone", dueOn: "2027-02-01", itemIds: [items.tmpl] });
    await ms.remove(sam, m.id);
    expect(await ms.list(val, docs)).toEqual([]);
    expect((await projects.get(docs, val)).items.map((i) => i.title)).toContain("Templates");
  });

  it("shows milestones on the roadmap, soonest first, with how many are behind", async () => {
    const r = await new DeskRoadmap(db.pool, org.orgId, () => now).get(val);
    const b = r.projects.find((p) => p.name === "Banking")!;
    expect(b.milestones.map((m) => [m.name, m.state])).toEqual([["Contract signed", "missed"], ["Feeds live", "on_track"], ["Matching done", "on_track"]]);
    expect(r.upcoming.map((m) => m.name)).toEqual(["Contract signed", "Feeds live", "Matching done"]);
    expect(r.upcoming[0]).toMatchObject({ projectName: "Banking", items: 0 });
    expect(r.behindCount).toBe(1);
    expect(r.from <= "2026-12-01").toBe(true);
  });

  it("lets viewers read and members change; clients see nothing", async () => {
    expect(await code(ms.create(val, banking, { id: randomUUID(), name: "No", dueOn: "2027-01-01" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(ms.list(jo, banking))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(ms.create(sam, banking, { id: randomUUID(), name: " ", dueOn: "2027-01-01" }))).toBe("BAD_INPUT");
    expect(await code(ms.create(sam, banking, { id: randomUUID(), name: "Bad date", dueOn: "soon" }))).toBe("BAD_INPUT");
    expect(await code(ms.list(val, randomUUID()))).toBe("NOT_FOUND");
    const seen = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", [jo.partyId]);
      return (await c.query("select count(*)::int as n from desk_milestone")).rows[0]!.n as number;
    }, { readOnly: true });
    expect(seen).toBe(0);
  });

  it("serves milestones over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { milestones: ms });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "sam@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const c = await api({ method: "POST", path: `/api/projects/${docs}/milestones`, headers: hc, body: { id: randomUUID(), name: "Handover", dueOn: "2027-02-15", itemIds: [items.tmpl] } });
    expect(c.status).toBe(201);
    const mid = (c.body as { milestone: { id: string; version: number } }).milestone.id;
    const u = await api({ method: "POST", path: `/api/milestones/${mid}`, headers: hc, body: { name: "Handover to Acme" } });
    expect((u.body as { milestone: { name: string } }).milestone.name).toBe("Handover to Acme");
    const l = await api({ method: "GET", path: `/api/projects/${docs}/milestones`, headers: hc, body: undefined });
    expect((l.body as { milestones: unknown[] }).milestones).toHaveLength(1);
    expect((await api({ method: "POST", path: `/api/milestones/${mid}/delete`, headers: hc, body: {} })).status).toBe(200);
  });
});
