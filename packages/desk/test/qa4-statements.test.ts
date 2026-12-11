// QA round 4, H-1: the P&L "period before" for a whole month ends on the
// previous month's last day. Before the fix it kept the day number, so
// November (1–30) compared with October 1–30 and lost the Oct 31 invoice.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskBills, DeskBooks, DeskCollections, DeskExpenses, DeskStatements, ensureBooks, ensureDeskApp, priorRange, type DeskUser } from "../src";

describe("priorRange at month ends (QA round 4, H-1)", () => {
  it("compares a whole month with the whole month before", () => {
    expect(priorRange("2026-11-01", "2026-11-30")).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(priorRange("2026-02-01", "2026-02-28")).toEqual({ from: "2026-01-01", to: "2026-01-31" });
    expect(priorRange("2026-09-01", "2026-09-30")).toEqual({ from: "2026-08-01", to: "2026-08-31" });
    expect(priorRange("2026-04-01", "2026-04-30")).toEqual({ from: "2026-03-01", to: "2026-03-31" });
    expect(priorRange("2026-06-01", "2026-06-30")).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    expect(priorRange("2026-12-01", "2026-12-31")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(priorRange("2026-01-01", "2026-01-31")).toEqual({ from: "2025-12-01", to: "2025-12-31" });
    expect(priorRange("2026-03-01", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    // Leap years both ways.
    expect(priorRange("2028-03-01", "2028-03-31")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(priorRange("2028-02-01", "2028-02-29")).toEqual({ from: "2028-01-01", to: "2028-01-31" });
  });
  it("runs year-to-date to a month's end against the same months last year, to that month's end", () => {
    expect(priorRange("2028-01-01", "2028-02-29")).toEqual({ from: "2027-01-01", to: "2027-02-28" });
    expect(priorRange("2027-01-01", "2027-02-28")).toEqual({ from: "2026-01-01", to: "2026-02-28" });
    expect(priorRange("2029-01-01", "2029-02-28")).toEqual({ from: "2028-01-01", to: "2028-02-29" });
    expect(priorRange("2026-01-01", "2026-12-31")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
  });
  it("keeps the day number for part of a month", () => {
    expect(priorRange("2026-12-01", "2026-12-09")).toEqual({ from: "2026-11-01", to: "2026-11-09" });
    expect(priorRange("2026-03-01", "2026-03-30")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(priorRange("2026-10-01", "2026-10-30")).toEqual({ from: "2026-09-01", to: "2026-09-30" });
  });
});

describe.skipIf(!DATABASE_URL)("the P&L for November compares with all of October (QA round 4, H-1)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let statements: DeskStatements;
  let val: DeskUser;
  const clock = new Date("2026-12-10T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-10-01");
    const now = () => clock;
    const books = new DeskBooks(db.pool, org.orgId, link(), now);
    const bills = new DeskBills(db.pool, org.orgId, link(), now);
    const expenses = new DeskExpenses(db.pool, org.orgId, link(), now);
    const collections = new DeskCollections(db.pool, org.orgId, link(), now);
    statements = new DeskStatements(db.pool, org.orgId, link(), now, { bills, expenses, collections });
    const owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: "correct horse battery" }, null);
    const priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: "correct horse battery" }, owner);
    const sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: "correct horse battery" }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: "correct horse battery" }, owner);
    const acme = randomUUID();
    const r = await org.commands.execute({ key: "c-acme", principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    const rev = Object.fromEntries((await books.accounts(val)).revenue.map((a) => [a.name, a.id]));
    const invoice = async (issuedOn: string, price: string) => {
      const d = await books.createDraft(sam, { id: randomUUID(), customerId: acme, issuedOn, dueOn: "2026-12-31", lines: [{ accountId: rev.Subscriptions, description: "qa_test_ month", quantity: "1", unitPrice: price }] });
      await books.create(priya, d.id, { expectedVersion: 1 });
    };
    await invoice("2026-10-01", "100.00");
    await invoice("2026-10-30", "200.00");
    await invoice("2026-10-31", "2250.00"); // the day the old comparison dropped
    await invoice("2026-11-15", "500.00");
  });
  afterAll(async () => { await db.drop(); });

  it("includes October 31 in the period before November", async () => {
    const { profitAndLoss: pl } = await statements.get(val, { from: "2026-11-01", to: "2026-11-30" });
    expect(pl).toMatchObject({ priorFrom: "2026-10-01", priorTo: "2026-10-31", revenueCents: 50000, priorRevenueCents: 255000, priorProfitCents: 255000 });
    const oct = (await statements.get(val, { from: "2026-10-01", to: "2026-10-31" })).profitAndLoss;
    expect(oct.profitCents).toBe(pl.priorProfitCents);
  });
});
