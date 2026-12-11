// QA round 5 on the server:
//   R5-L-4  names may use the zero-width joiner and non-joiner (ZWJ emoji, Persian and Indic names);
//   R5-L-5  why sending stopped is kept for the Outbox until an email goes out;
//   R5-L-6  a replayed send-back after a resubmit is stale (409), for bills and expenses;
//   R5-L-7  of two payments racing past what is owed, the loser gets 409;
//   R5-L-8  a retried bill undo that already landed answers with the bill, not an error.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskExpenses, DeskOutbox, ensureBooks, ensureDeskApp, personName, queueMail, resendSender, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}
const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

describe("names with joiners (QA round 5, R5-L-4)", () => {
  it("allows ZWJ emoji and names that use the joiner or non-joiner", () => {
    for (const ok of ["Dana 👩‍💻", "Alex 🏳️‍🌈", "ابراهیم‌زاده", "क्‍ष", "Family 👨‍👩‍👧"]) expect(personName(ok), JSON.stringify(ok)).toBe(ok);
  });
  it("still refuses the other hidden characters", () => {
    for (const bad of ["qa​zero", "qa‎ltr", "qa‏rtl", "qa⁠wj", "qa﻿bom", "qa\u{E0001}tag", "qa­shy"]) {
      expect(() => personName(bad), JSON.stringify(bad)).toThrow(DeskAuthError);
    }
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk: QA round 5 on the server", () => {
  let db: ScratchDatabase;
  let org: Org;
  let books: DeskBooks, bills: DeskBills, expenses: DeskExpenses;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser;
  let expense: Record<string, string>, revenue: string, customer: string, supplier: string;
  const clock = new Date("2026-12-10T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId, () => clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-01");
    books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    bills = new DeskBills(db.pool, org.orgId, link(), () => clock);
    expenses = new DeskExpenses(db.pool, org.orgId, link(), () => clock);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    const accts = await books.accounts(sam);
    expense = Object.fromEntries(accts.expense.map((a) => [a.name, a.id]));
    revenue = accts.revenue[0]!.id;
    customer = randomUUID();
    const r = await org.commands.execute({ key: `p-${customer}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: customer, name: "Cyberdyne", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    supplier = (await bills.addSupplier(priya, { id: randomUUID(), name: "qa_test_ Hosting" })).id;
  });
  afterAll(async () => { await db.drop(); });

  // Each bill a different amount, so none looks like a duplicate of another.
  let price = 40;
  const newBill = () => bills.enter(sam, { id: randomUUID(), supplierId: supplier, reference: `qa_test_${randomUUID().slice(0, 6)}`, billDate: "2026-12-08", dueOn: "2026-12-20",
    lines: [{ accountId: expense["Hosting and database"], description: "qa_test_ hosting", quantity: "1", unitPrice: `${price++}.17` }] });

  it("R5-L-6: a replayed send-back of a bill after its resubmit is stale (409); a plain retry lands once", async () => {
    const b = await newBill();
    const back = await bills.sendBack(priya, b.id, { expectedVersion: b.version, note: "qa_test_first" });
    expect(back.version).toBeGreaterThan(b.version);
    expect(await code(bills.sendBack(priya, b.id, { expectedVersion: b.version, note: "qa_test_first" }))).toBe("resolved"); // a retry
    const resent = await bills.resubmit(sam, b.id, { expectedVersion: back.version });
    expect(resent.version).toBeGreaterThan(back.version);
    expect(await code(bills.resubmit(sam, b.id, { expectedVersion: back.version }))).toBe("resolved"); // a retry
    expect(await code(bills.sendBack(priya, b.id, { expectedVersion: b.version, note: "qa_test_first" }))).toBe("VERSION_STALE");
    expect((await bills.get(priya, b.id)).status).toBe("needs_approval");
  });

  it("R5-L-6: the same for an expense", async () => {
    const e = await expenses.add(sam, { id: randomUUID(), paidWith: "own", date: "2026-12-09", accountId: expense["Travel and meals"], description: "qa_test_l6", amountCents: 1200, receipt: "qa_test_r.pdf" });
    const back = await expenses.sendBack(priya, e.id, { expectedVersion: e.version, note: "qa_test_first" });
    expect(await code(expenses.sendBack(priya, e.id, { expectedVersion: e.version, note: "qa_test_first" }))).toBe("resolved"); // a retry
    const resent = await expenses.resubmit(sam, e.id, { expectedVersion: back.version });
    expect(resent.status).toBe("needs_approval");
    expect(await code(expenses.sendBack(priya, e.id, { expectedVersion: e.version, note: "qa_test_first" }))).toBe("VERSION_STALE");
    expect((await expenses.get(priya, e.id)).status).toBe("needs_approval");
  });

  it("R5-L-8: retrying an undo that already landed answers with the bill, and undoes nothing more", async () => {
    const b = await newBill();
    const approved = await bills.approve(priya, b.id, { expectedVersion: b.version });
    const undone = await bills.undoApproval(owner, b.id, { expectedVersion: approved.version });
    for (let i = 0; i < 3; i++) {
      const again = await bills.undoApproval(owner, b.id, { expectedVersion: approved.version });
      expect(again).toMatchObject({ status: undone.status, version: undone.version });
    }
    const events = await db.owner.query("select count(*) from desk_bill_event where document_id = $1 and kind = 'undone'", [b.id]);
    expect(Number(events.rows[0]!.count)).toBe(1);
    // After it is approved again, the old undo is stale, not a retry.
    const resent = await bills.resubmit(sam, b.id, { expectedVersion: undone.version });
    await bills.approve(priya, b.id, { expectedVersion: resent.version });
    expect(await code(bills.undoApproval(owner, b.id, { expectedVersion: approved.version }))).toBe("VERSION_STALE");
  });

  it("R5-L-7: of two payments racing past what's owed, one lands and the other gets 409", async () => {
    for (let trial = 0; trial < 6; trial++) {
      const d = await books.createDraft(sam, { id: randomUUID(), customerId: customer, issuedOn: "2026-12-01", dueOn: "2026-12-31", lines: [{ accountId: revenue, description: "qa_test_l7", quantity: "1", unitPrice: "10.00" }] });
      const inv = await books.create(priya, d.id, { expectedVersion: d.version });
      const results = await Promise.all([700, 700].map((amountCents) => code(books.receivePayment(priya, inv.id, { id: randomUUID(), date: "2026-12-09", amountCents }))));
      expect(results.sort()).toEqual(["DOCUMENT_STATE", "resolved"]);
      // One after the other, too much is still a plain mistake (400).
      expect(await code(books.receivePayment(priya, inv.id, { id: randomUUID(), date: "2026-12-09", amountCents: 400 }))).toBe("BAD_INPUT");
    }
  });

  it("R5-L-5: the Outbox keeps why sending stopped until an email goes out", async () => {
    await db.owner.query("begin");
    const c = { query: (sql: string, p?: unknown[]) => db.owner.query(sql, p) };
    await queueMail(c as never, org.orgId, [1, 2, 3].map((i) => ({ kind: "ticket_new" as const, to: { email: `qa_test_${i}@example.com` }, subject: "Hi", body: "Body" })));
    await db.owner.query("commit");
    const revoked = new DeskOutbox(db.pool, org.orgId, { sender: resendSender("re_revoked", answer(401, { message: "API key is invalid" })), from: "Taper <desk@taper.example>" }, () => clock);
    expect((await revoked.send()).stopped).toMatch(/API key is invalid/);
    // A new page load (or the scheduled run's result) still says so.
    const later = await new DeskOutbox(db.pool, org.orgId, { sender: resendSender("re_revoked", answer(401, {})), from: "x@taper.example" }).list(owner);
    expect(later.stopped?.reason).toMatch(/API key is invalid/);
    expect(later.stopped?.at).toBe(clock.toISOString());
    // Fixed: the next email that goes out clears it.
    const good = new DeskOutbox(db.pool, org.orgId, { sender: resendSender("re_good", answer(200, { id: "msg_1" })), from: "Taper <desk@taper.example>" }, () => clock);
    expect(await good.send()).toMatchObject({ sent: 3 });
    expect((await good.list(owner)).stopped).toBeNull();
  });
});
