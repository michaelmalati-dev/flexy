// Collections: aging from the ledger, tying to receivables, the reminder
// schedule's next step, logging steps once, and holds.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBooks, DeskCollections, DeskCustomers, DeskTickets, bucketOf, createApi, ensureBooks, ensureDeskApp, nextStep, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("the reminder schedule and aging", () => {
  const due = "2026-12-01";
  it("works out the next step from what was done", () => {
    expect(nextStep(due, "2026-11-20", new Set(), false)).toMatchObject({ kind: "upcoming", step: "before_due", on: "2026-11-28" });
    expect(nextStep(due, "2026-11-28", new Set(), false)).toMatchObject({ kind: "due", step: "before_due" });
    expect(nextStep(due, "2026-11-29", new Set(["before_due"]), false)).toMatchObject({ kind: "upcoming", step: "day_1", on: "2026-12-02" });
    // Only the latest step reached is due; one skipped earlier has had its moment.
    expect(nextStep(due, "2026-12-20", new Set(), false)).toMatchObject({ kind: "due", step: "day_14" });
    expect(nextStep(due, "2026-12-31", new Set(["day_30"]), false)).toMatchObject({ kind: "upcoming", step: "day_60", on: "2027-01-30" });
    expect(nextStep(due, "2027-03-01", new Set(["day_60"]), false)).toMatchObject({ kind: "done" });
    expect(nextStep(due, "2026-12-20", new Set(), true)).toMatchObject({ kind: "on_hold" });
  });
  it("puts days late in buckets", () => {
    expect([-5, 0, 1, 30, 31, 60, 61, 90, 91].map(bucketOf)).toEqual(["current", "current", "1_30", "1_30", "31_60", "31_60", "61_90", "61_90", "over_90"]);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk books: collections", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let books: DeskBooks;
  let collections: DeskCollections;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let acme: string, globex: string;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });
  const invoices: Record<string, string> = {};

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    collections = new DeskCollections(db.pool, org.orgId, link(), () => clock);
    const party = async (name: string) => {
      const id = randomUUID();
      const r = await org.commands.execute({ key: `p-${id}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
      return id;
    };
    acme = await party("Acme Supply");
    globex = await party("Globex");
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    const revenue = (await books.accounts(val)).revenue[0]!.id;
    const make = async (name: string, customerId: string, issuedOn: string, dueOn: string, price: string) => {
      const d = await books.createDraft(sam, { id: randomUUID(), customerId, issuedOn, dueOn, lines: [{ accountId: revenue, description: name, quantity: "1", unitPrice: price }] });
      await books.create(priya, d.id, { expectedVersion: 1 });
      invoices[name] = d.id;
    };
    await make("current", acme, "2026-12-01", "2026-12-15", "1000.00");
    await make("late8", globex, "2026-11-17", "2026-12-01", "500.00");
    await make("late45", globex, "2026-10-11", "2026-10-25", "3900.00");
    await make("late68", acme, "2026-10-01", "2026-10-02", "1500.00");
    // A draft and a paid invoice owe nothing and stay out.
    await books.createDraft(sam, { id: randomUUID(), customerId: acme, issuedOn: "2026-12-01", lines: [{ accountId: revenue, description: "draft", quantity: "1", unitPrice: "1.00" }] });
    await make("paid", acme, "2026-12-01", "2026-12-15", "200.00");
    await books.receivePayment(priya, invoices.paid!, { id: randomUUID(), date: "2026-12-05", amountCents: 20000 });
  });
  afterAll(async () => { await db.drop(); });

  it("ages what is owed from the ledger and ties to receivables", async () => {
    expect(await code(collections.get(jo))).toBe("ROLE_NOT_ALLOWED");
    const c = await collections.get(val);
    expect(c.rows.map((r) => [r.number !== null, r.daysLate, r.owedCents])).toEqual([[true, 68], [true, 45], [true, 8], [true, -6]].map(([a, d], i) => [a, d, [150000, 390000, 50000, 100000][i]]));
    expect(Object.fromEntries(c.buckets.map((b) => [b.id, b.cents]))).toEqual({ current: 100000, "1_30": 50000, "31_60": 390000, "61_90": 150000, over_90: 0 });
    expect(c).toMatchObject({ totalCents: 690000, lateCents: 590000, receivablesCents: 690000, matchesBooks: true, dueNow: 3 });
    expect(c.rows.find((r) => r.invoiceId === invoices.late45)!.next).toMatchObject({ kind: "due", step: "day_30" });
    expect(c.rows.find((r) => r.invoiceId === invoices.current)!.next).toMatchObject({ kind: "upcoming", step: "before_due", on: "2026-12-12" });
  });

  it("logs a step once, by whoever took it; a retry adds nothing", async () => {
    expect(await code(collections.logStep(val, invoices.late8!, { id: randomUUID(), step: "day_1" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(collections.logStep(sam, invoices.late8!, { id: randomUUID(), step: "day_2" }))).toBe("BAD_INPUT");
    const req = { id: randomUUID(), step: "day_1", note: "Emailed Bob" };
    const c = await collections.logStep(sam, invoices.late8!, req);
    const row = c.rows.find((r) => r.invoiceId === invoices.late8)!;
    expect(row.stepsDone).toEqual([{ step: "day_1", on: "2026-12-09", byName: "Sam", note: "Emailed Bob" }]);
    expect(row.next).toMatchObject({ kind: "upcoming", step: "day_14", on: "2026-12-15" });
    await collections.logStep(sam, invoices.late8!, req);
    await collections.logStep(priya, invoices.late8!, { id: randomUUID(), step: "day_1" });
    expect((await collections.get(val)).rows.find((r) => r.invoiceId === invoices.late8)!.stepsDone).toHaveLength(1);
    expect(await code(collections.logStep(sam, invoices.paid!, { id: randomUUID(), step: "day_1" }))).toBe("NOT_FOUND");
  });

  it("keeps notes on an invoice; a retried note adds nothing", async () => {
    expect(await code(collections.note(sam, invoices.late45!, { id: randomUUID(), note: "  " }))).toBe("BAD_INPUT");
    const req = { id: randomUUID(), note: "Promised to pay Friday" };
    await collections.note(sam, invoices.late45!, req);
    const c = await collections.note(sam, invoices.late45!, req);
    expect(c.rows.find((r) => r.invoiceId === invoices.late45)!.notes).toEqual([{ on: "2026-12-09", byName: "Sam", text: "Promised to pay Friday" }]);
    expect(await code(collections.note(priya, invoices.late45!, req))).toBe("ID_TAKEN");
  });

  it("holds an invoice with a reason and the client's ticket, and releases it", async () => {
    const tickets = new DeskTickets(db.pool, org.orgId);
    const t = await tickets.create(jo, { id: randomUUID(), subject: "Invoice PDFs are blank", priority: "high", body: "Please fix." });
    const other = await tickets.create(owner, { id: randomUUID(), partyId: globex, subject: "Globex question", priority: "low", body: "Hi" });
    expect(await code(collections.hold(sam, invoices.late68!, { id: randomUUID(), reason: "Waiting on a fix", ticketNumber: other.number }))).toBe("BAD_INPUT");
    const hold = { id: randomUUID(), reason: "On hold while the blank PDF ticket is open", ticketNumber: t.number };
    const c = await collections.hold(sam, invoices.late68!, hold);
    const row = c.rows.find((r) => r.invoiceId === invoices.late68)!;
    expect(row.hold).toMatchObject({ reason: hold.reason, ticketNumber: t.number, byName: "Sam" });
    expect(row.next.kind).toBe("on_hold");
    expect(c.onHoldCents).toBe(150000);
    expect((await collections.hold(sam, invoices.late68!, hold)).rows.find((r) => r.invoiceId === invoices.late68)!.hold).not.toBeNull();
    expect(await code(collections.hold(priya, invoices.late68!, { id: randomUUID(), reason: "again" }))).toBe("DOCUMENT_STATE");
    const r = await collections.release(priya, invoices.late68!, { id: randomUUID() });
    expect(r.rows.find((x) => x.invoiceId === invoices.late68)!.next.kind).toBe("due");
    let error = "";
    try { await db.owner.query("delete from desk_collection_event where org_id = $1", [org.orgId]); } catch (e) { error = (e as Error).message; }
    expect(error).toMatch(/APPEND_ONLY|refuse/i);
  });

  it("serves collections over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { collections });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "sam@taper.example", password: PW } });
    const samH = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    expect((await api({ method: "GET", path: "/api/collections", headers: samH, body: undefined })).status).toBe(200);
    const r = await api({ method: "POST", path: `/api/collections/${invoices.late45}/note`, headers: samH, body: { id: randomUUID(), note: "Promised Friday" } });
    expect(r.status).toBe(200);
  });
  it("emails a reminder to the billing contact when asked, once", async () => {
    const outbox = async () => (await db.owner.query("select kind, to_email, subject, body from desk_outbox where org_id = $1 and kind = 'collection_reminder'", [org.orgId])).rows;
    // Acme has no email yet: Desk says so, and logs nothing.
    expect(await code(collections.logStep(sam, invoices.late68!, { id: randomUUID(), step: "day_60", send: true }))).toBe("BAD_INPUT");
    expect(await code(collections.logStep(sam, invoices.late68!, { id: randomUUID(), step: "day_60", send: "yes" }))).toBe("BAD_INPUT");
    expect(await outbox()).toEqual([]);
    await db.owner.query("update party set email = 'ap@acme.example' where id = $1", [acme]);
    await db.owner.query("insert into party_contact (party_id, id, org_id, position, name, email, roles) values ($1, $2, $3, 0, 'Sales Sue', 'sue@acme.example', '{sales}'), ($1, $4, $3, 1, 'Bill Payer', 'bills@acme.example', '{billing}')",
      [acme, randomUUID(), org.orgId, randomUUID()]);
    const req = { id: randomUUID(), step: "day_60", send: true };
    const c = await collections.logStep(sam, invoices.late68!, req);
    await collections.logStep(sam, invoices.late68!, req);
    expect(c.rows.find((r) => r.invoiceId === invoices.late68)!.stepsDone).toEqual([{ step: "day_60", on: "2026-12-09", byName: "Sam", note: "Emailed bills@acme.example" }]);
    const m = await outbox();
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ to_email: "bills@acme.example" });
    expect(m[0]!.subject).toMatch(/is past due$/);
    expect(m[0]!.body).toContain("$1,500.00 was due on 2026-10-02");
    expect(m[0]!.body).toContain("final notice");
  });
  it("emails a reminder once even for two clicks at the same moment, never early and never on hold (QA M3, M6)", async () => {
    await db.owner.query("update party set email = 'ap@globex.example' where id = $1", [globex]);
    const mails = async () => Number((await db.owner.query("select count(*) from desk_outbox where org_id = $1 and kind = 'collection_reminder' and ref_id = $2", [org.orgId, invoices.late45])).rows[0]!.count);
    // Two clicks, two request ids, at the same moment: one step, one email.
    await Promise.all([
      collections.logStep(sam, invoices.late45!, { id: randomUUID(), step: "day_14", send: true }),
      collections.logStep(priya, invoices.late45!, { id: randomUUID(), step: "day_14", send: true }),
    ]);
    expect(await mails()).toBe(1);
    // 45 days late: the 60-day final notice isn't due yet.
    expect(await code(collections.logStep(sam, invoices.late45!, { id: randomUUID(), step: "day_60", send: true }))).toBe("DOCUMENT_STATE");
    expect(await code(collections.logStep(sam, invoices.late45!, { id: randomUUID(), step: "day_60" }))).toBe("DOCUMENT_STATE"); // nor logged by hand early
    expect(await code(collections.logStep(sam, invoices.current!, { id: randomUUID(), step: "day_1" }))).toBe("DOCUMENT_STATE");
    expect(await mails()).toBe(1);
    // On hold: no reminder step at all.
    await collections.hold(sam, invoices.late8!, { id: randomUUID(), reason: "Disputed line" });
    expect(await code(collections.logStep(sam, invoices.late8!, { id: randomUUID(), step: "day_14", send: true }))).toBe("DOCUMENT_STATE");
  });
  it("won't archive a customer that owes money, and won't create a draft's invoice once it is archived (QA M7)", async () => {
    const customers = new DeskCustomers(db.pool, org.orgId, link());
    const g = await customers.get(globex, priya);
    expect(await code(customers.archive(priya, globex, { requestId: randomUUID(), expectedVersion: g.version }))).toBe("BAD_INPUT");
    // A customer that paid everything it was invoiced owes nothing and can be archived (QA retest: the bank line names it too).
    const paidCo = randomUUID();
    const pc = await org.commands.execute({ key: `p-${paidCo}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: paidCo, name: "Paid Co", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (pc.status !== "done") throw new Error(JSON.stringify(pc));
    const rev = (await books.accounts(val)).revenue[0]!.id;
    const pd = await books.createDraft(sam, { id: randomUUID(), customerId: paidCo, issuedOn: "2026-12-01", lines: [{ accountId: rev, description: "x", quantity: "1", unitPrice: "100.00" }] });
    await books.create(priya, pd.id, { expectedVersion: pd.version });
    await books.receivePayment(priya, pd.id, { id: randomUUID(), date: "2026-12-05", amountCents: 10000 });
    await customers.archive(priya, paidCo, { requestId: randomUUID(), expectedVersion: (await customers.get(paidCo, priya)).version });
    const initech = randomUUID();
    const r = await org.commands.execute({ key: `p-${initech}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: initech, name: "Initech", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    const revenue = (await books.accounts(val)).revenue[0]!.id;
    const d = await books.createDraft(sam, { id: randomUUID(), customerId: initech, issuedOn: "2026-12-01", lines: [{ accountId: revenue, description: "x", quantity: "1", unitPrice: "5.00" }] });
    const i = await customers.get(initech, priya);
    expect(await code(customers.archive(priya, initech, { requestId: randomUUID(), expectedVersion: i.version }))).toBe("BAD_INPUT"); // a draft waits
    await org.commands.execute({ key: `a-${initech}`, principalId: org.ids.michael!, command: { type: "party.update", partyId: initech, expectedVersion: i.version, changes: { archived: true } } });
    expect(await code(books.create(priya, d.id, { expectedVersion: d.version }))).toBe("DOCUMENT_STATE");
  });
});
