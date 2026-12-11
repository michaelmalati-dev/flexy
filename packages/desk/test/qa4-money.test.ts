// QA round 4, money Mediums:
//   M-1  approving, undoing an approval, creating and voiding each move the
//        version, so a replayed or stale request is refused (409) instead of
//        reversing a later, independent approval; a plain retry still lands once;
//   M-2  a partner's or owner's edit of someone else's sent-back expense leaves
//        it sent back for the spender, instead of sending it for approval.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskExpenses, ensureBooks, ensureDeskApp, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}

describe.skipIf(!DATABASE_URL)("Taper Desk: versions and sent-back expenses (QA round 4, M-1, M-2)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let books: DeskBooks, bills: DeskBills, expenses: DeskExpenses;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser;
  let expense: Record<string, string>, revenue: Record<string, string>;
  let customer: string, supplier: string;
  const clock = new Date("2026-12-10T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });
  const statusOf = async (id: string) => (await db.owner.query("select status from document where id = $1", [id])).rows[0]!.status as string;
  /** How many postings the document has made (approve, undo, void): each is one ledger event. */
  const journals = async (id: string) => Number((await db.owner.query("select event_count as n from document where id = $1", [id])).rows[0]!.n);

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
    revenue = Object.fromEntries(accts.revenue.map((a) => [a.name, a.id]));
    customer = randomUUID();
    const r = await org.commands.execute({ key: `p-${customer}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: customer, name: "Oscorp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    supplier = (await bills.addSupplier(priya, { id: randomUUID(), name: "qa_test_ Hosting" })).id;
  });
  afterAll(async () => { await db.drop(); });

  it("M-1: a replayed undo can't reverse a later, independent approval of a bill", async () => {
    const b = await bills.enter(sam, { id: randomUUID(), supplierId: supplier, reference: "qa_test_m1", billDate: "2026-12-08", dueOn: "2026-12-20",
      lines: [{ accountId: expense["Hosting and database"], description: "qa_test_ hosting", quantity: "1", unitPrice: "40.00" }] });
    const approved = await bills.approve(priya, b.id, { expectedVersion: b.version });
    expect(approved.version).toBeGreaterThan(b.version);
    // A retry of the same approval lands once.
    expect(await code(bills.approve(priya, b.id, { expectedVersion: b.version }))).toBe("resolved");
    expect(await journals(b.id)).toBe(1);
    const undone = await bills.undoApproval(owner, b.id, { expectedVersion: approved.version });
    expect(undone.version).toBeGreaterThan(approved.version);
    const resent = await bills.resubmit(sam, b.id, { expectedVersion: undone.version });
    const again = await bills.approve(priya, b.id, { expectedVersion: resent.version });
    expect(await statusOf(b.id)).toBe("approved");
    // Mike's first undo, replayed: refused as stale, and the second approval stands.
    expect(await code(bills.undoApproval(owner, b.id, { expectedVersion: approved.version }))).toBe("VERSION_STALE");
    expect(await statusOf(b.id)).toBe("approved");
    expect(await journals(b.id)).toBe(3); // approve, its reversal, approve again: nothing more
    // An approval from an earlier round is stale too.
    const undoneAgain = await bills.undoApproval(owner, b.id, { expectedVersion: again.version });
    await bills.resubmit(sam, b.id, { expectedVersion: undoneAgain.version });
    expect(await code(bills.approve(priya, b.id, { expectedVersion: resent.version }))).toBe("VERSION_STALE");
    expect(await statusOf(b.id)).toBe("submitted");
  });

  it("M-1: creating an invoice moves its version, so a void with the draft's version is refused", async () => {
    const d = await books.createDraft(sam, { id: randomUUID(), customerId: customer, issuedOn: "2026-12-09", dueOn: "2026-12-31",
      lines: [{ accountId: revenue.Subscriptions, description: "qa_test_ m1", quantity: "1", unitPrice: "25.00" }] });
    const inv = await books.create(priya, d.id, { expectedVersion: d.version });
    expect(inv.version).toBeGreaterThan(d.version);
    expect(await code(books.create(priya, d.id, { expectedVersion: d.version }))).toBe("resolved"); // a retry
    expect(await code(books.void(owner, d.id, { expectedVersion: d.version }))).toBe("VERSION_STALE");
    expect(await statusOf(d.id)).toBe("approved");
    const voided = await books.void(owner, d.id, { expectedVersion: inv.version });
    expect(voided.status).toBe("voided");
    expect(await code(books.void(owner, d.id, { expectedVersion: inv.version }))).toBe("resolved"); // a retry
  });

  it("M-1: an expense approval moves its version", async () => {
    const e = await expenses.add(sam, { id: randomUUID(), paidWith: "own", date: "2026-12-08", accountId: expense["Travel and meals"], description: "qa_test_ lunch", amountCents: 1500, receipt: "qa_test_r.pdf" });
    const a = await expenses.approve(priya, e.id, { expectedVersion: e.version });
    expect(a.version).toBeGreaterThan(e.version);
    expect(await code(expenses.approve(priya, e.id, { expectedVersion: e.version }))).toBe("resolved"); // a retry
    expect(await journals(e.id)).toBe(1);
  });

  it("M-2: an owner's fix to Sam's sent-back expense stays sent back until Sam sends it", async () => {
    const e = await expenses.add(sam, { id: randomUUID(), paidWith: "own", spenderId: sam.id, date: "2026-12-09", accountId: expense["Travel and meals"], description: "qa_test_exp", amountCents: 4201, receipt: "qa_test_r.pdf" });
    const back = await expenses.sendBack(priya, e.id, { expectedVersion: e.version, note: "qa_test_ wrong account" });
    expect(back.status).toBe("sent_back");
    expect(await code(expenses.resubmit(owner, e.id, { expectedVersion: back.version }))).toBe("ROLE_NOT_ALLOWED");
    const fixed = await expenses.update(owner, e.id, { expectedVersion: back.version, date: "2026-12-09", accountId: expense["Software and other"], description: "qa_test_changed_by_owner", amountCents: 45000 });
    expect(fixed.status).toBe("sent_back");
    expect(fixed.amountCents).toBe(45000);
    // Not waiting for approval, so Priya can't approve it.
    expect(await code(expenses.approve(priya, e.id, { expectedVersion: fixed.version }))).toBe("DOCUMENT_STATE");
    expect(await statusOf(e.id)).toBe("draft");
    // Sam sends it on, and then it can be approved.
    const resent = await expenses.resubmit(sam, e.id, { expectedVersion: fixed.version });
    expect(resent.status).toBe("needs_approval");
    expect((await expenses.approve(priya, e.id, { expectedVersion: resent.version })).status).toBe("to_pay_back");
  });

  it("M-2: Sam's own fix still sends it for approval", async () => {
    const e = await expenses.add(sam, { id: randomUUID(), paidWith: "own", date: "2026-12-09", accountId: expense["Travel and meals"], description: "qa_test_exp2", amountCents: 1000, receipt: "qa_test_r.pdf" });
    const back = await expenses.sendBack(priya, e.id, { expectedVersion: e.version, note: "qa_test_ amount" });
    const fixed = await expenses.update(sam, e.id, { expectedVersion: back.version, date: "2026-12-09", accountId: expense["Travel and meals"], description: "qa_test_exp2", amountCents: 1100 });
    expect(fixed.status).toBe("needs_approval");
  });
});
