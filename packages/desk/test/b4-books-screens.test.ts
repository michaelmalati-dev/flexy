// B4 slice 7: what Invoices, Bills, Expenses and Suppliers now carry.
//   - Supplier type (decision 41, migration 0077): partners and owners set it
//     with the supplier; a dated, append-only history in Desk; a client
//     session sees none of it.
//   - Suppliers: paid this year (payments only, a reversed approval left
//     out), and bills still open, which decide the status and Archive.
//   - Invoices: how late each customer usually pays, behind "Taper expects
//     payment" (three or more invoices paid in full).
//   - Expenses: how many this month, for the subtitle.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskExpenses, createApi, ensureBooks, ensureDeskApp, paysLate, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("how late a customer usually pays (Taper expects payment)", () => {
  const inv = (customerId: string | null, dueOn: string | null, paidOn: string | null, status = "paid" as const) => ({ customerId, dueOn, paidOn, status });
  it("averages days past due over the last six invoices paid in full, with at least three", () => {
    expect(paysLate([inv("a", "2026-01-10", "2026-01-30"), inv("a", "2026-02-10", "2026-02-28"), inv("a", "2026-03-10", "2026-03-29")]))
      .toEqual([{ customerId: "a", avgDaysLate: 19, paidCount: 3 }]);
    // Paid early counts as on time, not as negative days.
    expect(paysLate([inv("b", "2026-01-10", "2026-01-01"), inv("b", "2026-02-10", "2026-02-10"), inv("b", "2026-03-10", "2026-03-16")]))
      .toEqual([{ customerId: "b", avgDaysLate: 2, paidCount: 3 }]);
    // Two paid invoices, open ones, no customer or no dates: no average.
    expect(paysLate([inv("c", "2026-01-10", "2026-01-30"), inv("c", "2026-02-10", "2026-02-28"), { ...inv("c", "2026-03-10", null), status: "late" as never }])).toEqual([]);
    expect(paysLate([inv(null, "2026-01-10", "2026-01-30"), inv("d", null, "2026-01-30")])).toEqual([]);
    // Only the newest six count.
    const old = Array.from({ length: 3 }, (_, i) => inv("e", `2025-0${i + 1}-10`, `2025-0${i + 4}-10`));
    const recent = Array.from({ length: 6 }, (_, i) => inv("e", `2026-0${i + 1}-10`, `2026-0${i + 1}-15`));
    expect(paysLate([...old, ...recent])).toEqual([{ customerId: "e", avgDaysLate: 5, paidCount: 6 }]);
  });
});

