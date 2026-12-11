// B4 slice 4: Customers and a customer's page. A customer's plan (decision 41)
// is a dated history that only partners and owners add to; health comes from
// ticket volume, late replies and how late they pay; "Customer since" is the
// ledger's own record of the party being created; the monthly total is
// compared with what the books posted to Subscriptions; and a client never
// sees a plan, in the code, over the API or in the database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  DeskAuth, DeskAuthError, DeskBooks, DeskCustomers, DeskTickets, DeskTime, createApi, customerHealth, ensureBooks, ensureDeskApp, lastMonth, monthEnds,
  type DeskUser, type StaffTicket,
} from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("customer health (B4 slice 4)", () => {
  it("is good with nothing wrong", () => {
    expect(customerHealth({ ticketsThisWeek: 2, maxDaysLate: 0, repliesLate: 0 })).toEqual({ health: "good", note: null });
  });
  it("is watch for a late invoice, a burst of tickets or a late reply", () => {
    expect(customerHealth({ ticketsThisWeek: 0, maxDaysLate: 12, repliesLate: 0 })).toEqual({ health: "watch", note: "Invoice 12 days late" });
    expect(customerHealth({ ticketsThisWeek: 3, maxDaysLate: 0, repliesLate: 0 })).toEqual({ health: "watch", note: "3 tickets this week" });
    expect(customerHealth({ ticketsThisWeek: 0, maxDaysLate: 0, repliesLate: 1 })).toEqual({ health: "watch", note: "1 reply late" });
  });
  it("is at risk past 30 days late, or with a burst of tickets while an invoice is late", () => {
    expect(customerHealth({ ticketsThisWeek: 0, maxDaysLate: 30, repliesLate: 0 }).health).toBe("watch");
    expect(customerHealth({ ticketsThisWeek: 0, maxDaysLate: 31, repliesLate: 0 }).health).toBe("at_risk");
    expect(customerHealth({ ticketsThisWeek: 3, maxDaysLate: 12, repliesLate: 0 })).toEqual({ health: "at_risk", note: "3 tickets this week, invoice 12 days late" });
  });
  it("counts months back from today", () => {
    expect(monthEnds("2026-12-11", 3)).toEqual(["2026-10-31", "2026-11-30", "2026-12-11"]);
    expect(monthEnds("2027-01-05", 2)).toEqual(["2026-12-31", "2027-01-05"]);
    expect(lastMonth("2026-12-11")).toEqual({ from: "2026-11-01", to: "2026-11-30", label: "November" });
    expect(lastMonth("2027-01-02")).toMatchObject({ from: "2026-12-01", to: "2026-12-31" });
  });
});

