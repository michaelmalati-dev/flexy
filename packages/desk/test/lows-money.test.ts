// QA round 2, Lows (money and time): reused request ids with other content,
// payment keys reused across people, entries dated where the books have no
// period, time repriced or drifting when edited, a $0 rate, approvals lost
// from history, and the smaller money gaps.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskExpenses, DeskSettings, DeskTime, createApi, ensureBooks, ensureDeskApp, refusal, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}
async function message(p: Promise<unknown>): Promise<string> {
  try { await p; return ""; } catch (e) { return (e as Error).message; }
}

describe("ledger refusals as people read them", () => {
  it("says a payment race plainly, without internal ids, and caps a long list of reasons", () => {
    const race = () => refusal([{ code: "SETTLEMENT_EXCEEDS_OPEN", message: "That is more than is open on the debit item 0d3c4e1a-1111-4222-8333-444455556666" } as never]);
    expect(race).toThrow(/Someone else recorded a payment on this at the same time/);
    const many = Array.from({ length: 100 }, (_, i) => ({ code: "AMOUNT_TOO_LARGE", line: i + 1, message: `The amount on journal 0d3c4e1a-1111-4222-8333-${String(i).padStart(12, "0")} is too large` }));
    let said = "";
    try { refusal(many as never); } catch (e) { said = (e as Error).message; }
    expect(said.length).toBeLessThanOrEqual(1000);
    expect(said).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(said).toMatch(/And 95 more\./);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk: money and time precision", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let books: DeskBooks, bills: DeskBills, expenses: DeskExpenses, time: DeskTime, settings: DeskSettings;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser;
  let acme: string, hooli: string, supplier: string;
  let revenue: Record<string, string>, expense: Record<string, string>;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });
  const journals = async () => Number((await db.owner.query("select count(*) from journal where org_id = $1", [org.orgId])).rows[0]!.count);
  const party = async (name: string) => {
    const id = randomUUID();
    const r = await org.commands.execute({ key: `p-${id}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    return id;
  };
  const draft = (customerId: string, price: string, extra: Record<string, unknown> = {}) => ({ id: randomUUID(), customerId, issuedOn: "2026-12-01", dueOn: "2026-12-31",
    lines: [{ accountId: revenue.Subscriptions, description: "qa_test_ subscription", quantity: "1", unitPrice: price }], ...extra });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId, () => clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    bills = new DeskBills(db.pool, org.orgId, link(), () => clock);
    expenses = new DeskExpenses(db.pool, org.orgId, link(), () => clock);
    time = new DeskTime(db.pool, org.orgId, () => clock);
    settings = new DeskSettings(db.pool, org.orgId, () => clock, link());
    acme = await party("Oscorp");
    hooli = await party("Hooli");
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    const accts = await books.accounts(sam);
    revenue = Object.fromEntries(accts.revenue.map((a) => [a.name, a.id]));
    expense = Object.fromEntries(accts.expense.map((a) => [a.name, a.id]));
    supplier = (await bills.addSupplier(owner, { id: randomUUID(), name: "QA Supplies" })).id;
  });
  afterAll(async () => { await db.drop(); });

  it("refuses a request id reused for a different draft, and finds the first one for the same draft", async () => {
    const first = draft(acme, "10.00");
    const d = await books.createDraft(sam, first);
    expect((await books.createDraft(sam, first)).id).toBe(d.id);
    expect(await code(books.createDraft(sam, { ...first, customerId: hooli, lines: [{ ...first.lines[0]!, unitPrice: "999.00" }] }))).toBe("ID_TAKEN");
    const bill = { id: randomUUID(), supplierId: supplier, reference: "QA-1", billDate: "2026-12-01", dueOn: "2026-12-30", lines: [{ accountId: expense["AI usage"], description: "qa_test_ AI", quantity: "1", unitPrice: "20.00" }] };
    await bills.enter(sam, bill);
    expect(await code(bills.enter(sam, { ...bill, reference: "QA-2" }))).toBe("ID_TAKEN");
    const e = { id: randomUUID(), date: "2026-12-04", accountId: expense["Travel and meals"], description: "qa_test_ lunch", amountCents: 1000, paidWith: "own", receipt: "r.pdf" };
    await expenses.add(sam, e);
    expect(await code(expenses.add(sam, { ...e, amountCents: 99900 }))).toBe("ID_TAKEN");
  });

  it("refuses a payment id another person already used, instead of paying twice", async () => {
    const d = await books.createDraft(sam, draft(acme, "300.00"));
    const inv = await books.create(priya, d.id, { expectedVersion: d.version });
    const pay = { id: randomUUID(), date: "2026-12-09", amountCents: 10000 };
    await books.receivePayment(priya, inv.id, pay);
    const before = await journals();
    expect(await code(books.receivePayment(owner, inv.id, pay))).toBe("ID_TAKEN");
    expect(await journals()).toBe(before);
    expect(await code(books.receivePayment(priya, inv.id, pay))).toBe("resolved"); // Priya's own retry is fine
    expect(await journals()).toBe(before);
  });

  it("refuses at entry a date the books have no period for", async () => {
    expect(await message(bills.enter(sam, { id: randomUUID(), supplierId: supplier, reference: "QA-OLD", billDate: "2025-06-01", dueOn: "2025-06-30",
      lines: [{ accountId: expense["AI usage"], description: "qa_test_ old", quantity: "1", unitPrice: "20.00" }] }))).toMatch(/no period for 2025-06-01/);
    expect(await code(expenses.add(sam, { id: randomUUID(), date: "2025-06-01", accountId: expense["Travel and meals"], description: "qa_test_ old", amountCents: 1000, paidWith: "own" }))).toBe("BAD_INPUT");
    expect(await code(books.createDraft(sam, draft(acme, "5.00", { issuedOn: "2025-06-01", dueOn: "2025-06-30" })))).toBe("BAD_INPUT");
  });

  it("prices a time entry from the rate it was logged at, refuses a $0 rate", async () => {
    await settings.setCostRate(owner, 9550);
    const one = await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-08", minutes: 1, description: "qa_test_" });
    expect(one.costMinor).toBe(159);
    expect((await time.updateEntry(sam, one.id, { minutes: 480 })).costMinor).toBe(76400); // was 76,320 by scaling the rounded cost
    await settings.setCostRate(owner, 9999);
    expect((await time.updateEntry(sam, one.id, { description: "qa_test_ renamed" })).costMinor).toBe(76400); // a later rate never reprices it
    expect((await time.updateEntry(sam, one.id, { minutes: 60 })).costMinor).toBe(9550);
    expect(await code(settings.setCostRate(owner, 0))).toBe("BAD_INPUT");
  });

  it("keeps every approval in a bill's history, and shows a voided invoice's original posting", async () => {
    const b = await bills.enter(sam, { id: randomUUID(), supplierId: supplier, reference: "QA-H", billDate: "2026-12-02", dueOn: "2026-12-30",
      lines: [{ accountId: expense["AI usage"], description: "qa_test_ history", quantity: "1", unitPrice: "30.00" }] });
    const a1 = await bills.approve(priya, b.id, { expectedVersion: b.version });
    const undone = await bills.undoApproval(owner, b.id, { expectedVersion: a1.version });
    const back = await bills.resubmit(sam, b.id, { expectedVersion: undone.version });
    await bills.approve(owner, b.id, { expectedVersion: back.version });
    const h = (await bills.get(owner, b.id)).history.filter((e) => e.kind === "approved").map((e) => e.actorName);
    expect(h).toEqual(["Priya", "Mike"]);

    const d = await books.createDraft(sam, draft(acme, "40.00"));
    const inv = await books.create(priya, d.id, { expectedVersion: d.version });
    const voided = await books.void(priya, inv.id, { expectedVersion: inv.version });
    // What it posted (receivables debit, revenue credit) and the reversal of both: four lines, not the reversal's two.
    expect(voided.posting).toHaveLength(4);
    expect(voided.posting.reduce((t, l) => t + l.debitCents - l.creditCents, 0)).toBe(0);
  });

  it("refuses a $0.00 draft and the ledger's rounding account on an expense", async () => {
    expect(await code(books.createDraft(sam, draft(acme, "0.000001", { lines: [{ accountId: revenue.Subscriptions, description: "qa_test_ tiny", quantity: "0.000001", unitPrice: "0.000001" }] })))).toBe("BAD_INPUT");
    const rounding = (await org.store.setup()).allAccounts().find((x) => x.code === "7990")!.id;
    expect(await code(expenses.add(sam, { id: randomUUID(), date: "2026-12-04", accountId: rounding, description: "qa_test_ rounding", amountCents: 500, paidWith: "own" }))).toBe("BAD_INPUT");
  });

  it("tells the browser the company's time zone", async () => {
    const api = createApi(auth, { secureCookies: false }, {});
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "sam@taper.example", password: PW } });
    expect((si.body as { timeZone: string }).timeZone).toBe("America/Chicago");
    const me = await api({ method: "GET", path: "/api/me", headers: { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! }, body: undefined });
    expect((me.body as { timeZone: string }).timeZone).toBe("America/Chicago");
  });
});