describe.skipIf(!DATABASE_URL)("Books screens, B4 slice 7", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let bills: DeskBills, books: DeskBooks, expenses: DeskExpenses;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let exp: Record<string, string>;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    const now = () => clock;
    bills = new DeskBills(db.pool, org.orgId, link(), now);
    books = new DeskBooks(db.pool, org.orgId, link(), now);
    expenses = new DeskExpenses(db.pool, org.orgId, link(), now);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    const acme = randomUUID();
    const r = await org.commands.execute({ key: "c-acme", principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    exp = Object.fromEntries((await books.accounts(val)).expense.map((a) => [a.name, a.id]));
  });
  afterAll(async () => { await db.drop(); });

  const find = async (id: string) => (await bills.suppliers(val)).find((s) => s.id === id)!;

  it("keeps a supplier's type: set on adding, changed and cleared on editing, partners and owners only, never twice for a retry", async () => {
    const id = randomUUID();
    const s = await bills.addSupplier(priya, { id, name: "Cloud Hosting Co", type: "  Hosting  " });
    expect(s).toMatchObject({ type: "Hosting", openBills: 0, paidThisYearCents: 0, owedCents: 0 });
    // A retry of the same add changes nothing.
    await bills.addSupplier(priya, { id, name: "Cloud Hosting Co", type: "Hosting" });
    const req = randomUUID();
    expect((await bills.updateSupplier(priya, id, { requestId: req, expectedVersion: s.version, type: "Cloud" })).type).toBe("Cloud");
    await bills.updateSupplier(priya, id, { requestId: req, expectedVersion: s.version, type: "Cloud" });
    // The same type again adds no row; clearing it does.
    await bills.updateSupplier(priya, id, { requestId: randomUUID(), expectedVersion: s.version, type: "Cloud" });
    expect((await bills.updateSupplier(owner, id, { requestId: randomUUID(), expectedVersion: s.version, type: "" })).type).toBeNull();
    const history = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      return (await c.query("select type from desk_supplier_type where party_id = $1 order by created_at, seq", [id])).rows.map((r) => r.type);
    });
    expect(history).toEqual(["Hosting", "Cloud", null]);
    // Who may, and what is refused.
    expect(await code(bills.updateSupplier(sam, id, { requestId: randomUUID(), expectedVersion: s.version, type: "X" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(bills.addSupplier(sam, { id: randomUUID(), name: "Nope", type: "X" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(bills.updateSupplier(priya, id, { requestId: randomUUID(), expectedVersion: s.version, type: "x".repeat(41) }))).toBe("BAD_INPUT");
    expect(await code(bills.updateSupplier(priya, id, { requestId: randomUUID(), expectedVersion: s.version, type: 7 }))).toBe("BAD_INPUT");
    expect(await code(bills.addSupplier(priya, { id: randomUUID(), name: "Bad", type: ["Hosting"] }))).toBe("BAD_INPUT");
    // Rows can't be changed or removed.
    await expect(appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("update desk_supplier_type set type = 'Y' where party_id = $1", [id]);
    })).rejects.toThrow();
  });

  it("shows a client session no supplier types, and the API takes the type", async () => {
    const rows = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'client', true)");
      return (await c.query("select * from desk_supplier_type")).rows;
    });
    expect(rows).toEqual([]);
    await expect(appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'client', true)");
      await c.query("insert into desk_supplier_type (id, org_id, party_id, type, set_by) values ($1, $2, $3, 'x', $4)", [randomUUID(), org.orgId, randomUUID(), jo.id]);
    })).rejects.toThrow();
    expect(await code(bills.suppliers(jo))).toBe("ROLE_NOT_ALLOWED");

    const api = createApi(auth, { secureCookies: false }, { bills });
    const session = async (email: string) => {
      const login = await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } });
      const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
      return (path: string, body?: unknown) => api({ method: body ? "POST" : "GET", path, body, headers: { host: "x", cookie, ...(body ? { "content-type": "application/json" } : {}) } });
    };
    const as = await session("priya@taper.example");
    const added = await as("/api/suppliers", { id: randomUUID(), name: "Contract Dev Group", type: "Contractor" });
    expect(added.status).toBe(201);
    const s = (added.body as { supplier: { id: string; version: number; type: string } }).supplier;
    expect(s.type).toBe("Contractor");
    const edited = await as(`/api/suppliers/${s.id}`, { requestId: randomUUID(), expectedVersion: s.version, type: "Contractors" });
    expect((edited.body as { supplier: { type: string } }).supplier.type).toBe("Contractors");
    expect(((await (await session("jo@acme.example"))("/api/suppliers")).status)).toBe(403);
  });

  it("adds up what was paid this year and counts open bills, leaving an undone approval out", async () => {
    const sup = (await bills.addSupplier(priya, { id: randomUUID(), name: "Developer 2", type: "Contractor" })).id;
    const enter = (price: string, ref: string) => bills.enter(sam, {
      id: randomUUID(), supplierId: sup, reference: ref, billDate: "2026-12-01", dueOn: "2026-12-08",
      lines: [{ accountId: exp["Contract developers"], description: "Engineering", quantity: "1", unitPrice: price }],
    });
    // $800 approved and paid; $300 approved, owed; $150 approved then undone (a reversal): waiting again.
    const paid = await enter("800.00", "A");
    await bills.approve(priya, paid.id, { expectedVersion: paid.version });
    await bills.pay(priya, { id: randomUUID(), date: "2026-12-08", billIds: [paid.id] });
    const owed = await enter("300.00", "B");
    await bills.approve(priya, owed.id, { expectedVersion: owed.version });
    const undone = await enter("150.00", "C");
    const approved = await bills.approve(priya, undone.id, { expectedVersion: undone.version });
    await bills.undoApproval(priya, undone.id, { expectedVersion: approved.version });
    expect(await find(sup)).toMatchObject({ paidThisYearCents: 80000, owedCents: 30000, openBills: 2, bills: 3 });
    // Nothing open stops archiving; with bills open it is refused.
    expect(await code(bills.archiveSupplier(priya, sup, { requestId: randomUUID(), expectedVersion: (await find(sup)).version }))).toBe("DOCUMENT_STATE");
    // A supplier paid only last year shows nothing paid this year.
    const old = (await bills.addSupplier(priya, { id: randomUUID(), name: "Old Print Shop", type: "Printing" })).id;
    expect(await find(old)).toMatchObject({ paidThisYearCents: 0, owedCents: 0, openBills: 0, type: "Printing" });
  });

  it("lists how late each customer usually pays with the invoices", async () => {
    const list = await books.listInvoices(val);
    expect(list.paysLate).toEqual(paysLate(list.invoices));
  });

  it("counts this month's expenses", async () => {
    const add = (date: string) => expenses.add(sam, { id: randomUUID(), date, accountId: exp["Software and other"], description: "License", amountCents: 1000, paidWith: "own", receipt: "r.pdf" });
    await add("2026-12-04");
    await add("2026-12-05");
    await add("2026-11-20");
    expect((await expenses.list(priya)).thisMonthCount).toBe(2);
    // A member sees only their own: Sam made all of them.
    expect((await expenses.list(sam)).thisMonthCount).toBe(2);
    expect((await expenses.list(owner, { view: "waiting" })).thisMonthCount).toBe(2);
  });
});
