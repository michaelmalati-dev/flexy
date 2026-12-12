// Weekly updates: drafting from live data, saving, publishing, and that only
// the right people can do each, in the code and in the database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskIdeas, DeskProjects, DeskTickets, DeskTime, DeskUpdates, DeskWork, createApi, decisionLine, mondayOf, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("mondayOf", () => {
  it("finds the Monday on or before a date", () => {
    expect(mondayOf("2026-12-09")).toBe("2026-12-07");
    expect(mondayOf("2026-12-07")).toBe("2026-12-07");
    expect(mondayOf("2026-12-13")).toBe("2026-12-07");
    expect(mondayOf("2026-12-14")).toBe("2026-12-14");
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk updates", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let updates: DeskUpdates;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  const now = new Date("2026-12-09T15:00:00Z"); // Wednesday
  const W = "2026-12-07";

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    updates = new DeskUpdates(db.pool, org.orgId, () => now);
    const work = new DeskWork(db.pool, org.orgId, () => now);
    const projects = new DeskProjects(db.pool, org.orgId, () => now);
    const time = new DeskTime(db.pool, org.orgId, () => now);
    const tickets = new DeskTickets(db.pool, org.orgId, () => now);
    const acme = randomUUID();
    const r = await org.commands.execute({
      key: "u-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);

    // This week: one item finished, one in the active sprint, one ticket, some time, one late project, one on track.
    const sp = randomUUID();
    await work.createSprint(sam, { id: sp, name: "S1", startsOn: "2026-12-07", endsOn: "2026-12-18" });
    await work.startSprint(sam, sp);
    const done = await work.create(sam, { id: randomUUID(), title: "Ship bills", sprintId: sp });
    await work.update(sam, done.id, { status: "done" });
    await work.create(sam, { id: randomUUID(), title: "Pay in batches", sprintId: sp, priority: "high" });
    await tickets.create(jo, { id: randomUUID(), subject: "Help", body: "Hello" });
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-08", minutes: 150, workItemId: done.id });
    await projects.create(priya, { id: randomUUID(), name: "Banking", status: "active", targetOn: "2026-12-01" });
    await projects.create(priya, { id: randomUUID(), name: "Documents", status: "active", targetOn: "2027-03-01" });
  });
  afterAll(async () => { await db.drop(); });

  it("drafts the week from live data and saves nothing", async () => {
    const d = await updates.draft(sam);
    expect(d.weekStart).toBe(W);
    expect(d.stats).toEqual({ tasksFinished: 1, newTickets: 1, hoursLogged: 2.5, projectsActive: 2, onTrack: 1, atRisk: 0, late: 1, forecast: null });
    expect(d.content).toMatchObject({ health: "late", done: ["TD-1 Ship bills"], next: ["TD-2 Pay in batches"], decisions: [] });
    expect(d.content.summary).toBe("1 of 2 active projects are on track and 1 late.");
    expect(d.content.risks).toEqual(["Banking is past its target date (2026-12-01)."]);
    expect(d.existingId).toBeNull();
    expect(await updates.list(sam)).toEqual([]);
    expect((await updates.draft(sam, { weekStart: "2026-12-16" })).weekStart).toBe("2026-12-14");
    expect(await code(updates.draft(sam, { weekStart: "soon" }))).toBe("BAD_INPUT");
  });

  it("saves a draft, edits it with a version check, and a retry changes nothing", async () => {
    const d = await updates.draft(sam);
    const uid = randomUUID();
    const first = await updates.save(sam, { id: uid, weekStart: W, ...d.content, decisions: ["Approve bills from a phone?"] });
    expect(first).toMatchObject({ status: "draft", weekStart: W, version: 1, createdByName: "Sam", decisions: ["Approve bills from a phone?"] });
    expect((await updates.draft(sam)).existingId).toBe(uid);
    const edited = await updates.save(sam, { id: uid, weekStart: W, ...d.content, summary: "Edited summary.", done: ["TD-1 Ship bills", "  ", "Tax rules live"], expectedVersion: 1 });
    expect(edited).toMatchObject({ summary: "Edited summary.", version: 2, done: ["TD-1 Ship bills", "Tax rules live"] });
    expect(await code(updates.save(sam, { id: uid, weekStart: W, ...d.content, expectedVersion: 1 }))).toBe("VERSION_STALE");
    expect(await code(updates.save(sam, { id: randomUUID(), weekStart: W, ...d.content }))).toBe("ID_TAKEN");
  });

  it("checks the input", async () => {
    const ok = { id: randomUUID(), weekStart: "2026-12-14", health: "on_track", summary: "Fine." };
    expect(await code(updates.save(sam, { ...ok, weekStart: "2026-12-15" }))).toBe("BAD_INPUT"); // not a Monday
    expect(await code(updates.save(sam, { ...ok, health: "great" }))).toBe("BAD_INPUT");
    expect(await code(updates.save(sam, { ...ok, summary: " " }))).toBe("BAD_INPUT");
    expect(await code(updates.save(sam, { ...ok, done: "x" }))).toBe("BAD_INPUT");
    expect(await code(updates.save(sam, { ...ok, risks: Array.from({ length: 21 }, (_, i) => `r${i}`) }))).toBe("BAD_INPUT");
    expect(await code(updates.save(sam, { ...ok, next: ["x".repeat(301)] }))).toBe("BAD_INPUT");
    expect(await code(updates.save(sam, { ...ok, id: "nope" }))).toBe("BAD_INPUT");
  });

  it("words a decision line (B4 slice 12)", () => {
    expect(decisionLine("Approve bills from a phone", 6, 3, 2)).toBe("Approve bills from a phone: 6 tickets from 3 clients, 2 weeks of work.");
    expect(decisionLine("Statements", 1, 1, 1)).toBe("Statements: 1 ticket from 1 client, 1 week of work.");
    expect(decisionLine("Multi-currency", 0, 0, 2.5)).toBe("Multi-currency: no tickets yet, 2.5 weeks of work.");
  });

  it("drafts Decisions we need from ideas waiting for one, best score first, and gives the week's numbers to readers", async () => {
    const ideas = new DeskIdeas(db.pool, org.orgId, () => now);
    await ideas.create(sam, { id: randomUUID(), title: "Low idea", problem: "p", reach: 1, impact: 1, sure: 1, weeks: 1 });
    await ideas.create(sam, { id: randomUUID(), title: "High idea", problem: "p", reach: 5, impact: 4, sure: 4, weeks: 2, ticketNumbers: [1] });
    const decided = await ideas.create(sam, { id: randomUUID(), title: "Parked idea", problem: "p", reach: 5, impact: 5, sure: 5, weeks: 1 });
    await ideas.decide(priya, decided.id, { decision: "park", note: "Later." });
    expect((await updates.draft(sam)).content.decisions).toEqual([
      "High idea: 1 ticket from 1 client, 2 weeks of work.", "Low idea: no tickets yet, 1 week of work.",
    ]);
    // Viewers can't draft but can read the week's numbers; clients can't.
    const st = await updates.stats(val, { weekStart: "2026-12-09" });
    expect(st).toMatchObject({ weekStart: W, tasksFinished: 1, newTickets: 1, hoursLogged: 2.5, forecast: null });
    expect(await code(updates.stats(val, { weekStart: "nope" }))).toBe("BAD_INPUT");
    expect(await code(updates.stats(jo))).toBe("ROLE_NOT_ALLOWED");
    // A published update is emailed to everyone active on the team.
    expect(await updates.recipients(val)).toBe(4);
    expect(await code(updates.recipients(jo))).toBe("ROLE_NOT_ALLOWED");
  });

  it("publishes (partners and owners only), once, and then it is final", async () => {
    const uid = (await updates.list(sam))[0]!.id;
    expect(await code(updates.publish(sam, uid))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(updates.publish(val, uid))).toBe("ROLE_NOT_ALLOWED");
    const p = await updates.publish(priya, uid);
    expect(p).toMatchObject({ status: "published", publishedByName: "Priya" });
    expect((await updates.publish(owner, uid)).publishedByName).toBe("Priya"); // a second publish changes nothing
    // The team hears about it once by email; clients and disabled logins don't.
    const mail = (await db.owner.query("select to_email, subject from desk_outbox where org_id = $1 and kind = 'update_published' order by to_email", [org.orgId])).rows;
    expect(mail.map((m) => m.to_email)).toEqual(["mike@taper.example", "priya@taper.example", "sam@taper.example", "val@taper.example"]);
    expect(mail[0]!.subject).toBe(`Taper weekly update, week of ${W}`);
    expect(await code(updates.save(sam, { id: uid, weekStart: W, health: "on_track", summary: "Late edit" }))).toBe("UPDATE_PUBLISHED");
    expect(await code(updates.publish(priya, randomUUID()))).toBe("NOT_FOUND");
    expect((await updates.get(uid, val)).status).toBe("published");
  });

  it("holds the published rule in the database too", async () => {
    const uid = (await updates.list(sam))[0]!.id;
    const err = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("update desk_update set summary = 'changed' where id = $1", [uid]);
    }).then(() => "ok", (e: Error) => e.message);
    expect(err).toContain("UPDATE_PUBLISHED");
    const count = (scope: string | null) => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return Number((await c.query("select count(*) as n from desk_update")).rows[0]!.n);
    }, { readOnly: true });
    expect(await count("staff")).toBe(1);
    expect(await count(null)).toBe(0);
    expect(await count(jo.partyId ?? "x")).toBe(0);
  });

  it("lets viewers read but not write, and keeps clients out", async () => {
    expect((await updates.list(val)).length).toBe(1);
    expect(await code(updates.draft(val))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(updates.save(val, { id: randomUUID(), weekStart: "2026-12-14", health: "on_track", summary: "x" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(updates.list(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(updates.publish(jo, randomUUID()))).toBe("ROLE_NOT_ALLOWED");
  });

  it("serves the routes", async () => {
    const api = createApi(auth, { secureCookies: false }, { updates });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "priya@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const d = await api({ method: "GET", path: "/api/updates/draft", headers: hc, query: { week: "2026-12-14" }, body: undefined });
    expect(d.status).toBe(200);
    const uid = randomUUID();
    const body = { id: uid, weekStart: "2026-12-14", health: "on_track", summary: "Quiet week.", done: [], next: ["Plan"], risks: [], decisions: [] };
    expect((await api({ method: "POST", path: "/api/updates", headers: hc, body })).status).toBe(200);
    const listed = (await api({ method: "GET", path: "/api/updates", headers: hc, body: undefined })).body as { updates: unknown[]; recipients: number };
    expect(listed.updates).toHaveLength(2);
    expect(listed.recipients).toBe(4);
    const st = await api({ method: "GET", path: "/api/updates/stats", headers: hc, query: { week: "2026-12-14" }, body: undefined });
    expect(st.status).toBe(200);
    expect((st.body as { weekStart: string }).weekStart).toBe("2026-12-14");
    expect((await api({ method: "POST", path: `/api/updates/${uid}/publish`, headers: hc, body: {} })).status).toBe(200);
    expect((await api({ method: "POST", path: "/api/updates", headers: hc, body })).status).toBe(409);
    expect((await api({ method: "POST", path: "/api/updates", headers: hc, body: { ...body, id: randomUUID(), weekStart: "2026-12-21", summary: "" } })).status).toBe(400);
    expect((await api({ method: "GET", path: "/api/updates", headers: h, body: undefined })).status).toBe(401);
  });
});
