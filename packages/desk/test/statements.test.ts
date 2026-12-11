// Statements and the Books overview: the profit and loss, balance sheet and cash
// flow are summed from the ledger's posted journal lines, so these tests post
// real invoices, payments, bills and expenses through Desk and then check the
// statements to the cent, that the balance sheet balances, that the cash flow
// ties, and the drill-down behind a number.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskCollections, DeskExpenses, DeskStatements, cashGroupOf, createApi, ensureBooks, ensureDeskApp,
  priorRange, type BooksSettings, type DeskUser,
} from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("statement periods and cash groups", () => {
  it("compares a month with the same days of the month before, a year with the year before, else the days just before", () => {
    expect(priorRange("2026-12-01", "2026-12-09")).toEqual({ from: "2026-11-01", to: "2026-11-09" });
    expect(priorRange("2026-03-01", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(priorRange("2026-01-01", "2026-01-15")).toEqual({ from: "2025-12-01", to: "2025-12-15" });
    expect(priorRange("2026-01-01", "2026-12-09")).toEqual({ from: "2025-01-01", to: "2025-12-09" });
    expect(priorRange("2026-11-15", "2026-12-14")).toEqual({ from: "2026-10-16", to: "2026-11-14" });
  });
  it("sorts a cash journal by the biggest line on its other side", () => {
    expect(cashGroupOf([{ role: "receivables", kind: "asset", cents: -500 }])).toBe("customers");
    expect(cashGroupOf([{ role: "payables", kind: "liability", cents: 800 }, { role: null, kind: "expense", cents: 1 }])).toBe("suppliers");
    expect(cashGroupOf([{ role: null, kind: "equity", cents: -10_000 }])).toBe("owner");
    expect(cashGroupOf([{ role: null, kind: "revenue", cents: -10 }])).toBe("other");
    expect(cashGroupOf([])).toBe("other");
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk books: statements and overview", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let settings: BooksSettings;
  let books: DeskBooks, bills: DeskBills, expenses: DeskExpenses, collections: DeskCollections, statements: DeskStatements;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let rev: Record<string, string>, exp: Record<string, string>;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    settings = await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    const now = () => clock;
    books = new DeskBooks(db.pool, org.orgId, link(), now);
    bills = new DeskBills(db.pool, org.orgId, link(), now);
    expenses = new DeskExpenses(db.pool, org.orgId, link(), now);
    collections = new DeskCollections(db.pool, org.orgId, link(), now);
    statements = new DeskStatements(db.pool, org.orgId, link(), now, { bills, expenses, collections });
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    const acme = randomUUID();
    const r = await org.commands.execute({ key: "c-acme", principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    const accts = await books.accounts(val);
    rev = Object.fromEntries(accts.revenue.map((a) => [a.name, a.id]));
    exp = Object.fromEntries(accts.expense.map((a) => [a.name, a.id]));

    const invoice = async (issuedOn: string, dueOn: string, account: string, price: string) => {
      const d = await books.createDraft(sam, { id: randomUUID(), customerId: acme, issuedOn, dueOn, lines: [{ accountId: rev[account], description: account, quantity: "1", unitPrice: price }] });
      return books.create(priya, d.id, { expectedVersion: 1 });
    };
    // November: $1,000 billed and paid. December: $2,500 (part paid), $500 owed, and $200 created then voided.
    const nov = await invoice("2026-11-05", "2026-11-20", "Subscriptions", "1000.00");
    await books.receivePayment(priya, nov.id, { id: randomUUID(), date: "2026-11-20", amountCents: 100000 });
    const setup = await invoice("2026-12-02", "2026-12-16", "Setup fees", "2500.00");
    await books.receivePayment(priya, setup.id, { id: randomUUID(), date: "2026-12-05", amountCents: 100000 });
    await invoice("2026-12-03", "2026-12-20", "Support hours", "500.00");
    const wrong = await invoice("2026-12-04", "2026-12-20", "Support hours", "200.00");
    await books.void(priya, wrong.id, { expectedVersion: wrong.version });

    const dev = (await bills.addSupplier(priya, { id: randomUUID(), name: "Developer 2" })).id;
    const enter = (billDate: string, dueOn: string, account: string, price: string) =>
      bills.enter(sam, { id: randomUUID(), supplierId: dev, reference: randomUUID().slice(0, 8), billDate, dueOn, lines: [{ accountId: exp[account], description: account, quantity: "1", unitPrice: price }] });
    // $800 approved and paid; $300 approved and owed; $150 waiting for approval.
    const paid = await enter("2026-12-01", "2026-12-08", "Contract developers", "800.00");
    await bills.approve(priya, paid.id, { expectedVersion: paid.version });
    await bills.pay(priya, { id: randomUUID(), date: "2026-12-08", billIds: [paid.id] });
    const owed = await enter("2026-12-04", "2026-12-22", "AI usage", "300.00");
    await bills.approve(priya, owed.id, { expectedVersion: owed.version });
    await enter("2026-12-06", "2026-12-20", "Hosting and database", "150.00");

    // Expenses: $89 of Sam's own money and a $38 card charge, both approved.
    const own = await expenses.add(sam, { id: randomUUID(), date: "2026-12-04", accountId: exp["Software and other"], description: "License", amountCents: 8900, paidWith: "own", receipt: "r.pdf" });
    await expenses.approve(priya, own.id, { expectedVersion: own.version });
    const card = await expenses.add(sam, { id: randomUUID(), date: "2026-12-05", accountId: exp["Software and other"], description: "Domain", amountCents: 3800, paidWith: "card" });
    await expenses.approve(priya, card.id, { expectedVersion: card.version });
  });
  afterAll(async () => { await db.drop(); });

  it("adds up the profit and loss for this month against the same days of November", async () => {
    expect(await code(statements.get(jo))).toBe("ROLE_NOT_ALLOWED");
    const { profitAndLoss: pl } = await statements.get(val);
    expect(pl).toMatchObject({ from: "2026-12-01", to: "2026-12-09", priorFrom: "2026-11-01", priorTo: "2026-11-09" });
    expect(Object.fromEntries(pl.revenue.map((l) => [l.name, [l.cents, l.priorCents]]))).toEqual({
      Subscriptions: [0, 100000], "Setup fees": [250000, 0], "Support hours": [50000, 0],
    });
    expect(Object.fromEntries(pl.expenses.map((l) => [l.name, l.cents]))).toEqual({ "Contract developers": 80000, "AI usage": 30000, "Software and other": 12700 });
    expect(pl).toMatchObject({ revenueCents: 300000, expenseCents: 122700, profitCents: 177300, priorRevenueCents: 100000, priorProfitCents: 100000 });
  });

  it("builds a balance sheet that balances, with this year's profit not yet closed", async () => {
    const { balanceSheet: bs } = await statements.get(val);
    expect(Object.fromEntries(bs.assets.map((l) => [l.name, l.cents]))).toEqual({ "Operating account": 120000, "Accounts receivable": 200000 });
    expect(Object.fromEntries(bs.liabilities.map((l) => [l.name, l.cents]))).toEqual({ "Accounts payable": 30000, "Company card": 3800, "Owed to people": 8900 });
    expect(bs).toMatchObject({ profitThisYearCents: 277300, profitEarlierCents: 0, totalAssetsCents: 320000, totalLiabilitiesCents: 42700, totalEquityCents: 277300, balanced: true });
    // As of the end of November: only November's invoice, paid.
    const nov = (await statements.get(val, { from: "2026-11-01", to: "2026-11-30" })).balanceSheet;
    expect(nov).toMatchObject({ totalAssetsCents: 100000, profitThisYearCents: 100000, balanced: true });
  });

  it("shows what moved cash, and it ties from opening to closing", async () => {
    const { cashFlow: cf } = await statements.get(val);
    expect(cf).toMatchObject({ openingCents: 100000, closingCents: 120000, inCents: 100000, outCents: 80000, ties: true });
    expect(cf.groups).toEqual([
      { id: "customers", label: "Customers", inCents: 100000, outCents: 0 },
      { id: "suppliers", label: "Suppliers", inCents: 0, outCents: 80000 },
    ]);
  });

  it("opens the journal lines behind a number, with a running balance", async () => {
    const r = await statements.accountLines(val, settings.receivablesAccountId, { from: "2026-12-01", to: "2026-12-09" });
    expect(r).toMatchObject({ name: "Accounts receivable", kind: "asset", openingCents: 0, closingCents: 200000, cut: false });
    expect(r.lines.map((l) => l.debitCents - l.creditCents).sort((a, b) => a - b)).toEqual([-100000, -20000, 20000, 50000, 250000]);
    expect(r.lines.filter((l) => l.reversal)).toHaveLength(1);
    expect(r.lines.find((l) => l.creditCents === 100000)!.what).toBe("Money in");
    expect(r.lines.find((l) => l.debitCents === 250000)).toMatchObject({ what: expect.stringMatching(/^INV-/), partyName: "Acme" });
    const sales = await statements.accountLines(val, rev["Support hours"]!, { from: "2026-12-01", to: "2026-12-09" });
    expect(sales).toMatchObject({ kind: "revenue", openingCents: 0, closingCents: 50000 });
    expect(await code(statements.accountLines(val, randomUUID()))).toBe("NOT_FOUND");
    expect(await code(statements.accountLines(jo, settings.bankAccountId))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(statements.get(val, { from: "2026-12-09", to: "2026-12-01" }))).toBe("BAD_INPUT");
    expect(await code(statements.get(val, { from: "Dec 1" }))).toBe("BAD_INPUT");
  });

  it("gives the Books overview from the same numbers, with thirteen weeks of known cash", async () => {
    const o = await statements.overview(val);
    expect(o).toMatchObject({
      cashCents: 120000, cashChangeCents: 20000, owedToUsCents: 200000, owedToUsLateCents: 0,
      weOweCents: 42700, billsToApprove: 1, billsToApproveCents: 15000, expensesWaiting: 0,
      profitThisMonthCents: 177300, profitLastMonthCents: 100000,
    });
    expect(o.cashAhead).toHaveLength(13);
    expect(o.cashAhead.slice(0, 3)).toEqual([
      { weekOf: "2026-12-07", inCents: 0, outCents: 8900, endCents: 111100 },
      { weekOf: "2026-12-14", inCents: 200000, outCents: 0, endCents: 311100 },
      { weekOf: "2026-12-21", inCents: 0, outCents: 30000, endCents: 281100 },
    ]);
    expect(o.cashLow).toEqual({ weekOf: "2026-12-07", cents: 111100 });
    expect(o.lateNotCountedCents).toBe(0);
    expect(await code(statements.overview(jo))).toBe("ROLE_NOT_ALLOWED");
  });

  // B4 slice 6: the series behind the number cards' sparklines, what customers owe by age, and the Expenses ring.
  it("gives Books eight weekly balances, six months of profit, what customers owe by age and the expenses this month", async () => {
    const o = await statements.overview(val);
    expect(o.history).toEqual([
      { on: "2026-10-21", cashCents: 0, owedToUsCents: 0, weOweCents: 0 },
      { on: "2026-10-28", cashCents: 0, owedToUsCents: 0, weOweCents: 0 },
      { on: "2026-11-04", cashCents: 0, owedToUsCents: 0, weOweCents: 0 },
      { on: "2026-11-11", cashCents: 0, owedToUsCents: 100000, weOweCents: 0 },
      { on: "2026-11-18", cashCents: 0, owedToUsCents: 100000, weOweCents: 0 },
      { on: "2026-11-25", cashCents: 100000, owedToUsCents: 0, weOweCents: 0 },
      { on: "2026-12-02", cashCents: 100000, owedToUsCents: 250000, weOweCents: 80000 },
      { on: "2026-12-09", cashCents: 120000, owedToUsCents: 200000, weOweCents: 42700 },
    ]);
    // Today's snapshot is the same as the cards' own numbers.
    expect(o.history.at(-1)).toMatchObject({ cashCents: o.cashCents, owedToUsCents: o.owedToUsCents, weOweCents: o.weOweCents });
    expect(o.profitByMonth).toEqual([0, 0, 0, 0, 100000, 177300]);
    expect(o.profitByMonth.at(-1)).toBe(o.profitThisMonthCents);
    expect(o.aging).toEqual([
      { id: "not_due", label: "Not due", cents: 200000, invoices: 2 },
      { id: "d1_30", label: "1 to 30", cents: 0, invoices: 0 },
      { id: "d31_60", label: "31 to 60", cents: 0, invoices: 0 },
      { id: "over_60", label: "Over 60", cents: 0, invoices: 0 },
    ]);
    expect(o.aging.reduce((t, a) => t + a.cents, 0)).toBe(o.owedToUsCents);
    expect(o.owedInvoices).toBe(2);
    expect(o.expensesThisMonth).toBe(2);
  });

  it("gives each profit and loss account its last six months, the voided invoice netting to nothing", async () => {
    const { profitAndLoss: pl } = await statements.get(val);
    expect(pl.months).toEqual(["2026-07-01", "2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01", "2026-12-01"]);
    const line = (name: string) => [...pl.revenue, ...pl.expenses].find((l) => l.name === name)!;
    expect(line("Subscriptions").months).toEqual([0, 0, 0, 0, 100000, 0]);
    expect(line("Setup fees").months).toEqual([0, 0, 0, 0, 0, 250000]);
    expect(line("Support hours").months).toEqual([0, 0, 0, 0, 0, 50000]);
    expect(line("Contract developers").months).toEqual([0, 0, 0, 0, 0, 80000]);
    // The last month is the range's own month up to its end, so it equals the period's figure.
    for (const l of [...pl.revenue, ...pl.expenses]) expect(l.months.at(-1)).toBe(l.cents);
    // A November range ends its six months in November.
    const nov = (await statements.get(val, { from: "2026-11-01", to: "2026-11-30" })).profitAndLoss;
    expect(nov.months.at(-1)).toBe("2026-11-01");
    expect(nov.revenue.find((l) => l.name === "Subscriptions")!.months).toEqual([0, 0, 0, 0, 0, 100000]);
  });

  it("serves statements, lines and the overview over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { statements });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "val@taper.example", password: PW } });
    const cookie = String(si.headers["set-cookie"]).split(";")[0]!;
    const get = (path: string, query?: Record<string, string>) => api({ method: "GET", path, headers: { ...h, cookie }, body: undefined, ...(query ? { query } : {}) });
    const s = await get("/api/statements", { from: "2026-12-01", to: "2026-12-09" });
    expect(s.status).toBe(200);
    expect((s.body as { balanceSheet: { balanced: boolean } }).balanceSheet.balanced).toBe(true);
    expect((await get(`/api/books/accounts/${settings.bankAccountId}/lines`)).status).toBe(200);
    expect(((await get("/api/books/overview")).body as { cashCents: number }).cashCents).toBe(120000);
    expect((await get("/api/statements", { from: "nope" })).status).toBe(400);
  });
});
