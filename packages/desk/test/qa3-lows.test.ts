// QA round 3, Lows on the server:
//   L-2  archiving a customer racing a login switched back on never leaves an archived company with an active login;
//   L-3  names carrying web addresses or hidden formatting are refused;
//   L-5  a burst of fresh email to a dead mailbox doesn't hold up newer mail;
//   L-6  the ledger's own accounts are never a supplier's usual account, nor offered;
//   L-7  losers of concurrent pay runs hear "someone else", never a ledger message;
//   L-8  amount refusals say what is wrong, and no document comes to more than one payment can be.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskCustomers, DeskOutbox, SendError, ensureBooks, ensureDeskApp, queueMail, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}
async function said(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return (e as Error).message; }
}

describe.skipIf(!DATABASE_URL)("Taper Desk: QA round 3 Lows (server)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let books: DeskBooks, bills: DeskBills, customers: DeskCustomers;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser;
  let expense: Record<string, string>, revenue: Record<string, string>;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId, () => clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    bills = new DeskBills(db.pool, org.orgId, link(), () => clock);
    customers = new DeskCustomers(db.pool, org.orgId, link());
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    const accts = await books.accounts(sam);
    expense = Object.fromEntries(accts.expense.map((a) => [a.name, a.id]));
    revenue = Object.fromEntries(accts.revenue.map((a) => [a.name, a.id]));
  });
  afterAll(async () => { await db.drop(); });

  it("L-2: archiving a customer and switching its login back on at once never leaves an active login on an archived company", { timeout: 60_000 }, async () => {
    let bothWent = 0;
    for (let trial = 0; trial < 8; trial++) {
      const c = await customers.create(owner, { id: randomUUID(), name: `qa_test_ archive race ${trial}` });
      const login = await auth.createUser({ email: `race${trial}@race${trial}.example`, name: `Race ${trial}`, role: "client_user", partyId: c.id, password: PW }, owner);
      await auth.setStatus(login.id, "disabled", owner, owner.id);
      const version = (await customers.get(c.id, owner)).version;
      const [archived, enabled] = await Promise.all([
        code(customers.archive(owner, c.id, { requestId: randomUUID(), expectedVersion: version })),
        code(new Promise((r) => setTimeout(r, trial % 3)).then(() => auth.setStatus(login.id, "active", owner, owner.id))),
      ]);
      const party = (await db.owner.query("select archived from party where id = $1", [c.id])).rows[0]!.archived as boolean;
      const status = (await db.owner.query("select status from desk_user where id = $1", [login.id])).rows[0]!.status as string;
      expect(party && status === "active", `trial ${trial}: archived with an active login (${archived}, ${enabled})`).toBe(false);
      if (archived === "resolved" && enabled === "resolved") bothWent++;
    }
    expect(bothWent).toBe(0);
  });

  it("L-3: refuses names with web addresses or hidden formatting, and keeps ordinary names", async () => {
    const make = (name: string) => code(auth.createUser({ email: `${randomUUID().slice(0, 8)}@taper.example`, name, role: "viewer", password: PW }, owner));
    for (const name of ["QA Test pay at evil.shop now", "QA Test evil-pay.store", "QA Test 203.0.113.9/pay", "evil。com", "QA Test evil．shop", "QA ‮Test", "QA​Test"]) {
      expect(await make(name), name).toBe("BAD_INPUT");
    }
    for (const name of ["St.John Smith", "J.R. Smith", "Mary-Jane O'Neil", "Ana María", "Dr. Who"]) expect(await make(name), name).toBe("resolved");
  });

  it("L-5: a burst of fresh email to a dead mailbox doesn't hold up newer mail to someone else", async () => {
    await db.owner.query("delete from desk_outbox where org_id = $1", [org.orgId]);
    const rows = Array.from({ length: 89 }, (_, i) => ({ kind: "ticket_new" as const, to: { email: "dead@nowhere.example" }, subject: `qa_test_ ${i}`, body: "x", refId: randomUUID() }));
    await db.owner.query("begin");
    await queueMail({ query: (sql: string, args: unknown[]) => db.owner.query(sql, args) } as never, org.orgId, rows);
    await db.owner.query("commit");
    await new Promise((r) => setTimeout(r, 5));
    await queueMail({ query: (sql: string, args: unknown[]) => db.owner.query(sql, args) } as never, org.orgId, [{ kind: "ticket_new", to: { email: "good@taper.example" }, subject: "qa_test_ good", body: "x", refId: randomUUID() }]);
    const outbox = new DeskOutbox(db.pool, org.orgId, { sender: async (m) => { if (m.to === "dead@nowhere.example") throw new SendError("503 mailbox unavailable", true); return "ok"; }, from: "desk@taper.example" }, () => clock);
    const first = await outbox.send();
    expect(first.sent).toBe(1);
    expect((await db.owner.query("select status from desk_outbox where to_email = 'good@taper.example'")).rows[0]!.status).toBe("sent");
  });

  it("L-6: the ledger's own accounts are never a supplier's usual account, and never offered", async () => {
    const setup = await org.store.setup();
    const rounding = setup.allAccounts().find((a) => a.code === "7990")!.id;
    // Give the books an FX account, as QA did.
    const fx = randomUUID();
    const add = await org.commands.execute({ key: `fx-${fx}`, principalId: org.ids.michael!, command: { type: "account.create", account: { id: fx, code: "7991", name: "qa_test FX realized", type: "expense", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } } });
    expect(add.status).toBe("done");
    const entityId = (await db.owner.query("select entity_id from desk_books where org_id = $1", [org.orgId])).rows[0]!.entity_id as string;
    const set = await org.commands.execute({ key: `fx-e-${fx}`, principalId: org.ids.michael!, command: { type: "entity.update", entityId, changes: { realizedFxAccountId: fx } } });
    expect(set.status, JSON.stringify(set)).toBe("done");
    const supplier = await bills.addSupplier(owner, { id: randomUUID(), name: "qa_test_ Usual Co" });
    for (const accountId of [rounding, fx]) {
      expect(await code(bills.addSupplier(owner, { id: randomUUID(), name: `qa_test_ Usual ${accountId.slice(0, 4)}`, defaultAccountId: accountId }))).toBe("BAD_INPUT");
      expect(await code(bills.updateSupplier(owner, supplier.id, { requestId: randomUUID(), expectedVersion: supplier.version, defaultAccountId: accountId }))).toBe("BAD_INPUT");
    }
    const offered = (await books.accounts(sam)).expense.map((a) => a.id);
    expect(offered).not.toContain(rounding);
    expect(offered).not.toContain(fx);
  });

  it("L-7: every loser of concurrent pay runs on one bill hears someone else got there first", { timeout: 30_000 }, async () => {
    const s1 = (await bills.addSupplier(owner, { id: randomUUID(), name: "qa_test_ Race Supplies" })).id;
    for (let trial = 0; trial < 3; trial++) {
      const b = await bills.enter(sam, { id: randomUUID(), supplierId: s1, reference: `L7-${trial}`, billDate: "2026-12-03", dueOn: "2026-12-30",
        lines: [{ accountId: expense["AI usage"], description: "qa_test_ bill", quantity: "1", unitPrice: `${70 + trial}.07` }] });
      await bills.approve(priya, b.id, { expectedVersion: b.version });
      const results = await Promise.all(Array.from({ length: 8 }, () => code(bills.pay(owner, { id: randomUUID(), date: "2026-12-05", billIds: [b.id] }))));
      expect(results.filter((r) => r === "resolved"), `trial ${trial}`).toHaveLength(1);
      for (const r of results.filter((x) => x !== "resolved")) expect(["VERSION_STALE", "DOCUMENT_STATE"], `trial ${trial}`).toContain(r);
    }
  });

  it("L-8: says what is wrong with an amount, and refuses a document above the payment cap", async () => {
    const customer = (await customers.create(owner, { id: randomUUID(), name: "qa_test_ Amounts Co" })).id;
    const on = (quantity: string, unitPrice: string) => said(books.createDraft(sam, { id: randomUUID(), customerId: customer, issuedOn: "2026-12-01", dueOn: "2026-12-31",
      lines: [{ accountId: revenue.Subscriptions, description: "qa_test_ line", quantity, unitPrice }] }));
    expect(await on("1", "0.0000001")).toMatch(/at most 6 decimal places/);
    expect(await on("1", "1,000")).toMatch(/without commas/);
    expect(await on("1e2", "5")).toMatch(/written out in full/);
    expect(await on("-1", "5")).toMatch(/above zero/);
    expect(await on("1", "abc")).toMatch(/must be a number/);
    // $100,000,000.01 can't be paid in one payment, so it can't be invoiced either.
    expect(await on("1", "100000000.01")).toMatch(/most one payment can be/);
    expect(await on("1", "100000000.00")).toBe("resolved");
  });
});
