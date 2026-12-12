// B4 slice 10: what Targets, Client access and Outbox now read: the 30-day
// response-target summary, the client-access overview (client logins only, from
// the sign-in log) and the outbox's three counts. Each is worked out on read;
// none is typed in. Who may see each is checked too.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskOutbox, DeskTickets, createApi, type DeskUser } from "../src";
import { appTransaction } from "@flexy/db";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}
const HOUR = 3_600_000, DAY = 24 * HOUR;

describe.skipIf(!DATABASE_URL)("Targets, Client access and Outbox, B4 slice 10", () => {
  let db: ScratchDatabase;
  let org: Org;
  let clock = new Date("2026-12-09T15:00:00Z");
  let auth: DeskAuth;
  let tickets: DeskTickets;
  let acme: string, globex: string;
  let owner: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser, bob: DeskUser;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId, () => clock);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    acme = randomUUID(); globex = randomUUID();
    let n = 0;
    for (const [pid, name] of [[acme, "Acme Corp"], [globex, "Globex"]] as const) {
      const r = await org.commands.execute({ key: `p-${n++}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: pid, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    }
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    bob = await auth.createUser({ email: "bob@globex.example", name: "Bob", role: "client_user", partyId: globex, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  describe("the 30-day targets summary", () => {
    it("counts replies and fixes on time, missed ones and the average first reply, by priority and by week", async () => {
      clock = new Date("2026-11-20T15:00:00Z");
      // Two highest-priority tickets: one answered inside its hour, one answered late.
      const a = await tickets.create(jo, { id: randomUUID(), subject: "A", body: "x", priority: "highest" });
      const b = await tickets.create(jo, { id: randomUUID(), subject: "B", body: "x", priority: "highest" });
      clock = new Date("2026-11-20T15:20:00Z");
      await tickets.addMessage(sam, a.id, { id: randomUUID(), body: "On it", visibility: "client" });
      clock = new Date("2026-11-20T18:00:00Z");
      await tickets.addMessage(sam, b.id, { id: randomUUID(), body: "Sorry", visibility: "client" });
      // A low-priority ticket still waiting, well inside its target.
      clock = new Date("2026-12-08T10:00:00Z");
      await tickets.create(bob, { id: randomUUID(), subject: "C", body: "x", priority: "low" });
      clock = new Date("2026-12-09T15:00:00Z");

      const s = await tickets.targetsSummary(owner);
      expect(s.windowDays).toBe(30);
      const highest = s.byPriority.find((r) => r.priority === "highest")!;
      expect(highest).toMatchObject({ tickets: 2, replyHours: 1, fixHours: 8, replyOnTime: 50 });
      // Nothing is counted for the waiting low ticket yet: its day isn't up.
      expect(s.byPriority.find((r) => r.priority === "low")).toMatchObject({ tickets: 1, replyOnTime: null, fixOnTime: null });
      // Of the replies counted (2 highest), one was on time.
      expect(s.replyOnTime).toBe(50);
      // First replies took 20 and 180 minutes: 100 on average.
      expect(s.avgFirstReplyMinutes).toBe(100);
      expect(s.priorAvgFirstReplyMinutes).toBeNull();
      expect(s.replyByWeek).toHaveLength(6);
      expect(s.weeks).toHaveLength(4);
      // The fixes of the two highest tickets are overdue (8 business hours long gone).
      expect(s.fixOnTime).toBe(0);
    });

    it("is for the team only", async () => {
      expect(await code(tickets.targetsSummary(jo))).toBe("ROLE_NOT_ALLOWED");
      expect(await code(tickets.targetsSummary(bob))).toBe("ROLE_NOT_ALLOWED");
      expect((await tickets.targetsSummary(val)).windowDays).toBe(30);
    });

    it("leaves out tickets older than the window and says null where nothing was counted", async () => {
      const fresh = await scratchDatabase();
      try {
        const o2 = await newOrg(fresh.pool);
        const t2 = new DeskTickets(fresh.pool, o2.orgId, () => clock);
        const a2 = new DeskAuth(fresh.pool, o2.orgId, () => clock);
        const root = await a2.createUser({ email: "r@taper.example", name: "R", role: "owner", password: PW }, null);
        const s = await t2.targetsSummary(root);
        expect(s).toMatchObject({ replyOnTime: null, fixOnTime: null, avgFirstReplyMinutes: null });
        expect(s.byPriority.every((r) => r.tickets === 0 && r.replyOnTime === null)).toBe(true);
      } finally { await fresh.drop(); }
    });
  });

  describe("the client-access overview", () => {
    it("counts client logins, who signed in within 30 days, failed attempts and the feed", async () => {
      // Signed-in rows are stamped by the database's clock, so this part runs on real time.
      clock = new Date();
      await auth.signIn("jo@acme.example", PW);
      for (let i = 0; i < 3; i++) await code(auth.signIn("bob@globex.example", "wrong wrong wrong"));

      const o = await auth.accessOverview(owner);
      expect(o.clientLogins).toBe(2);
      expect(o.activeIn30).toBe(1);
      expect(o.neverSignedIn).toBe(1);
      expect(o.failed30).toBe(3);
      expect(o.lastFailedCompany).toBe("Globex");
      expect(o.companiesWithLogins).toBe(2);
      expect(o.activeByWeek).toHaveLength(8);
      expect(o.activeByWeek.at(-1)).toBe(1);
      const kinds = o.recent.map((e) => e.kind);
      expect(kinds).toContain("signed_in");
      expect(kinds).toContain("failed");
      expect(o.recent.find((e) => e.kind === "failed")).toMatchObject({ email: "bob@globex.example", count: 3, companyName: "Globex" });
    });

    it("leaves staff sign-ins out of the numbers and the feed", async () => {
      await auth.signIn("mike@taper.example", PW);
      const o = await auth.accessOverview(owner);
      expect(o.recent.some((e) => e.email === "mike@taper.example")).toBe(false);
      expect(o.clientLogins).toBe(2);
    });

    it("is for people who manage access: not members, viewers or clients", async () => {
      for (const who of [sam, val, jo, bob]) expect(await code(auth.accessOverview(who))).toBe("ROLE_NOT_ALLOWED");
    });
  });

  describe("the outbox's counts", () => {
    it("counts what was sent this week, what is retrying and what has not been tried", async () => {
      clock = new Date();
      const outbox = new DeskOutbox(db.pool, org.orgId, {}, () => clock);
      const before = await outbox.list(owner); // new logins above already queued their emails
      await appTransaction(db.pool, org.orgId, async (c) => {
        await c.query("select set_config('app.desk_scope', 'staff', true)");
        const ins = (status: string, attempts: number, sentAt: string | null) => c.query(
          `insert into desk_outbox (org_id, kind, to_email, subject, body, status, attempts, sent_at, next_attempt_at)
           values ($1, 'new_login', $2, 'x', 'y', $3, $4, $5, $6)`,
          [org.orgId, `${randomUUID()}@x.example`, status, attempts, sentAt, clock.toISOString()]);
        await ins("sent", 1, new Date(clock.getTime() - 2 * DAY).toISOString());
        await ins("sent", 1, new Date(clock.getTime() - 10 * DAY).toISOString());
        await ins("queued", 2, null);
        await ins("queued", 0, null);
        await ins("queued", 0, null);
      });
      const o = await outbox.list(owner);
      expect(o.sentThisWeek - before.sentThisWeek).toBe(1);
      expect(o.retrying - before.retrying).toBe(1);
      expect(o.waiting - before.waiting).toBe(2);
    });

    it("keeps the outbox to partners and owners", async () => {
      const outbox = new DeskOutbox(db.pool, org.orgId, {}, () => clock);
      expect(await code(outbox.list(sam))).toBe("ROLE_NOT_ALLOWED");
      expect(await code(outbox.list(jo))).toBe("ROLE_NOT_ALLOWED");
    });
  });

  describe("through the API", () => {
    it("serves the three summaries to the team and refuses a client", async () => {
      const api = createApi(auth, { secureCookies: false }, { tickets, outbox: new DeskOutbox(db.pool, org.orgId, {}, () => clock) });
      const session = await auth.signIn("mike@taper.example", PW);
      const cookie = `desk_session=${session.token}`;
      const get = (path: string, cookieHeader = cookie) => api({ method: "GET", path, headers: { host: "desk.example", cookie: cookieHeader }, body: undefined });
      expect((await get("/api/tickets/targets/summary")).status).toBe(200);
      expect((await get("/api/access/overview")).status).toBe(200);
      const client = await auth.signIn("jo@acme.example", PW);
      const asClient = `desk_session=${client.token}`;
      expect((await get("/api/tickets/targets/summary", asClient)).status).toBe(403);
      expect((await get("/api/access/overview", asClient)).status).toBe(403);
    });
  });
});
