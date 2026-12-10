// QA round 3, Mediums (money races and mileage):
//   M-1  a receipt swap makes a new version, so an approval from before it is stale;
//   L-1  an approval racing a receipt swap never leaves an approved expense with the swapped receipt;
//   M-2  of two overlapping pay runs at once, the refused one pays no one;
//   M-3  the same payment key sent by two people at once posts one payment;
//   M-4  a mileage trip can't be booked to the ledger's own accounts.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskExpenses, ensureBooks, ensureDeskApp, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}
const REFUSED = ["VERSION_STALE", "DOCUMENT_STATE", "ID_TAKEN"];

describe.skipIf(!DATABASE_URL)("Taper Desk: money races (QA round 3)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let books: DeskBooks, bills: DeskBills, expenses: DeskExpenses;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser;
  let expense: Record<string, string>, revenue: Record<string, string>;
  let customer: string;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });
  const receiptOf = async (id: string) => (await db.owner.query("select receipt from desk_expense where document_id = $1", [id])).rows[0]!.receipt as string;
  const statusOf = async (id: string) => (await db.owner.query("select status from document where id = $1", [id])).rows[0]!.status as string;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId, () => clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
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
  });
  afterAll(async () => { await db.drop(); });

  const ownExpense = (receipt = "qa_test_a.pdf") => expenses.add(sam, { id: randomUUID(), date: "2026-12-04", accountId: expense["Travel and meals"], description: "qa_test_ lunch", amountCents: 1200, paidWith: "own", receipt });

  it("M-1: refuses an approval from before a receipt swap", async () => {
    const e = await ownExpense();
    const seenByMike = (await expenses.get(owner, e.id)).version;
    expect((await expenses.setReceipt(sam, e.id, { receipt: "qa_test_b_swapped.pdf" })).receipt).toBe("qa_test_b_swapped.pdf");
    expect(await code(expenses.approve(owner, e.id, { expectedVersion: seenByMike }))).toBe("VERSION_STALE");
    expect(await statusOf(e.id)).toBe("submitted");
    const now = await expenses.get(owner, e.id);
    expect(now.version).toBeGreaterThan(seenByMike);
    expect((await expenses.approve(owner, e.id, { expectedVersion: now.version })).status).toBe("to_pay_back");
  });

  it("L-1: an approval racing a receipt swap never approves the swapped receipt", { timeout: 30_000 }, async () => {
    for (let trial = 0; trial < 15; trial++) {
      const e = await ownExpense("qa_test_original.pdf");
      const v = (await expenses.get(owner, e.id)).version;
      const [approve, swap] = await Promise.all([
        code(new Promise((r) => setTimeout(r, trial % 4)).then(() => expenses.approve(owner, e.id, { expectedVersion: v }))),
        code(expenses.setReceipt(sam, e.id, { receipt: "qa_test_swapped.pdf" })),
      ]);
      expect([approve, swap], `trial ${trial}`).not.toEqual(["resolved", "resolved"]);
      for (const r of [approve, swap]) expect(["resolved", ...REFUSED], `trial ${trial}`).toContain(r);
      if (await statusOf(e.id) === "approved") expect(await receiptOf(e.id), `trial ${trial}`).toBe("qa_test_original.pdf");
      else expect(await statusOf(e.id), `trial ${trial}`).toBe("submitted");
    }
  });

  it("M-2: of two overlapping pay runs at once, the refused one pays no one", { timeout: 30_000 }, async () => {
    const s1 = (await bills.addSupplier(owner, { id: randomUUID(), name: "qa_test_ Supplier One" })).id;
    const s2 = (await bills.addSupplier(owner, { id: randomUUID(), name: "qa_test_ Supplier Two" })).id;
    let cents = 6101;
    const approvedBill = async (supplierId: string, ref: string) => {
      const b = await bills.enter(sam, { id: randomUUID(), supplierId, reference: ref, billDate: "2026-12-03", dueOn: "2026-12-30",
        lines: [{ accountId: expense["AI usage"], description: "qa_test_ bill", quantity: "1", unitPrice: ((cents += 101) / 100).toFixed(2) }] });
      return (await bills.approve(priya, b.id, { expectedVersion: b.version })).id;
    };
    for (let trial = 0; trial < 6; trial++) {
      const [F, H, G] = [await approvedBill(s1, `F${trial}`), await approvedBill(s1, `H${trial}`), await approvedBill(s2, `G${trial}`)];
      const [mike, pri] = await Promise.all([
        code(bills.pay(owner, { id: randomUUID(), date: "2026-12-05", billIds: [F, G] })),
        code(bills.pay(priya, { id: randomUUID(), date: "2026-12-05", billIds: [G, H] })),
      ]);
      const paid = async (id: string) => (await bills.get(owner, id)).status === "paid";
      expect([mike, pri].filter((r) => r === "resolved"), `trial ${trial}`).toHaveLength(1);
      // Only the winning run's bills are paid; the bill only the refused run named stays unpaid.
      if (mike === "resolved") { expect(await paid(F)).toBe(true); expect(await paid(H), `trial ${trial}: H`).toBe(false); }
      else { expect(await paid(H)).toBe(true); expect(await paid(F), `trial ${trial}: F`).toBe(false); }
      expect(await paid(G)).toBe(true);
    }
  });

  it("M-3: the same payment key from two people at once posts one payment", { timeout: 30_000 }, async () => {
    for (let trial = 0; trial < 5; trial++) {
      const d = await books.createDraft(sam, { id: randomUUID(), customerId: customer, issuedOn: "2026-12-01", dueOn: "2026-12-31",
        lines: [{ accountId: revenue.Subscriptions, description: "qa_test_ subscription", quantity: "1", unitPrice: "50.00" }] });
      const inv = await books.create(priya, d.id, { expectedVersion: d.version });
      const K = randomUUID();
      const pay = { id: K, date: "2026-12-09", amountCents: 500 };
      const results = await Promise.all([code(books.receivePayment(priya, inv.id, pay)), code(books.receivePayment(owner, inv.id, pay))]);
      expect(results.sort(), `trial ${trial}`).toEqual(["ID_TAKEN", "resolved"]);
      const postings = Number((await db.owner.query("select count(*) from posting where org_id = $1 and request_key like $2", [org.orgId, `%${K}%`])).rows[0]!.count);
      expect(postings, `trial ${trial}`).toBe(1);
    }
  });

  it("M-4: refuses a mileage trip booked to the ledger's own accounts", async () => {
    const setup = await org.store.setup();
    const rounding = setup.allAccounts().find((a) => a.code === "7990")!.id;
    const said = async (accountId: string) => { try { await expenses.add(sam, { id: randomUUID(), paidWith: "own", accountId, miles: "10", date: "2026-12-04", description: "qa_test_ trip" }); return "resolved"; } catch (e) { return (e as Error).message; } };
    expect(await said(rounding)).toBe("Pick an expense account.");
    // An ordinary expense account gets past the account check, so the refusal is the account's.
    expect(await said(expense["Travel and meals"]!)).not.toBe("Pick an expense account.");
  });
});
