// Time tracking: entries, the timer, weekly timesheets and their approval, the
// report, and that only the right people can see or change any of it, in the
// code and in the database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskTickets, DeskTime, DeskWork, createApi, weekStartOf, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("weekStartOf", () => {
  it("finds the Monday", () => {
    expect(weekStartOf("2026-12-09")).toBe("2026-12-07");
    expect(weekStartOf("2026-12-07")).toBe("2026-12-07");
    expect(weekStartOf("2026-12-13")).toBe("2026-12-07");
    expect(weekStartOf("2026-12-14")).toBe("2026-12-14");
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk time", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let time: DeskTime;
  let work: DeskWork;
  let acme: string;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let ticketId: string;
  let itemId: string;
  let now = new Date("2026-12-09T15:00:00Z"); // a Wednesday
  const W = "2026-12-07";

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    time = new DeskTime(db.pool, org.orgId, () => now);
    work = new DeskWork(db.pool, org.orgId, () => now);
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
  });
  afterAll(async () => { await db.drop(); });

  const log = (by: DeskUser, workDate: string, minutes: number, extra: Record<string, unknown> = {}) =>
    time.addEntry(by, { id: randomUUID(), workDate, minutes, ...extra });

  it("logs time at the loaded rate and rounds the cost to the cent", async () => {
    const e = await log(sam, "2026-12-07", 90, { partyId: acme, description: "Call" });
    expect(e).toMatchObject({ minutes: 90, costMinor: 13500, currency: "USD", companyName: "Acme Corp", userName: "Sam" });
    expect((await log(sam, "2026-12-07", 1)).costMinor).toBe(150); // 1 minute at $90/h = 150 cents
    expect((await log(sam, "2026-12-08", 7)).costMinor).toBe(1050);
  });

  it("is idempotent on the entry id, and someone else's id is taken", async () => {
    const id = randomUUID();
    const a = await time.addEntry(sam, { id, workDate: "2026-12-08", minutes: 10 });
    const b = await time.addEntry(sam, { id, workDate: "2026-12-08", minutes: 10 });
    expect(b.id).toBe(a.id);
    expect(await code(time.addEntry(priya, { id, workDate: "2026-12-08", minutes: 10 }))).toBe("ID_TAKEN");
    await time.deleteEntry(sam, id);
    await time.deleteEntry(sam, id); // twice is fine
  });

  it("takes a ticket's company, and checks what an entry is tied to", async () => {
    const e = await log(sam, "2026-12-09", 20, { ticketId, workItemId: itemId });
    expect(e).toMatchObject({ partyId: acme, companyName: "Acme Corp", ticketNumber: 1, workItemNumber: 1 });
    expect(await code(log(sam, "2026-12-09", 5, { partyId: randomUUID() }))).toBe("UNKNOWN_COMPANY");
    expect(await code(log(sam, "2026-12-09", 5, { ticketId: randomUUID() }))).toBe("NOT_FOUND");
    expect(await code(log(sam, "2026-12-09", 5, { workItemId: randomUUID() }))).toBe("NOT_FOUND");
  });

  it("refuses bad minutes, bad dates, future days and a 25-hour day", async () => {
    expect(await code(log(sam, "2026-12-09", 0))).toBe("BAD_INPUT");
    expect(await code(log(sam, "2026-12-09", 1.5))).toBe("BAD_INPUT");
    expect(await code(log(sam, "2026-12-09", 1441))).toBe("BAD_INPUT");
    expect(await code(log(sam, "2026-02-30", 5))).toBe("BAD_INPUT");
    expect(await code(log(sam, "2026-12-10", 5))).toBe("BAD_INPUT"); // tomorrow
    await log(sam, "2026-12-06", 1400);
    expect(await code(log(sam, "2026-12-06", 41))).toBe("BAD_INPUT");
    await log(sam, "2026-12-06", 40);
  });

  it("shows a person their own week, and only approvers see anyone else's", async () => {
    const w = await time.week(sam, "2026-12-09");
    expect(w.weekStart).toBe(W);
    expect(w.status).toBe("open");
    expect(w.days.slice(0, 3)).toEqual([91, 7, 20]);
    expect(w.minutes).toBe(118);
    expect(await code(time.week(val, W, sam.id))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(time.week(sam, W, owner.id))).toBe("ROLE_NOT_ALLOWED");
    expect((await time.week(priya, W, sam.id)).userName).toBe("Sam");
  });

  it("keeps an entry's rate when it is edited after the rate changes (QA M5)", async () => {
    const e = await log(sam, "2026-12-08", 61, { description: "Before" });
    expect(e.costMinor).toBe(9150);
    await db.owner.query("insert into desk_time_setting (org_id, loaded_cost_minor_per_hour) values ($1, 9999) on conflict (org_id) do update set loaded_cost_minor_per_hour = 9999", [org.orgId]);
    try {
      expect((await time.updateEntry(sam, e.id, { description: "After" })).costMinor).toBe(9150);
      expect((await time.updateEntry(sam, e.id, { minutes: 122 })).costMinor).toBe(18300);
      expect((await log(sam, "2026-12-08", 1)).costMinor).toBe(167); // new time takes the new rate
    } finally {
      await db.owner.query("update desk_time_setting set loaded_cost_minor_per_hour = 9000 where org_id = $1", [org.orgId]);
    }
  });

  it("edits and deletes only your own entries", async () => {
    const e = await log(sam, "2026-12-09", 30, { description: "Draft" });
    expect(await code(time.updateEntry(priya, e.id, { minutes: 5 }))).toBe("NOT_FOUND");
    const u = await time.updateEntry(sam, e.id, { minutes: 60, description: "Final" });
    expect(u).toMatchObject({ minutes: 60, costMinor: 9000, description: "Final" });
    expect(await code(time.deleteEntry(priya, e.id))).toBe("NOT_FOUND"); // not hers: not found, and nothing changes (QA round 4, L-8)
    expect((await time.week(sam, W)).entries.some((x) => x.id === e.id)).toBe(true);
    await time.deleteEntry(sam, e.id);
    expect((await time.week(sam, W)).entries.some((x) => x.id === e.id)).toBe(false);
  });

  it("counts an evening in Tulsa as that day, not UTC's tomorrow", async () => {
    const saved = now;
    now = new Date("2026-12-10T02:30:00Z"); // 8:30 pm on Dec 9 in Tulsa
    try {
      expect(await code(time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-10", minutes: 30 }))).toBe("BAD_INPUT");
      await time.startTimer(sam);
      now = new Date(now.getTime() + 30 * 60_000);
      const e = await time.stopTimer(sam, { id: randomUUID() });
      expect(e.workDate).toBe("2026-12-09");
      await time.deleteEntry(sam, e.id);
    } finally { now = saved; }
  });

  it("runs a timer and logs it rounded up to the minute", async () => {
    expect(await time.timer(sam)).toBeNull();
    const started = await time.startTimer(sam, { partyId: acme, description: "Support" });
    expect(started).toMatchObject({ companyName: "Acme Corp", description: "Support" });
    expect(await code(time.startTimer(sam))).toBe("TIMER_RUNNING");
    now = new Date(now.getTime() + 61_000); // 61 seconds
    const id = randomUUID();
    const e = await time.stopTimer(sam, { id, workDate: "2026-12-09" });
    expect(e).toMatchObject({ minutes: 2, companyName: "Acme Corp", description: "Support" });
    expect(await time.timer(sam)).toBeNull();
    expect((await time.stopTimer(sam, { id, workDate: "2026-12-09" })).id).toBe(id); // a retry
    expect(await code(time.stopTimer(sam, { id: randomUUID() }))).toBe("NO_TIMER");
    await time.startTimer(sam);
    await time.discardTimer(sam);
    expect(await time.timer(sam)).toBeNull();
  });

  it("needs time to submit; a submitted week is locked in the code and the database", async () => {
    expect(await code(time.submitWeek(priya, W))).toBe("BAD_INPUT"); // nothing logged
    expect(await code(time.submitWeek(sam, "2026-12-14"))).toBe("BAD_INPUT"); // not started
    const w = await time.submitWeek(sam, W);
    expect(w.status).toBe("submitted");
    expect(await code(time.submitWeek(sam, W))).toBe("TIMESHEET_LOCKED");
    expect(await code(log(sam, "2026-12-08", 5))).toBe("TIMESHEET_LOCKED");
    const mine = (await time.week(sam, W)).entries[0]!;
    expect(await code(time.updateEntry(sam, mine.id, { minutes: 3 }))).toBe("TIMESHEET_LOCKED");
    expect(await code(time.deleteEntry(sam, mine.id))).toBe("TIMESHEET_LOCKED");
    // Straight at the table, past the code: the trigger refuses too.
    const direct = await code(appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("update desk_time_entry set minutes = 1 where id = $1", [mine.id]);
    }));
    expect(direct).toMatch(/TIMESHEET_LOCKED/);
    const other = await code(time.updateEntry(sam, mine.id, { workDate: "2026-12-01" }));
    expect(other).toBe("TIMESHEET_LOCKED");
  });

  it("lists pending weeks for approvers only, and nobody decides their own", async () => {
    expect((await time.pending(priya)).map((p) => [p.userName, p.weekStart])).toEqual([["Sam", W]]);
    expect(await code(time.pending(sam))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(time.decide(sam, sam.id, W, "approve"))).toBe("ROLE_NOT_ALLOWED");
    // A partner with a submitted sheet of her own can't approve it.
    await log(priya, "2026-12-08", 60);
    await time.submitWeek(priya, W);
    expect(await code(time.decide(priya, priya.id, W, "approve"))).toBe("SELF_CHANGE");
    const direct = await code(appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("update desk_timesheet set status = 'approved', decided_by = user_id, decided_at = now() where user_id = $1", [priya.id]);
    }));
    expect(direct).toMatch(/check|violates/i); // the database refuses it as well
    expect((await time.decide(owner, priya.id, W, "approve")).status).toBe("approved");
  });

  it("sends a week back with a reason, lets it be fixed and sent again, then approves it", async () => {
    expect(await code(time.decide(priya, sam.id, W, "reject"))).toBe("BAD_INPUT"); // needs a reason
    expect(await code(time.decide(priya, sam.id, W, "maybe"))).toBe("BAD_INPUT");
    const r = await time.decide(priya, sam.id, W, "reject", "Acme call was 30 minutes, not 90");
    expect(r).toMatchObject({ status: "rejected", decidedByName: "Priya", decisionNote: "Acme call was 30 minutes, not 90" });
    expect(await code(time.decide(priya, sam.id, W, "approve"))).toBe("TIMESHEET_LOCKED"); // not submitted now: a conflict (QA round 4, L-10)
    const call = r.entries.find((e) => e.description === "Call")!;
    await time.updateEntry(sam, call.id, { minutes: 30 }); // a rejected week is editable
    expect((await time.submitWeek(sam, W)).status).toBe("submitted");
    const ok = await time.decide(priya, sam.id, W, "approve");
    expect(ok).toMatchObject({ status: "approved", decidedByName: "Priya", decisionNote: null });
    expect(await code(time.decide(priya, sam.id, W, "approve"))).toBe("TIMESHEET_LOCKED"); // decided already: a conflict (QA round 4, L-10)
    expect(await code(log(sam, "2026-12-09", 5))).toBe("TIMESHEET_LOCKED");
    const { rows } = await db.owner.query("select event from desk_timesheet_event where user_id = $1 order by id", [sam.id]);
    expect(rows.map((x) => x.event)).toEqual(["submitted", "rejected", "submitted", "approved"]);
  });

  it("keeps the approval history append-only", async () => {
    expect(await code(db.owner.query("update desk_timesheet_event set note = 'x'"))).toMatch(/append|refus|cannot/i);
    expect(await code(db.owner.query("delete from desk_timesheet_event"))).toMatch(/append|refus|cannot/i);
    expect(await code(db.owner.query("truncate desk_timesheet_event"))).toMatch(/append|refus|cannot/i);
  });

  it("reports by customer, person and work item, with approved time apart", async () => {
    const byCustomer = await time.report(priya, { from: "2026-12-01", to: "2026-12-13" });
    expect(byCustomer.everyone).toBe(true);
    const acmeRow = byCustomer.rows.find((r) => r.label === "Acme Corp")!;
    expect(acmeRow.minutes).toBeGreaterThan(0);
    expect(acmeRow.approvedMinutes).toBe(acmeRow.minutes); // both weeks approved
    expect(byCustomer.minutes).toBe(byCustomer.rows.reduce((a, r) => a + r.minutes, 0));
    const byPerson = await time.report(owner, { from: "2026-12-01", to: "2026-12-13", groupBy: "person" });
    expect(byPerson.rows.map((r) => r.label).sort()).toEqual(["Priya", "Sam"]);
    const byItem = await time.report(owner, { from: "2026-12-01", to: "2026-12-13", groupBy: "work_item" });
    expect(byItem.rows.some((r) => r.label === "TD-1 Fix PDFs")).toBe(true);
    // A member sees only their own time.
    const mine = await time.report(sam, { from: "2026-12-01", to: "2026-12-13", groupBy: "person" });
    expect(mine.everyone).toBe(false);
    expect(mine.rows.map((r) => r.label)).toEqual(["Sam"]);
    expect(await code(time.report(sam, { from: "2026-12-13", to: "2026-12-01" }))).toBe("BAD_INPUT");
    expect(await code(time.report(sam, { from: "2026-12-01", to: "2026-12-13", groupBy: "mood" }))).toBe("BAD_INPUT");
  });

  it("keeps clients and viewers out, in the code and in the database", async () => {
    for (const who of [jo, val]) {
      expect(await code(time.choices(who))).toBe("ROLE_NOT_ALLOWED");
      expect(await code(log(who, "2026-12-09", 5))).toBe("ROLE_NOT_ALLOWED");
      expect(await code(time.timer(who))).toBe("ROLE_NOT_ALLOWED");
      expect(await code(time.report(who, { from: "2026-12-01", to: "2026-12-13" }))).toBe("ROLE_NOT_ALLOWED");
    }
    expect(await code(time.pending(jo))).toBe("ROLE_NOT_ALLOWED");
    // With a client's scope the tables show nothing at all.
    const seen = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", [acme]);
      return (await c.query("select (select count(*) from desk_time_entry) as e, (select count(*) from desk_timesheet) as s, (select count(*) from desk_timer) as t")).rows[0]!;
    }, { readOnly: true });
    expect([Number(seen.e), Number(seen.s), Number(seen.t)]).toEqual([0, 0, 0]);
    // No scope set at all: nothing either.
    const none = await appTransaction(db.pool, org.orgId, async (c) => Number((await c.query("select count(*) as n from desk_time_entry")).rows[0]!.n), { readOnly: true });
    expect(none).toBe(0);
  });

  it("offers customers, open work and open tickets to tie time to", async () => {
    const c = await time.choices(sam);
    expect(c.customers.map((x) => x.name)).toContain("Acme Corp");
    expect(c.workItems.map((x) => x.number)).toContain(1);
    expect(c.tickets.map((x) => x.companyName)).toContain("Acme Corp");
  });

  it("serves it over the API with the right statuses", async () => {
    const api = createApi(auth, { secureCookies: false }, { time });
    const login = await api({ method: "POST", path: "/api/sign-in", body: { email: "sam@taper.example", password: PW }, headers: { host: "x", "content-type": "application/json" } });
    expect(login.status).toBe(200);
    const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
    const get = (path: string, query?: Record<string, string>) => api({ method: "GET", path, body: undefined, headers: { host: "x", cookie }, ...(query ? { query } : {}) });
    const post = (path: string, body: Record<string, unknown>) => api({ method: "POST", path, body, headers: { host: "x", cookie, "content-type": "application/json" } });
    expect((await get("/api/time/week", { week: "2026-12-09" })).status).toBe(200);
    const id = randomUUID();
    expect((await post("/api/time/entries", { id, workDate: "2026-12-14", minutes: 5 })).status).toBe(400); // future
    expect((await post("/api/time/entries", { id, workDate: "2026-12-08", minutes: 5 })).status).toBe(409); // week locked
    expect((await get("/api/time/pending")).status).toBe(403);
    expect((await post("/api/time/timer/stop", { id })).status).toBe(409);
    expect((await get("/api/time/report", { from: "2026-12-01", to: "2026-12-13" })).status).toBe(200);
  });
});
