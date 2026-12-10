// Bills: entering, the approval rules, possible duplicates, sending back,
// undoing an approval and paying in a run. Every posting is the ledger's, so
// these tests also read the journals, the payables balance and the invariants.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { checkInvariants, verifyChains } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { BooksCore, DeskAuth, DeskAuthError, DeskBills, DeskBooks, createApi, ensureBooks, ensureDeskApp, possibleDuplicates, type BooksSettings, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("possible duplicate bills", () => {
  const bill = { id: "a", supplierId: "s1", reference: "INV-9", billDate: "2026-12-01", totalCents: 240000 };
  const other = (o: Record<string, unknown>) => ({ id: "b", number: "BILL-000001", supplierId: "s1", supplierName: "Dev 2", reference: "X", billDate: "2026-11-01", totalCents: 100, status: "to_pay" as const, ...o });
  it("flags the three cases and nothing else", () => {
    expect(possibleDuplicates(bill, [other({ reference: " inv-9 " })])[0]!.reason).toMatch(/bill number/);
    expect(possibleDuplicates(bill, [other({ totalCents: 240000, billDate: "2026-10-17" })])[0]!.reason).toMatch(/45 days/);
    expect(possibleDuplicates(bill, [other({ totalCents: 240000, billDate: "2026-10-16" })])).toEqual([]);
    expect(possibleDuplicates(bill, [other({ supplierId: "s2", reference: "INV-9", totalCents: 240000 })])[0]!.reason).toMatch(/another supplier/);
    expect(possibleDuplicates(bill, [other({ supplierId: "s2", reference: "INV-9" })])).toEqual([]);
    expect(possibleDuplicates(bill, [other({ reference: "INV-9", status: "voided" })])).toEqual([]);
    expect(possibleDuplicates({ ...bill, reference: null }, [other({ reference: null })])).toEqual([]);
  });
});

