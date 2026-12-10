// Books: the Taper chart and invoices. Every write is a ledger document or
// payment, posted by the posting engine as the person who asked, so these
// tests read the ledger's own journals, open items and audit trail too.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { checkInvariants, verifyChains } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBooks, TAPER_CHART, createApi, ensureBooks, ensureDeskApp, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk books: invoices", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let books: DeskBooks;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let acme: string, globex: string;
  let revenue: Record<string, string>;
  let clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  const party = async (name: string) => {
    const id = randomUUID();
    const r = await org.commands.execute({ key: `p-${id}`, principalId: org.ids.michael!, command: { type: "party.create", party: {
      id, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    return id;
  };
  const draft = (extra: Record<string, unknown> = {}) => ({
    id: randomUUID(), customerId: acme, issuedOn: "2026-12-01", dueOn: "2026-12-15",
    lines: [
      { accountId: revenue.Subscriptions, description: "Monthly subscription, December", quantity: "1", unitPrice: "750.00" },
      { accountId: revenue["Support hours"], description: "Support, 3.5 hours", quantity: "3.5", unitPrice: "150.00" },
    ],
    ...extra,
  });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    acme = await party("Acme Supply");
    globex = await party("Globex");
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("says the books aren't set up until they are, then sets up Taper's chart once", async () => {
    expect(await code(books.listInvoices(val))).toBe("NOT_CONFIGURED");
    await ensureDeskApp(link());
    const a = await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    const b = await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    expect(b).toEqual(a);
    const setup = await org.store.setup();
    // The receivables account already in the ledger is used as it is.
    expect(a.receivablesAccountId).toBe(org.ids.receivables);
    for (const c of TAPER_CHART) expect(setup.allAccounts().some((x) => x.code === c.code)).toBe(true);
    const entity = setup.entity(a.entityId)!;
    expect(entity).toMatchObject({ code: "TAPER", functionalCurrency: "USD" });
    const dec = setup.periods(entity.calendarId).find((p) => p.fiscalYear === 2026 && p.number === 12)!;
    const jan = setup.periods(entity.calendarId).find((p) => p.fiscalYear === 2027 && p.number === 1)!;
    expect(setup.periodStatus(entity.id, dec.id, "gl", setup.baseLayerId())).toBe("open");
    expect(setup.periodStatus(entity.id, jan.id, "gl", setup.baseLayerId())).toBe("open");
    const accounts = await books.accounts(val);
    expect(accounts.revenue.map((x) => x.name)).toEqual(["Subscriptions", "Setup fees", "Support hours"]);
    expect(accounts.expense.map((x) => x.name)).toContain("Contract developers");
    revenue = Object.fromEntries(accounts.revenue.map((x) => [x.name, x.id]));
    // The settings never change, even at the database.
    let error = "";
    try { await db.owner.query("update desk_books set bank_account_id = card_account_id where org_id = $1", [org.orgId]); } catch (e) { error = (e as Error).message; }
    expect(error).toMatch(/APPEND_ONLY|refuse/i);
  });

  it("lets members draft and partners create; viewers read; clients see nothing", async () => {
    expect(await code(books.createDraft(val, draft()))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(books.listInvoices(jo))).toBe("ROLE_NOT_ALLOWED");
    const d = await books.createDraft(sam, draft());
    expect(d).toMatchObject({ status: "draft", number: null, totalCents: 127500, customerName: "Acme Supply", createdByName: "Sam" });
    expect(await code(books.create(sam, d.id, { expectedVersion: 1 }))).toBe("ROLE_NOT_ALLOWED");
    expect((await books.listInvoices(val)).invoices.map((i) => i.id)).toContain(d.id);
    expect(await code(books.getInvoice(jo, d.id))).toBe("ROLE_NOT_ALLOWED");
  });

  it("finds the first draft when a save is retried, and refuses someone else's request id", async () => {
    const input = draft({ customerId: globex });
    const a = await books.createDraft(sam, input);
    const b = await books.createDraft(sam, input);
    expect(b.id).toBe(a.id);
    expect(await code(books.createDraft(priya, input))).toBe("ID_TAKEN");
    const { rows } = await db.owner.query("select count(*)::int as n from document_version v join document d on d.id = v.document_id where d.org_id = $1 and v.header->>'partyId' = $2", [org.orgId, globex]);
    expect(rows[0]!.n).toBe(1);
    // A refused save gives the request id back, so the fixed form can be sent again with it.
    const bad = draft({ lines: [] });
    expect(await code(books.createDraft(sam, bad))).toBe("BAD_INPUT");
    const fixed = await books.createDraft(sam, { ...draft(), id: bad.id });
    expect(fixed.status).toBe("draft");
  });

  it("checks the input", async () => {
    for (const bad of [
      { customerId: "x" }, { issuedOn: "soon" }, { dueOn: "2026-11-01" }, { lines: [] },
      { lines: [{ accountId: org.ids.supplies, description: "Not revenue", quantity: "1", unitPrice: "1" }] },
      { lines: [{ accountId: revenue.Subscriptions, description: "Free", quantity: "1", unitPrice: "0" }] },
      { lines: [{ accountId: revenue.Subscriptions, description: "Negative", quantity: "-1", unitPrice: "10" }] },
      { lines: [{ accountId: revenue.Subscriptions, description: " ", quantity: "1", unitPrice: "10" }] },
    ]) {
      expect(await code(books.createDraft(sam, draft(bad)))).toBe("BAD_INPUT");
    }
    // QA M4: nothing dated after today, so every screen and the statements count the same invoices.
    expect(await code(books.createDraft(sam, draft({ issuedOn: "2026-12-10", dueOn: "2026-12-31" })))).toBe("BAD_INPUT");
  });

  it("keeps two people's edits apart", async () => {
    const d = await books.createDraft(sam, draft());
    const edit = (q: string) => books.updateDraft(sam, d.id, { ...draft({ lines: [{ accountId: revenue["Setup fees"], description: "Setup", quantity: q, unitPrice: "100.00" }] }), expectedVersion: 1 });
    const results = await Promise.all([code(edit("2")), code(edit("3"))]);
    expect(results.sort()).toEqual(["VERSION_STALE", "resolved"]);
    const after = await books.getInvoice(sam, d.id);
    expect(after.version).toBe(2);
    expect([20000, 30000]).toContain(after.totalCents);
    await books.deleteDraft(sam, d.id, { expectedVersion: 2 });
    expect(await code(books.getInvoice(sam, d.id))).toBe("NOT_FOUND");
  });

  it("creates an invoice in one posting, as the person, and a retry gets the same invoice", async () => {
    const d = await books.createDraft(sam, draft());
    const [a, b] = await Promise.all([books.create(priya, d.id, { expectedVersion: 1 }), books.create(priya, d.id, { expectedVersion: 1 })]);
    expect(a.number).toMatch(/^INV-\d+$/);
    expect(b.number).toBe(a.number);
    expect(a).toMatchObject({ status: "owed", openCents: 127500, dueOn: "2026-12-15" });
    expect(a.posting.map((l) => [l.accountName, l.debitCents, l.creditCents])).toEqual([
      ["Accounts receivable", 127500, 0], ["Subscriptions", 0, 75000], ["Support hours", 0, 52500],
    ]);
    // The ledger's posting names Priya, not the app.
    const { rows } = await db.owner.query(
      `select p.principal_id from posting p join journal j on j.posting_id = p.id where j.id = (select journal_ids[1] from document where id = $1)`, [d.id]);
    expect(rows[0]!.principal_id).toBe(priya.id);
    expect(await code(books.updateDraft(sam, d.id, { ...draft(), expectedVersion: 1 }))).toBe("DOCUMENT_STATE");
  });

  it("takes payments in parts, once each, never more than is owed, and works out paid", async () => {
    const d = await books.createDraft(sam, draft({ customerId: globex, issuedOn: "2026-12-02", dueOn: "2026-12-16" }));
    await books.create(priya, d.id, { expectedVersion: 1 });
    expect(await code(books.receivePayment(sam, d.id, { id: randomUUID(), date: "2026-12-05", amountCents: 100 }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(books.receivePayment(priya, d.id, { id: randomUUID(), date: "2026-12-10", amountCents: 100 }))).toBe("BAD_INPUT");
    expect(await code(books.receivePayment(priya, d.id, { id: randomUUID(), date: "2026-12-01", amountCents: 100 }))).toBe("BAD_INPUT");
    expect(await code(books.receivePayment(priya, d.id, { id: randomUUID(), date: "2026-12-05", amountCents: 127501 }))).toBe("BAD_INPUT");

    const first = { id: randomUUID(), date: "2026-12-05", amountCents: 50000 };
    const p1 = await books.receivePayment(priya, d.id, first);
    expect(p1).toMatchObject({ status: "part_paid", openCents: 77500 });
    // The same request again posts nothing more, even though it now looks like too much of what is left.
    const again = await books.receivePayment(priya, d.id, first);
    expect(again.openCents).toBe(77500);
    expect(again.payments).toEqual([{ date: "2026-12-05", amountCents: 50000 }]);
    const p2 = await books.receivePayment(priya, d.id, { id: randomUUID(), date: "2026-12-08", amountCents: 77500, reference: "ACH 4411" });
    expect(p2).toMatchObject({ status: "paid", openCents: 0, paidOn: "2026-12-08" });
    expect(p2.payments.map((p) => p.amountCents)).toEqual([50000, 77500]);
    const list = await books.listInvoices(val, { status: "paid" });
    expect(list.invoices.map((i) => i.id)).toEqual([d.id]);
    expect(list.avgDaysToPay).toBe(6);
    expect(await code(books.void(priya, d.id, { expectedVersion: 1 }))).toBe("DOCUMENT_STATE");
  });

  it("shows an invoice as late once its due date has passed", async () => {
    clock = new Date("2026-12-20T15:00:00Z");
    const list = await books.listInvoices(val, { status: "owed" });
    const late = list.invoices.find((i) => i.status === "late")!;
    expect(late).toMatchObject({ dueOn: "2026-12-15", daysLate: 5, openCents: 127500 });
    expect(list.lateCents).toBe(127500);
    expect(list.owedCents).toBe(127500);
    clock = new Date("2026-12-09T15:00:00Z");
  });

  it("voids an unpaid invoice with a reversal, and receivables tie to what invoices say is owed", async () => {
    const d = await books.createDraft(sam, draft({ customerId: globex }));
    const c = await books.create(owner, d.id, { expectedVersion: 1 });
    const v = await books.void(priya, d.id, { expectedVersion: c.version });
    expect(v).toMatchObject({ status: "voided", openCents: 0, number: c.number });
    expect(await code(books.receivePayment(priya, d.id, { id: randomUUID(), date: "2026-12-09", amountCents: 100 }))).toBe("DOCUMENT_STATE");

    const settings = await ensureBooks(link(), db.pool, org.orgId);
    const list = await books.listInvoices(val);
    const { rows } = await db.owner.query(
      "select coalesce(sum(functional_debit - functional_credit), 0)::bigint as v from balance_cache where org_id = $1 and entity_id = $2 and account_id = $3",
      [org.orgId, settings.entityId, settings.receivablesAccountId]);
    expect(Number(rows[0]!.v)).toBe(list.owedCents);
    expect(list.owedCents).toBe(127500);
    const reader = await org.store.reader();
    const setup = await org.store.setup();
    expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
  });

  it("keeps the draft-request map to the team and final once it names a draft", async () => {
    const run = (scope: string | null, sql: string) => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return (await c.query(sql)).rows;
    });
    expect(await run(null, "select * from desk_books")).toEqual([]);
    expect(await run(acme, "select * from desk_books_draft")).toEqual([]);
    expect((await run("staff", "select * from desk_books")).length).toBe(1);
    let error = "";
    try { await db.owner.query("delete from desk_books_draft where org_id = $1 and document_id is not null", [org.orgId]); } catch (e) { error = (e as Error).message; }
    expect(error).toMatch(/APPEND_ONLY/);
  });

  it("serves invoices over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { books });
    const h = { host: "x", "content-type": "application/json" };
    const signIn = async (email: string) => {
      const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email, password: PW } });
      return { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    };
    const samH = await signIn("sam@taper.example"), priyaH = await signIn("priya@taper.example"), joH = await signIn("jo@acme.example");
    const made = await api({ method: "POST", path: "/api/invoices", headers: samH, body: draft() });
    expect(made.status).toBe(201);
    const id = (made.body as { invoice: { id: string } }).invoice.id;
    expect((await api({ method: "POST", path: `/api/invoices/${id}/create`, headers: samH, body: { expectedVersion: 1 } })).status).toBe(403);
    const created = await api({ method: "POST", path: `/api/invoices/${id}/create`, headers: priyaH, body: { expectedVersion: 1 } });
    expect(created.status).toBe(200);
    const paid = await api({ method: "POST", path: `/api/invoices/${id}/payment`, headers: priyaH, body: { id: randomUUID(), date: "2026-12-09", amountCents: 127500 } });
    expect((paid.body as { invoice: { status: string } }).invoice.status).toBe("paid");
    expect((await api({ method: "POST", path: `/api/invoices/${id}/void`, headers: priyaH, body: { expectedVersion: 1 } })).status).toBe(409);
    expect((await api({ method: "GET", path: "/api/invoices", headers: joH, body: undefined })).status).toBe(403);
    const list = await api({ method: "GET", path: "/api/invoices", headers: samH, body: undefined, query: { status: "paid" } });
    expect((list.body as { invoices: unknown[] }).invoices.length).toBe(2);
    expect((await api({ method: "GET", path: "/api/books/accounts", headers: samH, body: undefined })).status).toBe(200);
  });
});
