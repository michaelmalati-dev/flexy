// QA round 4, Lows on the server:
//   L-1   a client admin's login-creation 429 carries Retry-After;
//   L-2   a rate request id from another organization gets 409, not a 500;
//   L-3   an earlier reminder can't be emailed after a later one was logged;
//   L-4   more invisible characters and web-address forms are refused in names;
//   L-5   whitespace-only passwords are refused;
//   L-6   a role change ends the person's sessions;
//   L-7   a client-scoped transaction can't read sessions, the sign-in log or
//         the security rules, nor change logins or the shared ticket counter;
//   L-8   deleting someone else's time entry answers 404;
//   L-9   a payment key reused with other content gets 409;
//   L-10  the loser of a timesheet decision race gets 409;
//   L-11  the time report says when hours were logged at different cost rates.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  CLIENT_NEW_LOGINS, DeskAuth, DeskAuthError, DeskBooks, DeskCollections, DeskCustomers, DeskSettings, DeskTickets, DeskTime,
  ensureBooks, ensureDeskApp, personName, type DeskUser,
} from "../src";

const PW = "correct horse battery";
async function attempt(p: Promise<unknown>): Promise<{ code: string; retryAfter?: number | undefined }> {
  try { await p; return { code: "resolved" }; } catch (e) {
    return e instanceof DeskAuthError ? { code: e.code, retryAfter: e.retryAfterSeconds } : { code: `OTHER: ${String((e as Error).message ?? e)}` };
  }
}
const code = async (p: Promise<unknown>) => (await attempt(p)).code;