describe("pay run keys", () => {
  it("name the exact set of documents, whatever their order or repeats", () => {
    const run = "6f1c1f3a-0000-4000-8000-000000000001";
    const k = BooksCore.runKey("bill-run", run, ["b", "a"], "s1");
    expect(BooksCore.runKey("bill-run", run, ["a", "b", "a"], "s1")).toBe(k);
    expect(BooksCore.runKey("bill-run", run, ["a"], "s1")).not.toBe(k);
    expect(BooksCore.runKey("bill-run", run, ["a", "b", "c"], "s1")).not.toBe(k);
    expect(BooksCore.runKey("expense-run", run, ["a", "b"], "s1")).not.toBe(k);
    expect(k.startsWith(`desk:bill-run:${run}:`) && k.endsWith(":s1")).toBe(true);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk books: bills", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let bills: DeskBills;
  let settings: BooksSettings;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, ann: DeskUser, val: DeskUser, jo: DeskUser;
  let dev2: string, dev3: string;
  let expense: Record<string, string>;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  let n = 0; // amounts differ from bill to bill, so only the duplicate test makes duplicates
  const bill = (extra: Record<string, unknown> = {}) => ({
    id: randomUUID(), supplierId: dev2, reference: `D2-${randomUUID().slice(0, 6)}`, billDate: "2026-12-01", dueOn: "2026-12-22",
    lines: [{ accountId: expense["Contract developers"], description: "Engineering, Dec 1 to Dec 15", quantity: String(80 + n++), unitPrice: "30.00" }],
    ...extra,
  });
  const small = (extra: Record<string, unknown> = {}) => bill({ supplierId: dev3, lines: [{ accountId: expense["AI usage"], description: "AI usage", quantity: "1", unitPrice: `${200 + n++}.00` }], ...extra });
  const journals = async () => Number((await db.owner.query("select count(*) from journal where org_id = $1", [org.orgId])).rows[0]!.count);

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    settings = await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    bills = new DeskBills(db.pool, org.orgId, link(), () => clock);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    ann = await auth.createUser({ email: "ann@taper.example", name: "Ann", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    const acme = randomUUID();
    const r = await org.commands.execute({ key: "c-acme", principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    expense = Object.fromEntries((await new DeskBooks(db.pool, org.orgId, link()).accounts(val)).expense.map((a) => [a.name, a.id]));
  });
  afterAll(async () => { await db.drop(); });

  it("adds suppliers on accounts payable; partners and owners only; a retry adds nothing", async () => {
    const input = { id: randomUUID(), name: "Developer 2 contracting", termsDays: 7, defaultAccountId: expense["Contract developers"] };
    expect(await code(bills.addSupplier(sam, input))).toBe("ROLE_NOT_ALLOWED");
    const s = await bills.addSupplier(priya, input);
    expect(s).toMatchObject({ name: "Developer 2 contracting", termsDays: 7, defaultAccountName: "Contract developers" });
    expect((await bills.addSupplier(priya, input)).id).toBe(s.id);
    expect(await code(bills.addSupplier(priya, { id: randomUUID(), name: "Bad", defaultAccountId: settings.bankAccountId }))).toBe("BAD_INPUT");
    dev2 = s.id;
    dev3 = (await bills.addSupplier(owner, { id: randomUUID(), name: "Developer 3 contracting" })).id;
    expect((await bills.suppliers(val)).map((x) => x.name)).toEqual(["Developer 2 contracting", "Developer 3 contracting"]);
    const party = (await org.store.setup()).party(dev2)!;
    expect(party.roles[0]).toMatchObject({ role: "supplier", controlAccountId: settings.payablesAccountId });
  });

  it("enters a bill for approval, posting nothing; a retry finds the same bill", async () => {
    const before = await journals();
    const input = bill();
    expect(await code(bills.enter(val, input))).toBe("ROLE_NOT_ALLOWED");
    const b = await bills.enter(sam, input);
    expect(b).toMatchObject({ status: "needs_approval", number: null, enteredByName: "Sam", approvalTier: "partner", supplierName: "Developer 2 contracting" });
    expect((await bills.enter(sam, input)).id).toBe(b.id);
    expect(await journals()).toBe(before);
    expect(await code(bills.enter(sam, bill({ lines: [{ accountId: (await new DeskBooks(db.pool, org.orgId, link()).accounts(val)).revenue[0]!.id, description: "x", quantity: "1", unitPrice: "1" }] })))).toBe("BAD_INPUT");
    expect(await code(bills.enter(sam, bill({ supplierId: randomUUID() })))).toBe("BAD_INPUT");
    expect(await code(bills.list(jo))).toBe("ROLE_NOT_ALLOWED");
  });

  it("never lets the person who entered a bill approve it, and needs a partner over $500", async () => {
    const big = await bills.enter(sam, bill());
    expect(big.cannotApprove).toMatch(/You entered/);
    expect(await code(bills.approve(sam, big.id, { expectedVersion: big.version }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(bills.approve(ann, big.id, { expectedVersion: big.version }))).toBe("ROLE_NOT_ALLOWED");
    expect((await bills.get(ann, big.id)).cannotApprove).toMatch(/over \$500/);
    expect(await code(bills.approve(val, big.id, { expectedVersion: big.version }))).toBe("ROLE_NOT_ALLOWED");
    const a = await bills.approve(priya, big.id, { expectedVersion: big.version });
    expect(a).toMatchObject({ status: "to_pay", approvedByName: "Priya", openCents: big.totalCents });
    expect(a.number).toMatch(/^BILL-\d+$/);
    expect(a.posting).toHaveLength(2);
    expect(a.posting.find((l) => l.accountName === "Accounts payable")).toMatchObject({ creditCents: big.totalCents });
    expect(a.posting.find((l) => l.accountName === "Contract developers")).toMatchObject({ debitCents: big.totalCents });
    // A retry of the same approval gets the same bill, and posts nothing more.
    const n = await journals();
    expect((await bills.approve(priya, big.id, { expectedVersion: big.version })).number).toBe(a.number);
    expect(await journals()).toBe(n);

    const s1 = await bills.enter(sam, small());
    expect(s1.approvalTier).toBe("member");
    expect((await bills.approve(ann, s1.id, { expectedVersion: s1.version })).status).toBe("to_pay");
  });

  it("holds a possible duplicate until the approver approves it on purpose, and records that", async () => {
    const first = await bills.enter(sam, bill({ reference: "D2-DEC-1" }));
    await bills.approve(priya, first.id, { expectedVersion: first.version });
    const again = await bills.enter(sam, { ...bill({ reference: "D2-DEC-1", billDate: "2026-12-02" }) });
    expect(again.duplicates.map((d) => d.number)).toContain((await bills.get(val, first.id)).number);
    expect(await code(bills.approve(priya, again.id, { expectedVersion: again.version }))).toBe("DUPLICATE_SUSPECTED");
    const ok = await bills.approve(owner, again.id, { expectedVersion: again.version, approveDuplicate: true });
    expect(ok.status).toBe("to_pay");
    expect(ok.history.map((h) => h.kind).sort()).toEqual(["approved", "duplicate_approved", "entered"]);
    expect(ok.history.find((h) => h.kind === "duplicate_approved")!.actorName).toBe("Mike");
  });

  it("sends a bill back with a reason; the preparer fixes it and it waits for approval again", async () => {
    const b = await bills.enter(sam, small({ reference: "D3-77" }));
    expect(await code(bills.sendBack(priya, b.id, { expectedVersion: b.version }))).toBe("BAD_INPUT");
    const back = await bills.sendBack(priya, b.id, { expectedVersion: b.version, note: "Wrong month on the line." });
    expect(back).toMatchObject({ status: "sent_back", sentBackNote: "Sent back by Priya: Wrong month on the line." });
    expect(await code(bills.approve(priya, b.id, { expectedVersion: back.version }))).toBe("DOCUMENT_STATE");
    const fixed = await bills.update(sam, b.id, { ...small({ reference: "D3-77", lines: [{ accountId: expense["AI usage"], description: "AI usage, November", quantity: "1", unitPrice: "210.00" }] }), expectedVersion: back.version });
    expect(fixed).toMatchObject({ status: "needs_approval", totalCents: 21000, version: back.version + 1 });
    const back2 = await bills.sendBack(owner, b.id, { expectedVersion: fixed.version, note: "Check again" });
    expect((await bills.resubmit(sam, b.id, { expectedVersion: back2.version })).status).toBe("needs_approval");
  });

  it("refuses a bill dated after today (QA M4)", async () => {
    expect(await code(bills.enter(sam, small({ billDate: "2026-12-10", dueOn: "2026-12-30" })))).toBe("BAD_INPUT");
  });

  it("never lets whoever changed a sent-back bill approve it (QA H1)", async () => {
    const b = await bills.enter(sam, small());
    const back = await bills.sendBack(priya, b.id, { expectedVersion: b.version, note: "Wrong amount" });
    const changed = await bills.update(ann, b.id, { ...small({ lines: [{ accountId: expense["AI usage"], description: "AI usage", quantity: "1", unitPrice: "450.00" }] }), expectedVersion: back.version });
    expect(changed).toMatchObject({ status: "needs_approval", totalCents: 45000 });
    expect((await bills.get(ann, b.id)).cannotApprove).toMatch(/changed this bill/);
    expect(await code(bills.approve(ann, b.id, { expectedVersion: changed.version }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(bills.approve(sam, b.id, { expectedVersion: changed.version }))).toBe("ROLE_NOT_ALLOWED");
    expect((await bills.approve(priya, b.id, { expectedVersion: changed.version, approveDuplicate: true })).status).toBe("to_pay");
  });

  it("undoes an approval with a reversal before payment, never after", async () => {
    const b = await bills.enter(sam, small());
    const a = await bills.approve(priya, b.id, { expectedVersion: b.version });
    const u = await bills.undoApproval(priya, b.id, { expectedVersion: a.version });
    expect(u).toMatchObject({ status: "sent_back", number: a.number });
    expect(u.sentBackNote).toMatch(/Approval undone by Priya/);
    expect(await code(bills.undoApproval(ann, b.id, { expectedVersion: u.version }))).toBe("ROLE_NOT_ALLOWED");
  });

  it("pays bills in a run, one payment per supplier, and a retry pays nothing twice", async () => {
    const list = await bills.list(val, { view: "to_pay" });
    const ids = list.bills.map((b) => b.id);
    expect(ids.length).toBeGreaterThanOrEqual(4);
    const owed = list.toPayCents;
    expect(await code(bills.pay(sam, { id: randomUUID(), date: "2026-12-09", billIds: ids }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(bills.pay(priya, { id: randomUUID(), date: "2026-12-10", billIds: ids }))).toBe("BAD_INPUT");
    const waiting = (await bills.list(val, { view: "inbox" })).bills.find((b) => b.status === "needs_approval")!;
    expect(await code(bills.pay(priya, { id: randomUUID(), date: "2026-12-09", billIds: [waiting.id] }))).toBe("DOCUMENT_STATE");

    const run = { id: randomUUID(), date: "2026-12-09", billIds: ids };
    const before = await journals();
    const r = await bills.pay(priya, run);
    expect(r.paid.every((b) => b.status === "paid" && b.paidOn === "2026-12-09")).toBe(true);
    const suppliers = new Set(r.paid.map((b) => b.supplierId)).size;
    expect(await journals()).toBe(before + suppliers);
    await bills.pay(priya, run);
    expect(await journals()).toBe(before + suppliers);
    const { rows } = await db.owner.query(
      "select coalesce(sum(functional_debit - functional_credit), 0)::bigint as v from balance_cache where org_id = $1 and entity_id = $2 and account_id = $3",
      [org.orgId, settings.entityId, settings.bankAccountId]);
    expect(Number(rows[0]!.v)).toBe(-owed);
    // Payables tie to what bills say is still owed: nothing.
    const ap = await db.owner.query(
      "select coalesce(sum(functional_debit - functional_credit), 0)::bigint as v from balance_cache where org_id = $1 and entity_id = $2 and account_id = $3",
      [org.orgId, settings.entityId, settings.payablesAccountId]);
    expect(Number(ap.rows[0]!.v) + (await bills.list(val)).toPayCents).toBe(0);
    expect(await code(bills.undoApproval(priya, ids[0]!, { expectedVersion: 1 }))).toBe("DOCUMENT_STATE");
    const reader = await org.store.reader();
    const setup = await org.store.setup();
    expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
  });

  it("edits a supplier from its version, and archives it only when it owes nothing", async () => {
    const before = (await bills.suppliers(val)).find((x) => x.id === dev3)!;
    const req = { requestId: randomUUID(), expectedVersion: before.version, name: "Developer 3 LLC", termsDays: 14, defaultAccountId: expense["AI usage"] };
    expect(await code(bills.updateSupplier(sam, dev3, req))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(bills.updateSupplier(priya, dev3, { ...req, defaultAccountId: settings.bankAccountId }))).toBe("BAD_INPUT");
    const after = await bills.updateSupplier(priya, dev3, req);
    expect(after).toMatchObject({ name: "Developer 3 LLC", termsDays: 14, defaultAccountName: "AI usage", version: before.version + 1 });
    expect((await bills.updateSupplier(priya, dev3, req)).version).toBe(after.version); // a retry changes nothing more
    expect(await code(bills.updateSupplier(owner, dev3, { ...req, requestId: randomUUID() }))).toBe("VERSION_STALE");
    const cleared = await bills.updateSupplier(owner, dev3, { requestId: randomUUID(), expectedVersion: after.version, defaultAccountId: null });
    expect(cleared.defaultAccountId).toBeNull();
    // Developer 2 has bills waiting or unpaid: it can't be archived yet.
    const d2 = (await bills.suppliers(val)).find((x) => x.id === dev2)!;
    expect(d2.bills).toBeGreaterThan(0);
    expect(await code(bills.archiveSupplier(priya, dev2, { requestId: randomUUID(), expectedVersion: d2.version }))).toBe("DOCUMENT_STATE");
    const spare = await bills.addSupplier(owner, { id: randomUUID(), name: "Never used" });
    const arch = { requestId: randomUUID(), expectedVersion: spare.version };
    await bills.archiveSupplier(priya, spare.id, arch);
    await bills.archiveSupplier(priya, spare.id, arch); // a retry is fine
    expect((await bills.suppliers(val)).some((x) => x.id === spare.id)).toBe(false);
  });

  it("keeps the approval trail to the team and append-only", async () => {
    const run = (scope: string | null, sql: string) => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return (await c.query(sql)).rows;
    });
    expect((await run("staff", "select * from desk_bill_event")).length).toBeGreaterThan(0);
    expect(await run(null, "select * from desk_bill_event")).toEqual([]);
    let error = "";
    try { await db.owner.query("update desk_bill_event set note = 'x' where org_id = $1", [org.orgId]); } catch (e) { error = (e as Error).message; }
    expect(error).toMatch(/APPEND_ONLY|refuse/i);
  });

  it("serves bills over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { bills });
    const h = { host: "x", "content-type": "application/json" };
    const signIn = async (email: string) => {
      const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email, password: PW } });
      return { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    };
    const samH = await signIn("sam@taper.example"), priyaH = await signIn("priya@taper.example"), joH = await signIn("jo@acme.example");
    const made = await api({ method: "POST", path: "/api/bills", headers: samH, body: bill() });
    expect(made.status).toBe(201);
    const b = (made.body as { bill: { id: string; version: number } }).bill;
    expect((await api({ method: "POST", path: `/api/bills/${b.id}/approve`, headers: samH, body: { expectedVersion: b.version } })).status).toBe(403);
    expect((await api({ method: "POST", path: `/api/bills/${b.id}/approve`, headers: priyaH, body: { expectedVersion: b.version } })).status).toBe(200);
    const paid = await api({ method: "POST", path: "/api/bills/pay", headers: priyaH, body: { id: randomUUID(), date: "2026-12-09", billIds: [b.id] } });
    expect(paid.status).toBe(200);
    expect((await api({ method: "GET", path: "/api/bills", headers: joH, body: undefined })).status).toBe(403);
    expect((await api({ method: "GET", path: "/api/suppliers", headers: samH, body: undefined })).status).toBe(200);
    const inbox = await api({ method: "GET", path: "/api/bills", headers: samH, body: undefined, query: { view: "inbox" } });
    expect((inbox.body as { needsApprovalCount: number }).needsApprovalCount).toBeGreaterThanOrEqual(1);
  });

  // QA round 2, High: a refused run had already paid the suppliers checked
  // before the one that failed, and the same run id then skipped other bills.
  it("pays a run all or nothing, and the same run id for other bills still pays them", async () => {
    // Payments post in supplier order, so the bill that fails goes to the supplier paid second.
    const [first, second] = [dev2, dev3].sort();
    const approved = async (supplierId: string, billDate: string) => {
      const b = await bills.enter(sam, small({ supplierId, billDate, dueOn: "2026-12-30" }));
      return bills.approve(priya, b.id, { expectedVersion: b.version });
    };
    const a = await approved(first!, "2026-12-01"), b = await approved(second!, "2026-12-09"), c = await approved(first!, "2026-12-02");
    const runId = randomUUID();
    const before = await journals();
    expect(await code(bills.pay(priya, { id: runId, date: "2026-12-05", billIds: [a.id, b.id] }))).toBe("BAD_INPUT");
    expect(await journals()).toBe(before);
    expect((await bills.get(val, a.id)).status).toBe("to_pay");

    // The screen's next try, with the same run id and a different bill, pays that bill.
    const r = await bills.pay(priya, { id: runId, date: "2026-12-05", billIds: [c.id] });
    expect(r.paid.map((x) => [x.id, x.status])).toEqual([[c.id, "paid"]]);
    expect(await journals()).toBe(before + 1);
    await bills.pay(priya, { id: runId, date: "2026-12-05", billIds: [c.id] });
    expect(await journals()).toBe(before + 1);

    const both = await bills.pay(priya, { id: randomUUID(), date: "2026-12-09", billIds: [a.id, b.id] });
    expect(both.paid.every((x) => x.status === "paid")).toBe(true);
    expect(await journals()).toBe(before + 3);
    const reader = await org.store.reader();
    expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
  });
});