describe.skipIf(!DATABASE_URL)("Customers and the customer page, B4 slice 4", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let books: DeskBooks;
  let customers: DeskCustomers;
  let tickets: DeskTickets;
  let time: DeskTime;
  let acme: string, globex: string, initech: string;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });
  const plan = (by: DeskUser, id: string, name: unknown, monthlyCents: unknown, requestId: unknown = randomUUID()) => customers.setPlan(by, id, { name, monthlyCents, requestId });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-10-01");
    books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    customers = new DeskCustomers(db.pool, org.orgId, link(), () => clock, books);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    time = new DeskTime(db.pool, org.orgId, () => clock);
    const party = async (name: string) => {
      const id = randomUUID();
      const r = await org.commands.execute({ key: `p-${id}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
      return id;
    };
    acme = await party("Acme Supply"); globex = await party("Globex"); initech = await party("Initech");
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("keeps a plan as a dated history: partners and owners set it, a retry adds nothing, a member can't", async () => {
    clock = new Date("2026-10-20T15:00:00Z");
    const req = randomUUID();
    expect((await plan(priya, acme, "Starter", 30000, req)).plan).toMatchObject({ name: "Starter", monthlyCents: 30000, setByName: "Priya" });
    expect((await plan(priya, acme, "Starter", 30000, req)).plan).toMatchObject({ name: "Starter" }); // the same request again
    expect(await code(plan(priya, acme, "Growth", 75000, req))).toBe("ID_TAKEN");
    expect(await code(plan(sam, acme, "Growth", 75000))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(plan(priya, acme, "Growth", -1))).toBe("BAD_INPUT");
    expect(await code(plan(priya, acme, "Growth", 12.5))).toBe("BAD_INPUT");
    expect(await code(plan(priya, acme, "x".repeat(61), 100))).toBe("BAD_INPUT");
    clock = new Date("2026-11-20T15:00:00Z");
    expect((await plan(owner, acme, "  Growth  ", 75000)).plan).toMatchObject({ name: "Growth", monthlyCents: 75000 });
    await plan(owner, globex, "Starter", 30000);
    await plan(owner, initech, "Starter", 30000);
    clock = new Date("2026-12-02T15:00:00Z");
    expect((await plan(owner, initech, null, 0)).plan).toBeNull(); // taken away
    // A plan is never changed or removed: the history is append-only.
    await expect(appTransaction(db.pool, org.orgId, (c) => c.query("update desk_customer_plan set monthly_minor = 1"))).rejects.toThrow();
    await expect(appTransaction(db.pool, org.orgId, (c) => c.query("delete from desk_customer_plan"))).rejects.toThrow();
  });

  it("adds the plans up on Customers, month by month, and says when the books don't match", async () => {
    clock = new Date("2026-12-09T15:00:00Z");
    const b = await customers.board(val);
    expect(b.rows.map((r) => [r.name, r.plan?.name ?? null])).toEqual([["Acme Supply", "Growth"], ["Globex", "Starter"], ["Initech", null]]);
    expect(b.monthlyCents).toBe(105000);
    // End of Jul, Aug, Sep, Oct, Nov, and today: Starter for Acme in October, then Growth, Globex and Initech in November, Initech gone in December.
    expect(b.monthlyHistory).toEqual([0, 0, 0, 30000, 135000, 105000]);
    expect(b.books).toEqual({ month: "November", subscriptionsCents: 0 });
    // Every customer was created today, as the ledger recorded it.
    expect(b.rows.every((r) => r.since !== null)).toBe(true);
    expect(b.countHistory.at(-1)).toBe(3);
  });

  it("compares with what the books posted to Subscriptions last month", async () => {
    const revenue = (await books.accounts(val)).revenue.find((a) => a.code === "4000")!.id;
    clock = new Date("2026-11-10T15:00:00Z");
    const d = await books.createDraft(sam, { id: randomUUID(), customerId: acme, issuedOn: "2026-11-05", dueOn: "2026-11-20", lines: [{ accountId: revenue, description: "Growth, November", quantity: "1", unitPrice: "1050.00" }] });
    await books.create(priya, d.id, { expectedVersion: 1 });
    clock = new Date("2026-12-09T15:00:00Z");
    const b = await customers.board(val);
    expect(b.books).toEqual({ month: "November", subscriptionsCents: 105000 });
    expect(b.books!.subscriptionsCents).toBe(b.monthlyCents); // "Matches Books"
  });

  it("works out health from tickets and how late they pay, with the reasons under the name", async () => {
    // The November invoice was due Nov 20: 19 days late on Dec 9.
    let row = (await customers.board(sam)).rows.find((r) => r.id === acme)!;
    expect(row).toMatchObject({ health: "watch", healthNote: "Invoice 19 days late", note: "Invoice 19 days late" });
    for (const s of ["One", "Two", "Three"]) await tickets.create(jo, { id: randomUUID(), subject: `Ticket ${s}`, body: "Help" });
    row = (await customers.board(sam)).rows.find((r) => r.id === acme)!;
    expect(row).toMatchObject({ health: "at_risk", openTickets: 3, weeks: [0, 0, 0, 0, 3] });
    expect(row.healthNote).toBe("3 tickets this week, invoice 19 days late");
    expect(row.lastContact).not.toBeNull();
    const g = (await customers.board(sam)).rows.find((r) => r.id === globex)!;
    expect(g).toMatchObject({ health: "good", note: null, openTickets: 0, lastContact: null });
    expect((await customers.board(sam)).needAttention).toEqual([{ id: acme, name: "Acme Supply" }]);
  });

  it("gives the customer page its tickets, money and support hours, the hours only to those who see everyone's time", async () => {
    const t = (await tickets.list(owner, { view: "all" }) as StaffTicket[]).find((x) => x.subject === "Ticket One")!;
    clock = new Date("2026-12-09T15:40:00Z");
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Looking now", visibility: "client" });
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-08", minutes: 150, partyId: acme });
    const mine = await customers.get(acme, owner);
    expect(mine.profile).toMatchObject({ health: "at_risk", openTickets: 3, last90: 3, avgFirstReplyMinutes: 40, supportMinutesThisYear: 150, canChangePlan: true });
    expect(mine.profile.tickets.map((x) => x.subject)).toEqual(["Ticket Three", "Ticket Two", "Ticket One"]);
    expect(mine.profile.money).toMatchObject({ owedCents: 105000, lateCents: 105000, maxDaysLate: 19, paidCount: 0, avgDaysLate: null });
    const member = await customers.get(acme, sam);
    expect(member.profile.supportMinutesThisYear).toBeNull();
    expect(member.profile.canChangePlan).toBe(false);
    expect(member.plan).toMatchObject({ name: "Growth" });
  });

  it("shows the plan and the ledger's since date on the ticket page's customer card", async () => {
    const t = (await tickets.list(owner, { view: "all" }) as StaffTicket[]).find((x) => x.subject === "Ticket Two")!;
    const d = await tickets.get(t.id, sam);
    if (d.kind !== "staff") throw new Error("expected the team's view");
    expect(d.customer.plan).toMatchObject({ name: "Growth", monthlyCents: 75000 });
    expect(d.customer.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("never shows a client a plan: not in the code, the API or the database", async () => {
    expect(await code(customers.board(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(plan(jo, acme, "Free", 0))).toBe("ROLE_NOT_ALLOWED");
    const d = await tickets.get((await tickets.list(jo) as { id: string }[])[0]!.id, jo);
    expect(JSON.stringify(d)).not.toContain("Growth");
    const rows = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'client', true)");
      return (await c.query("select * from desk_customer_plan")).rows;
    });
    expect(rows).toEqual([]);
    const api = createApi(auth, { secureCookies: false }, { customers });
    const login = await api({ method: "POST", path: "/api/sign-in", body: { email: "jo@acme.example", password: PW }, headers: { host: "x", "content-type": "application/json" } });
    const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
    expect((await api({ method: "GET", path: "/api/customers/board", body: undefined, headers: { host: "x", cookie } })).status).toBe(403);
    const post = await api({ method: "POST", path: `/api/customers/${acme}/plan`, body: { requestId: randomUUID(), name: "Free", monthlyCents: 0 }, headers: { host: "x", cookie, "content-type": "application/json" } });
    expect(post.status).toBe(403);
  });
});