describe("names (QA round 4, L-4)", () => {
  it("refuses the invisible characters and web-address forms QA found", () => {
    for (const bad of [
      "qa_test Soft­Hyphen", "qa_test Tag\u{E0041}x", "qa_test_Mongol᠎Sep", "qa_test_HangulㅤFiller", "qa_test_Braille⠀Blank",
      "qa_test_Combining͏Grapheme", "qa_test_evil.Shop", "qa_test_evil.SHOP", "qa_test_evil.xn--p1ai", "qa_test x1.2.3.4", "qa_test_9.9.9.9",
    ]) expect(() => personName(bad), JSON.stringify(bad)).toThrow(DeskAuthError);
  });
  it("still allows ordinary names", () => {
    for (const ok of ["St.John Smith", "J.R. Ewing", "O'Brien", "José Núñez", "Mary-Ann Lee", "Dr. Ruth", "Anne Marie ❤️"]) expect(personName(ok)).toBe(ok);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk: QA round 4 Lows on the server", () => {
  let db: ScratchDatabase;
  let org: Org, other: Org;
  let auth: DeskAuth;
  let books: DeskBooks, collections: DeskCollections, time: DeskTime, tickets: DeskTickets;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, jo: DeskUser;
  let acme: string, revenue: string;
  let clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    other = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId, () => clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-09-01");
    books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    collections = new DeskCollections(db.pool, org.orgId, link(), () => clock);
    time = new DeskTime(db.pool, org.orgId, () => clock);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    acme = randomUUID();
    const r = await org.commands.execute({ key: `p-${acme}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    revenue = (await books.accounts(sam)).revenue[0]!.id;
  });
  afterAll(async () => { await db.drop(); });

  it("L-1: tells a client admin at the login limit when to try again", async () => {
    for (let i = 0; i < CLIENT_NEW_LOGINS.hour; i++) {
      await auth.createUser({ email: `qa_test_l1_${i}@acme.example`, name: `QA ${i}`, role: "client_user", partyId: acme, password: PW }, jo);
      clock = new Date(clock.getTime() + 60_000);
    }
    const r = await attempt(auth.createUser({ email: "qa_test_l1_x@acme.example", name: "QA x", role: "client_user", partyId: acme, password: PW }, jo));
    expect(r.code).toBe("TOO_MANY");
    // The first of the hour's logins was made 5 minutes ago: about 55 minutes to wait.
    expect(r.retryAfter).toBeGreaterThan(54 * 60);
    expect(r.retryAfter).toBeLessThanOrEqual(56 * 60);
  });

  it("L-2: a rate request id used in another organization is taken (409), and says nothing more", async () => {
    await ensureDeskApp({ store: other.store, commands: other.commands });
    const otherAuth = new DeskAuth(db.pool, other.orgId);
    const otherOwner = await otherAuth.createUser({ email: "boss@org2.example", name: "Boss", role: "owner", password: PW }, null);
    const key = randomUUID();
    await new DeskSettings(db.pool, other.orgId).setDefaultClientRate(otherOwner, { cents: 15000, requestId: key });
    expect(await code(new DeskSettings(db.pool, org.orgId).setDefaultClientRate(owner, { cents: 13000, requestId: key }))).toBe("ID_TAKEN");
    expect(await code(new DeskCustomers(db.pool, org.orgId, link()).setRate(owner, acme, { cents: 13000, requestId: key }))).toBe("ID_TAKEN");
  });

  it("L-3: an earlier reminder isn't emailed after a later one, so the same past-due email isn't sent again", async () => {
    await db.owner.query("update party set email = 'ap@acme.example' where id = $1", [acme]);
    const d = await books.createDraft(sam, { id: randomUUID(), customerId: acme, issuedOn: "2026-10-01", dueOn: "2026-10-25", lines: [{ accountId: revenue, description: "qa_test_l3", quantity: "1", unitPrice: "100.00" }] });
    await books.create(priya, d.id, { expectedVersion: d.version });
    const emails = async () => Number((await db.owner.query("select count(*) from desk_outbox where org_id = $1 and kind = 'collection_reminder' and ref_id = $2", [org.orgId, d.id])).rows[0]!.count);
    expect(await code(collections.logStep(sam, d.id, { id: randomUUID(), step: "day_30", send: true }))).toBe("resolved");
    for (const step of ["day_14", "day_1", "before_due"]) {
      expect(await code(collections.logStep(sam, d.id, { id: randomUUID(), step, send: true })), step).toBe("DOCUMENT_STATE");
    }
    expect(await emails()).toBe(1);
    // Logging an earlier step without the email is still fine.
    expect(await code(collections.logStep(sam, d.id, { id: randomUUID(), step: "day_14" }))).toBe("resolved");
  });

  it("L-5: refuses passwords of spaces and tabs only", async () => {
    for (const blank of [" ".repeat(12), "\t\t\t\t\t\t      "]) {
      expect(await code(auth.createUser({ email: `qa_test_l5_${randomUUID().slice(0, 6)}@taper.example`, name: "QA", role: "viewer", password: blank }, owner))).toBe("WEAK_PASSWORD");
      expect(await code(auth.changePassword(sam.id, PW, blank))).toBe("WEAK_PASSWORD");
      expect(await code(auth.resetPassword(sam.id, blank, owner, owner.id))).toBe("WEAK_PASSWORD");
    }
    // Spaces inside a real password are fine.
    expect(await code(auth.resetPassword(sam.id, "correct horse battery staple", owner, owner.id))).toBe("resolved");
    sam = (await auth.signIn("sam@taper.example", "correct horse battery staple")).user;
  });

  it("L-6: a role change ends the person's sessions", async () => {
    const u = await auth.createUser({ email: "qa_test_l6@taper.example", name: "QA Six", role: "member", password: PW }, owner);
    const s = await auth.signIn("qa_test_l6@taper.example", PW);
    expect(await auth.authenticate(s.token)).not.toBeNull();
    await auth.setRole(u.id, "partner", owner, owner.id);
    expect(await auth.authenticate(s.token)).toBeNull();
    const s2 = await auth.signIn("qa_test_l6@taper.example", PW);
    await auth.setRole(u.id, "viewer", owner, owner.id);
    expect(await auth.authenticate(s2.token)).toBeNull();
  });

  it("L-7: a client-scoped transaction sees no sessions, sign-in log or rules, and changes no login or counter", async () => {
    await auth.signIn("jo@acme.example", PW);
    await tickets.create(jo, { id: randomUUID(), subject: "qa_test_l7", body: "still works" });
    const asClient = <T>(work: (c: { query: (s: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> }) => Promise<T>) =>
      appTransaction(db.pool, org.orgId, async (c) => { await c.query("select set_config('app.desk_scope', $1, true)", [acme]); return work(c as never); });
    const counts = await asClient(async (c) => ({
      sessions: Number((await c.query("select count(*) as n from desk_session")).rows[0]!.n),
      log: Number((await c.query("select count(*) as n from desk_sign_in_log")).rows[0]!.n),
      rules: Number((await c.query("select count(*) as n from desk_security_policy")).rows[0]!.n),
      users: Number((await c.query("select count(*) as n from desk_user")).rows[0]!.n),
    }));
    expect(counts).toMatchObject({ sessions: 0, log: 0, rules: 0 });
    expect(counts.users).toBeGreaterThan(0); // reading logins stays open by decision
    const changed = await asClient(async (c) => ({
      role: (await c.query("update desk_user set role = 'client_admin' where email = 'jo@acme.example'")).rowCount,
      rules: (await c.query("update desk_security_policy set max_failed_attempts = 20")).rowCount,
      counter: (await c.query("update desk_ticket_counter set last_number = 0")).rowCount,
    }));
    expect(changed).toEqual({ role: 0, rules: 0, counter: 0 });
    await expect(asClient((c) => c.query("insert into desk_user (id, org_id, kind, email, name, role, status, password_hash) values ($1, $2, 'client', 'x@acme.example', 'X', 'client_admin', 'active', 'x')", [randomUUID(), org.orgId]))).rejects.toThrow();
    // Staff and unscoped work (sign-in, sessions) still see them.
    const staff = await appTransaction(db.pool, org.orgId, async (c) => Number((await c.query("select count(*) as n from desk_session")).rows[0]!.n));
    expect(staff).toBeGreaterThan(0);
  });

  it("L-8: deleting someone else's time entry is not found (404) and changes nothing", async () => {
    const e = await time.addEntry(priya, { id: randomUUID(), workDate: "2026-12-08", minutes: 30 });
    expect(await code(time.deleteEntry(sam, e.id))).toBe("NOT_FOUND");
    expect(await code(time.deleteEntry(sam, e.id))).toBe("NOT_FOUND");
    expect((await db.owner.query("select count(*) from desk_time_entry where id = $1", [e.id])).rows[0]!.count).toBe("1");
    // Deleting your own twice is still fine.
    const mine = await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-08", minutes: 30 });
    expect(await code(time.deleteEntry(sam, mine.id))).toBe("resolved");
    expect(await code(time.deleteEntry(sam, mine.id))).toBe("resolved");
  });

  it("L-9: a payment key sent again with another amount, date or reference is taken (409)", async () => {
    const d = await books.createDraft(sam, { id: randomUUID(), customerId: acme, issuedOn: "2026-12-01", dueOn: "2026-12-31", lines: [{ accountId: revenue, description: "qa_test_l9", quantity: "1", unitPrice: "10.00" }] });
    const inv = await books.create(priya, d.id, { expectedVersion: d.version });
    const K = randomUUID();
    await books.receivePayment(priya, inv.id, { id: K, date: "2026-12-09", amountCents: 100 });
    expect(await code(books.receivePayment(priya, inv.id, { id: K, date: "2026-12-09", amountCents: 200 }))).toBe("ID_TAKEN");
    expect(await code(books.receivePayment(priya, inv.id, { id: K, date: "2026-12-08", amountCents: 100 }))).toBe("ID_TAKEN");
    expect(await code(books.receivePayment(priya, inv.id, { id: K, date: "2026-12-09", amountCents: 100, reference: "x" }))).toBe("ID_TAKEN");
    expect(await code(books.receivePayment(priya, inv.id, { id: K, date: "2026-12-09", amountCents: 100 }))).toBe("resolved");
  });

  it("L-10: two approvals and a rejection of one week at once: one wins, the others get 409", async () => {
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-11-03", minutes: 60 });
    await time.submitWeek(sam, "2026-11-02");
    const results = await Promise.all([
      code(time.decide(priya, sam.id, "2026-11-02", "approve")),
      code(time.decide(owner, sam.id, "2026-11-02", "approve")),
      code(time.decide(owner, sam.id, "2026-11-02", "reject", "qa_test_ no")),
    ]);
    expect(results.filter((r) => r === "resolved")).toHaveLength(1);
    expect(new Set(results.filter((r) => r !== "resolved"))).toEqual(new Set(["TIMESHEET_LOCKED"]));
  });

  it("L-11: the report lists the cost rates the hours were logged at", async () => {
    const settings = new DeskSettings(db.pool, org.orgId, () => clock);
    await settings.setCostRate(owner, 9500);
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-11-17", minutes: 7, partyId: acme });
    await settings.setCostRate(owner, 9000);
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-11-18", minutes: 7, partyId: acme });
    const one = (await time.report(owner, { from: "2026-11-17", to: "2026-11-17" })).clientHours;
    expect(one).toMatchObject({ costRates: [9500], costRateCents: 9000, costMinor: 1108 });
    const both = (await time.report(owner, { from: "2026-11-16", to: "2026-11-22" })).clientHours;
    expect(both.costRates).toEqual([9000, 9500]);
  });
});
