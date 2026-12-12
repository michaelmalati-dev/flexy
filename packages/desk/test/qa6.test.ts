// QA round 6 on the server:
//   R6-02  time added while a week is being submitted lands before the submit or gets 409, never 500;
//   R6-09  a timer can't start in a submitted week;
//   R6-03  a mileage rate can't start inside a closed month;
//   R6-10  sprints started at once: one 200, the rest 409 SPRINT_ACTIVE;
//   R6-11  a retried lead import adds nothing, raced or after a lead was won or lost;
//   R6-12  the staff Client view lists tickets in the client's order with the client's "Updated" time;
//   R6-13  a finished escalation can't be reopened while the ticket is escalated again;
//   R6-14  holds and releases at once: one lands, the rest 409, one event each;
//   open question 3: work can't be assigned to a viewer.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  DeskAuth, DeskAuthError, DeskBooks, DeskCollections, DeskCrm, DeskSettings, DeskTickets, DeskTime, DeskWork,
  createApi, ensureBooks, ensureDeskApp, type DeskUser, type StaffTicket,
} from "../src";
import { lockedWeek, weekLabel } from "../src/time";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe("the locked-week messages (R6-02, R6-09)", () => {
  it("reads a week as people do", () => {
    expect(weekLabel("2026-12-07")).toBe("Dec 7");
    expect(weekLabel("2027-01-04")).toBe("Jan 4");
  });
  it("turns the database's TIMESHEET_LOCKED (P0001) into the 409 conflict, and leaves other errors alone", () => {
    const trigger = Object.assign(new Error("TIMESHEET_LOCKED: the week of 2026-12-07 is submitted and takes no changes"), { code: "P0001" });
    expect(() => lockedWeek(trigger)).toThrow(DeskAuthError);
    try { lockedWeek(trigger); } catch (e) { expect(e).toMatchObject({ code: "TIMESHEET_LOCKED", message: "The week of Dec 7 is submitted. It takes no changes." }); }
    const other = Object.assign(new Error("DESK_SCOPE: only a team login logs time"), { code: "P0001" });
    expect(() => lockedWeek(other)).toThrow(other);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk: QA round 6 on the server", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let time: DeskTime, work: DeskWork, crm: DeskCrm, tickets: DeskTickets, books: DeskBooks, collections: DeskCollections, settings: DeskSettings;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let acme: string;
  // Thursday Dec 10, 2026; moved forward where an order by time matters.
  let now = new Date("2026-12-10T15:00:00Z");
  const clock = () => now;
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId, clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    time = new DeskTime(db.pool, org.orgId, clock);
    work = new DeskWork(db.pool, org.orgId, clock);
    crm = new DeskCrm(db.pool, org.orgId, clock);
    tickets = new DeskTickets(db.pool, org.orgId, clock);
    books = new DeskBooks(db.pool, org.orgId, link(), clock);
    collections = new DeskCollections(db.pool, org.orgId, link(), clock);
    settings = new DeskSettings(db.pool, org.orgId, clock, link());
    acme = randomUUID();
    const r = await org.commands.execute({ key: `p-${acme}`, principalId: org.ids.michael!, command: { type: "party.create", party: {
      id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  // ---- R6-02 -------------------------------------------------------------------

  it("R6-02: of a submit racing four adds, every add lands before the submit or gets 409, and the submitted minutes are the week's", async () => {
    for (const [who, rounds] of [[priya, 6], [owner, 6]] as const) {
      for (let k = 0; k < rounds; k++) {
        const ws = addDays("2026-11-30", -7 * (k + 1));
        await time.addEntry(who, { id: randomUUID(), workDate: ws, minutes: 10, description: "qa_test_r602 first" });
        const results = await Promise.all([
          code(time.submitWeek(who, ws)),
          ...[1, 2, 3, 4].map((d) => code(time.addEntry(who, { id: randomUUID(), workDate: addDays(ws, d), minutes: 7, description: "qa_test_r602 race" }))),
        ]);
        expect(results[0], `submit of ${ws}`).toBe("resolved");
        for (const r of results.slice(1)) expect(["resolved", "TIMESHEET_LOCKED"], `add in ${ws}`).toContain(r);
        const submitted = await db.owner.query("select minutes from desk_timesheet_event where user_id = $1 and week_start = $2 and event = 'submitted'", [who.id, ws]);
        const held = await db.owner.query("select coalesce(sum(minutes), 0)::int as m from desk_time_entry where user_id = $1 and work_date between $2 and $3", [who.id, ws, addDays(ws, 6)]);
        expect(Number(submitted.rows[0]!.minutes), `week ${ws}`).toBe(held.rows[0]!.m);
        // Afterwards the week takes nothing.
        expect(await code(time.addEntry(who, { id: randomUUID(), workDate: addDays(ws, 5), minutes: 5 }))).toBe("TIMESHEET_LOCKED");
      }
    }
  });

  it("R6-02: a write that reaches the database's own week lock is a 409 over the API, not a 500", async () => {
    const boom = Object.assign(new Error("TIMESHEET_LOCKED: the week of 2026-12-07 is submitted and takes no changes"), { code: "P0001" });
    const api = createApi(auth, { secureCookies: false }, { time: { addEntry: async () => { throw boom; } } as unknown as DeskTime });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "sam@taper.example", password: PW } });
    const cookie = String(si.headers["set-cookie"]).split(";")[0]!;
    const res = await api({ method: "POST", path: "/api/time/entries", headers: { ...h, cookie }, body: { id: randomUUID(), workDate: "2026-12-08", minutes: 5 } });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "TIMESHEET_LOCKED" });
  });

  // ---- R6-09 -------------------------------------------------------------------

  it("R6-09: a timer doesn't start in a submitted week, and says which week as people read it", async () => {
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-08", minutes: 30, description: "qa_test_r609" });
    expect(await code(time.startTimer(sam, { description: "qa_test_r609 open week" }))).toBe("resolved");
    await time.discardTimer(sam);
    await time.submitWeek(sam, "2026-12-07");
    try {
      await time.startTimer(sam, { description: "qa_test_r609 timer" });
      expect.unreachable("the timer started in a submitted week");
    } catch (e) {
      expect(e).toMatchObject({ code: "TIMESHEET_LOCKED", message: "The week of Dec 7 is submitted. It takes no changes." });
    }
    expect(await time.timer(sam)).toBeNull();
    // Approved is locked too.
    await time.decide(priya, sam.id, "2026-12-07", "approve");
    expect(await code(time.startTimer(sam, {}))).toBe("TIMESHEET_LOCKED");
  });

  // ---- R6-10 -------------------------------------------------------------------

  it("R6-10: of six sprints started at once, one starts and the rest get SPRINT_ACTIVE, every round", async () => {
    for (let round = 0; round < 4; round++) {
      const active = (await db.owner.query("select id from desk_sprint where org_id = $1 and status = 'active'", [org.orgId])).rows[0];
      if (active) await work.completeSprint(sam, String(active.id));
      const planned = await Promise.all([0, 1, 2, 3, 4, 5].map((i) =>
        work.createSprint(sam, { id: randomUUID(), name: `qa_test_r610 ${round}.${i}`, startsOn: "2026-12-14", endsOn: "2026-12-25" })));
      const results = await Promise.all(planned.map((s) => code(work.startSprint(sam, s.id))));
      expect(results.filter((r) => r === "resolved"), JSON.stringify(results)).toHaveLength(1);
      expect(results.filter((r) => r === "SPRINT_ACTIVE"), JSON.stringify(results)).toHaveLength(5);
    }
  });

  // ---- R6-11 -------------------------------------------------------------------

  it("R6-11: six imports at once with one id add the lead once; every answer is a 200", async () => {
    for (let round = 0; round < 3; round++) {
      const batch = randomUUID();
      const company = `qa_test_r611 Race ${round}`;
      const results = await Promise.all([0, 1, 2, 3, 4, 5].map(() => crm.importLeads(sam, { id: batch, rows: [{ company }] }).then((r) => r.added, (e: Error) => `OTHER: ${e.message}`)));
      expect(results.every((r) => typeof r === "number"), JSON.stringify(results)).toBe(true);
      expect((results as number[]).reduce((a, b) => a + b, 0)).toBe(1);
      const n = await db.owner.query("select count(*)::int as n from desk_deal where org_id = $1 and company = $2", [org.orgId, company]);
      expect(n.rows[0]!.n).toBe(1);
    }
  });

  it("R6-11: a retried import adds nothing after one of its leads was lost or won", async () => {
    const batch = randomUUID();
    const rows = [{ company: "qa_test_r611 C" }, { company: "qa_test_r611 D" }];
    expect((await crm.importLeads(sam, { id: batch, rows })).added).toBe(2);
    const c = (await db.owner.query("select id from desk_deal where org_id = $1 and company = 'qa_test_r611 C'", [org.orgId])).rows[0]!.id as string;
    await crm.move(sam, c, { stage: "lost", note: "qa_test_ went elsewhere" });
    expect(await crm.importLeads(sam, { id: batch, rows })).toEqual({ added: 0, skipped: [] });
    const d = (await db.owner.query("select id from desk_deal where org_id = $1 and company = 'qa_test_r611 D'", [org.orgId])).rows[0]!.id as string;
    await crm.move(priya, d, { stage: "won" });
    expect(await crm.importLeads(sam, { id: batch, rows })).toEqual({ added: 0, skipped: [] });
    const n = await db.owner.query("select count(*)::int as n from desk_deal where org_id = $1 and company like 'qa_test_r611 _'", [org.orgId]);
    expect(n.rows[0]!.n).toBe(2);
  });

  // ---- R6-13 and open question 3 ---------------------------------------------------

  it("R6-13: a finished escalation can't be reopened while its ticket is escalated again", async () => {
    const t = await tickets.create(sam, { id: randomUUID(), partyId: acme, subject: "qa_test_r613", body: "Escalate me" }) as StaffTicket;
    const a = await work.create(sam, { id: randomUUID(), title: "qa_test_r613 A", ticketNumber: t.number });
    await work.update(sam, a.id, { status: "done" });
    const b = await work.create(sam, { id: randomUUID(), title: "qa_test_r613 B", ticketNumber: t.number });
    expect(await code(work.update(sam, a.id, { status: "todo" }))).toBe("TICKET_ESCALATED");
    const open = await db.owner.query("select count(*)::int as n from desk_work_item where ticket_id = $1 and status <> 'done'", [t.id]);
    expect(open.rows[0]!.n).toBe(1);
    // Other changes to the finished item still save, and once B is done A can reopen.
    expect((await work.update(sam, a.id, { title: "qa_test_r613 A renamed" })).title).toBe("qa_test_r613 A renamed");
    await work.update(sam, b.id, { status: "done" });
    expect((await work.update(sam, a.id, { status: "todo" })).status).toBe("todo");
  });

  it("open question 3: work isn't assigned to a viewer, on create or update", async () => {
    expect(await code(work.create(sam, { id: randomUUID(), title: "qa_test_oq3", assigneeId: val.id }))).toBe("BAD_INPUT");
    const i = await work.create(sam, { id: randomUUID(), title: "qa_test_oq3", assigneeId: sam.id });
    expect(await code(work.update(sam, i.id, { assigneeId: val.id }))).toBe("BAD_INPUT");
    expect((await work.update(priya, i.id, { assigneeId: priya.id })).assigneeId).toBe(priya.id);
    const api = createApi(auth, { secureCookies: false }, { work });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "sam@taper.example", password: PW } });
    const res = await api({ method: "POST", path: "/api/work/items", headers: { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! }, body: { id: randomUUID(), title: "qa_test_oq3 api", assigneeId: val.id } });
    expect(res.status).toBe(400);
  });

  // ---- R6-12 -------------------------------------------------------------------

  it("R6-12: the Client view's order and 'Updated' come from what the client sees; an internal note moves neither", async () => {
    const ids: string[] = [];
    for (const subject of ["qa_test_r612 one", "qa_test_r612 two", "qa_test_r612 three"]) {
      now = new Date(now.getTime() + 60_000);
      ids.push((await tickets.create(jo, { id: randomUUID(), subject, body: "Please help" })).id);
    }
    now = new Date(now.getTime() + 60_000);
    await tickets.addMessage(sam, ids[1]!, { id: randomUUID(), body: "qa_test_ a reply the client reads", visibility: "client" });
    now = new Date(now.getTime() + 60_000);
    await tickets.addMessage(sam, ids[0]!, { id: randomUUID(), body: "qa_test_ team only", visibility: "internal" });

    const client = (await tickets.list(jo, { view: "all" })).filter((t) => ids.includes(t.id));
    const preview = (await tickets.list(sam, { view: "all", partyId: acme, clientOrder: true }) as StaffTicket[]).filter((t) => ids.includes(t.id));
    expect(preview.map((t) => t.id)).toEqual(client.map((t) => t.id));
    expect(preview.map((t) => t.clientUpdatedAt)).toEqual(client.map((t) => t.updatedAt));
    expect(client[0]!.id).toBe(ids[1]); // the reply is the client's latest change, not the internal note
    // The team's own list still goes by all activity.
    const staff = (await tickets.list(sam, { view: "all", partyId: acme }) as StaffTicket[]).filter((t) => ids.includes(t.id));
    expect(staff[0]!.id).toBe(ids[0]);
    // And over the API, ?order=client.
    const api = createApi(auth, { secureCookies: false }, { tickets });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "sam@taper.example", password: PW } });
    const res = await api({ method: "GET", path: "/api/tickets", query: { view: "all", company: acme, order: "client" }, headers: { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! }, body: undefined });
    expect((res.body as { tickets: StaffTicket[] }).tickets.filter((t) => ids.includes(t.id)).map((t) => t.id)).toEqual(client.map((t) => t.id));
  });

  // ---- R6-14 -------------------------------------------------------------------

  it("R6-14: of holds or releases at once, one lands and the rest get 409, with one event each", async () => {
    const revenue = (await books.accounts(sam)).revenue[0]!.id;
    const d = await books.createDraft(sam, { id: randomUUID(), customerId: acme, issuedOn: "2026-10-01", dueOn: "2026-10-15", lines: [{ accountId: revenue, description: "qa_test_r614", quantity: "1", unitPrice: "640.00" }] });
    await books.create(priya, d.id, { expectedVersion: d.version });
    const events = async (kind: string) => Number((await db.owner.query("select count(*) from desk_collection_event where document_id = $1 and kind = $2", [d.id, kind])).rows[0]!.count);
    for (let round = 1; round <= 3; round++) {
      const holds = await Promise.all([0, 1, 2, 3, 4].map(() => code(collections.hold(sam, d.id, { id: randomUUID(), reason: "qa_test_r614 waiting" }))));
      expect(holds.sort(), JSON.stringify(holds)).toEqual(["DOCUMENT_STATE", "DOCUMENT_STATE", "DOCUMENT_STATE", "DOCUMENT_STATE", "resolved"]);
      const releases = await Promise.all([0, 1, 2, 3, 4, 5].map(() => code(collections.release(sam, d.id, { id: randomUUID() }))));
      expect(releases.sort(), JSON.stringify(releases)).toEqual(["DOCUMENT_STATE", "DOCUMENT_STATE", "DOCUMENT_STATE", "DOCUMENT_STATE", "DOCUMENT_STATE", "resolved"]);
      expect([await events("hold"), await events("release")]).toEqual([round, round]);
    }
  });

  // ---- R6-03 (last: it closes November) ------------------------------------------------

  it("R6-03: a mileage rate can't start inside a closed month; one after it can", async () => {
    await settings.closeBooks(priya, { through: "2026-11-30" });
    expect(await code(settings.addMileageRate(owner, { id: randomUUID(), perMile: "0.80", from: "2026-11-10" }))).toBe("DOCUMENT_STATE");
    expect(await code(settings.addMileageRate(owner, { id: randomUUID(), perMile: "0.80", from: "2026-11-30" }))).toBe("DOCUMENT_STATE");
    expect(await code(settings.addMileageRate(owner, { id: randomUUID(), perMile: "0.80", from: "2026-12-01" }))).toBe("resolved");
    const s = await settings.get(owner);
    expect(s.closedThrough).toBe("2026-11-30");
    expect(s.mileageRates!.every((r) => r.from > "2026-11-30")).toBe(true);
    // Over the API, the refusal is a 409.
    const api = createApi(auth, { secureCookies: false }, { settings });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "mike@taper.example", password: PW } });
    const res = await api({ method: "POST", path: "/api/settings/mileage-rates", headers: { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! }, body: { id: randomUUID(), perMile: "0.90", from: "2026-11-20" } });
    expect(res.status).toBe(409);
  });
});
