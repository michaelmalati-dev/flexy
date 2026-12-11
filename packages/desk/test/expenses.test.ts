// Expenses: own money (a ledger expense claim, paid back) and the company card
// (a purchase invoice owed on the card account, never paid back to a person).
// Nobody approves their own expense or one they entered; over $500 needs a
// partner or owner. The ledger holds the same rule for claims.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkInvariants, verifyChains } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskExpenses, DeskSettings, createApi, ensureBooks, ensureDeskApp, type BooksSettings, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk books: expenses", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let expenses: DeskExpenses;
  let settings: BooksSettings;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, ann: DeskUser, val: DeskUser;
  let acct: Record<string, string>;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });
  const exp = (extra: Record<string, unknown> = {}) => ({ id: randomUUID(), date: "2026-12-04", accountId: acct["Travel and meals"], description: "Lunch with Acme", amountCents: 6200, paidWith: "card", ...extra });
  const balance = async (account: string) => Number((await db.owner.query(
    "select coalesce(sum(functional_debit - functional_credit), 0)::bigint as v from balance_cache where org_id = $1 and entity_id = $2 and account_id = $3",
    [org.orgId, settings.entityId, account])).rows[0]!.v);

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    settings = await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    expenses = new DeskExpenses(db.pool, org.orgId, link(), () => clock);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    ann = await auth.createUser({ email: "ann@taper.example", name: "Ann", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    acct = Object.fromEntries((await new DeskBooks(db.pool, org.orgId, link()).accounts(val)).expense.map((a) => [a.name, a.id]));
  });
  afterAll(async () => { await db.drop(); });

  it("adds a card charge and an own-money expense for approval, posting nothing; a retry adds nothing", async () => {
    const before = Number((await db.owner.query("select count(*) from journal where org_id = $1", [org.orgId])).rows[0]!.count);
    expect(await code(expenses.add(val, exp()))).toBe("ROLE_NOT_ALLOWED");
    const input = exp();
    const card = await expenses.add(sam, input);
    expect(card).toMatchObject({ status: "needs_approval", paidWith: "card", spenderName: "Sam", amountCents: 6200, receipt: null, accountName: "Travel and meals" });
    expect((await expenses.add(sam, input)).id).toBe(card.id);
    const own = await expenses.add(sam, exp({ paidWith: "own", description: "Software license, one year", accountId: acct["Software and other"], amountCents: 8900, receipt: "license-receipt.pdf" }));
    expect(own).toMatchObject({ status: "needs_approval", paidWith: "own", receipt: "license-receipt.pdf" });
    expect(Number((await db.owner.query("select count(*) from journal where org_id = $1", [org.orgId])).rows[0]!.count)).toBe(before);
    const list = await expenses.list(val);
    expect(list).toMatchObject({ waitingCount: 2, waitingCents: 15100, cardWithoutReceiptCount: 1, cardWithoutReceiptCents: 6200 });
    // Card charges aren't bills.
    const bills = new DeskBills(db.pool, org.orgId, link(), () => clock);
    expect((await bills.list(val)).bills.map((b) => b.id)).not.toContain(card.id);
    expect(await code(bills.get(val, card.id))).toBe("NOT_FOUND");
  });

  it("checks the input", async () => {
    for (const bad of [{ amountCents: -100 }, { amountCents: 0 }, { amountCents: 1.5 }, { paidWith: "cash" }, { date: "2026-12-10" }, { accountId: settings.bankAccountId }, { description: "" }]) {
      expect(await code(expenses.add(sam, exp(bad)))).toBe("BAD_INPUT");
    }
    expect(await code(expenses.add(sam, exp({ spenderId: ann.id })))).toBe("ROLE_NOT_ALLOWED");
    expect((await expenses.add(priya, exp({ spenderId: ann.id, amountCents: 4100 }))).spenderName).toBe("Ann");
  });

  it("never lets anyone approve their own expense or one they entered, and needs a partner over $500", async () => {
    const mine = await expenses.add(sam, exp({ amountCents: 4200 }));
    expect(mine.cannotApprove).toMatch(/your own/);
    expect(await code(expenses.approve(sam, mine.id, { expectedVersion: mine.version }))).toBe("ROLE_NOT_ALLOWED");
    const entered = await expenses.add(priya, exp({ spenderId: ann.id, amountCents: 3000 }));
    expect(await code(expenses.approve(priya, entered.id, { expectedVersion: entered.version }))).toBe("ROLE_NOT_ALLOWED");
    expect((await expenses.approve(sam, entered.id, { expectedVersion: entered.version })).status).toBe("on_card");
    const hotel = await expenses.add(sam, exp({ description: "Hotel, Acme site visit", amountCents: 41200, receipt: "hotel.pdf" }));
    expect((await expenses.approve(ann, hotel.id, { expectedVersion: hotel.version })).status).toBe("on_card");
    const big = await expenses.add(sam, exp({ description: "Conference ticket", amountCents: 60000 }));
    expect(await code(expenses.approve(ann, big.id, { expectedVersion: big.version }))).toBe("ROLE_NOT_ALLOWED");
    const approved = await expenses.approve(priya, big.id, { expectedVersion: big.version });
    expect(approved).toMatchObject({ status: "on_card", approvedByName: "Priya", owedCents: 60000 }); // owed to the card, not to a person
  });

  it("puts card charges on the card account and own money on what is owed to people", async () => {
    const own = (await expenses.list(val)).expenses.find((e) => e.paidWith === "own" && e.status === "needs_approval")!;
    const a = await expenses.approve(priya, own.id, { expectedVersion: own.version });
    expect(a).toMatchObject({ status: "to_pay_back", owedCents: 8900 });
    const list = await expenses.list(val);
    const onCard = list.expenses.filter((e) => e.status === "on_card").reduce((t, e) => t + e.amountCents, 0);
    expect(await balance(settings.cardAccountId)).toBe(-onCard);
    expect(await balance(settings.claimsAccountId)).toBe(-8900);
    expect(list).toMatchObject({ toPayBackCents: 8900, toPayBackPeople: 1 });
  });

  it("sends an expense back with a reason, and the spender fixes and resends it", async () => {
    const e = await expenses.add(ann, exp({ paidWith: "own", description: "Mileage", amountCents: 4480 }));
    expect(await code(expenses.sendBack(sam, e.id, { expectedVersion: e.version }))).toBe("BAD_INPUT");
    const back = await expenses.sendBack(sam, e.id, { expectedVersion: e.version, note: "Add the trip date" });
    expect(back).toMatchObject({ status: "sent_back", sentBackNote: "Sent back by Sam: Add the trip date" });
    expect(await code(expenses.update(sam, e.id, { ...exp({ paidWith: "own", amountCents: 4480 }), expectedVersion: back.version }))).toBe("ROLE_NOT_ALLOWED");
    const fixed = await expenses.update(ann, e.id, { ...exp({ description: "Mileage, Dec 3 trip to Acme", amountCents: 4480, receipt: "map.png" }), expectedVersion: back.version });
    expect(fixed).toMatchObject({ status: "needs_approval", description: "Mileage, Dec 3 trip to Acme", receipt: "map.png", paidWith: "own" });
  });

  it("never lets a partner who changed someone's expense approve it (QA H1)", async () => {
    const e = await expenses.add(sam, exp({ paidWith: "own", description: "Taxi", amountCents: 1000 }));
    const back = await expenses.sendBack(owner, e.id, { expectedVersion: e.version, note: "Check the amount" });
    const changed = await expenses.update(owner, e.id, { ...exp({ paidWith: "own", description: "Taxi", amountCents: 45000 }), expectedVersion: back.version });
    // The owner's fix stays with Sam to send again (QA round 4, M-2).
    expect(changed.status).toBe("sent_back");
    const resent = await expenses.resubmit(sam, e.id, { expectedVersion: changed.version });
    expect(await code(expenses.approve(owner, e.id, { expectedVersion: resent.version }))).toBe("ROLE_NOT_ALLOWED");
    expect((await expenses.approve(priya, e.id, { expectedVersion: resent.version })).status).toBe("to_pay_back");
  });

  it("adds a receipt later: the spender or a partner", async () => {
    const card = (await expenses.list(val)).expenses.find((e) => e.paidWith === "card" && !e.receipt)!;
    expect(await code(expenses.setReceipt(ann, card.id, { receipt: "lunch.jpg" }))).toBe(card.spenderId === ann.id ? "resolved" : "ROLE_NOT_ALLOWED");
    expect((await expenses.setReceipt(priya, card.id, { receipt: "lunch.jpg" })).receipt).toBe("lunch.jpg");
  });

  it("pays own-money expenses back once, never card charges, never yourself", async () => {
    const list = await expenses.list(val);
    const owed = list.expenses.filter((e) => e.status === "to_pay_back");
    const cardOne = list.expenses.find((e) => e.status === "on_card")!;
    expect(await code(expenses.payBack(sam, { id: randomUUID(), date: "2026-12-09", expenseIds: owed.map((e) => e.id) }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(expenses.payBack(priya, { id: randomUUID(), date: "2026-12-09", expenseIds: [cardOne.id] }))).toBe("BAD_INPUT");
    const run = { id: randomUUID(), date: "2026-12-09", expenseIds: owed.map((e) => e.id) };
    const r = await expenses.payBack(priya, run);
    expect(r.paid.every((e) => e.status === "paid_back" && e.owedCents === 0)).toBe(true);
    const n = Number((await db.owner.query("select count(*) from journal where org_id = $1", [org.orgId])).rows[0]!.count);
    await expenses.payBack(priya, run);
    expect(Number((await db.owner.query("select count(*) from journal where org_id = $1", [org.orgId])).rows[0]!.count)).toBe(n);
    expect(await balance(settings.claimsAccountId)).toBe(0);

    // Priya's own expense: someone else approves it and someone else pays it back.
    const hers = await expenses.add(priya, exp({ paidWith: "own", amountCents: 2500 }));
    await expenses.approve(owner, hers.id, { expectedVersion: hers.version });
    expect(await code(expenses.payBack(priya, { id: randomUUID(), date: "2026-12-09", expenseIds: [hers.id] }))).toBe("ROLE_NOT_ALLOWED");
    expect((await expenses.payBack(owner, { id: randomUUID(), date: "2026-12-09", expenseIds: [hers.id] })).paid[0]!.status).toBe("paid_back");
    const reader = await org.store.reader();
    const setup = await org.store.setup();
    expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
  });

  it("pays the company card: all approved charges up to the date, once; the card account goes to what's left", async () => {
    const before = await expenses.list(val);
    const onCard = before.expenses.filter((e) => e.status === "on_card");
    expect(onCard.length).toBeGreaterThan(0);
    expect(before.cardOwedCents).toBe(onCard.reduce((t, e) => t + e.amountCents, 0));
    expect(-(await balance(settings.cardAccountId))).toBe(before.cardOwedCents);
    // A later charge, approved, dated after the pay date: left on the card.
    const later = await expenses.add(sam, exp({ date: "2026-12-09", amountCents: 1500 }));
    await expenses.approve(priya, later.id, { expectedVersion: later.version });

    expect(await code(expenses.payCard(sam, { id: randomUUID(), date: "2026-12-08" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(expenses.payCard(priya, { id: randomUUID(), date: "2026-12-10" }))).toBe("BAD_INPUT"); // the future
    const own = (await expenses.list(val)).expenses.find((e) => e.paidWith === "own")!;
    expect(await code(expenses.payCard(priya, { id: randomUUID(), date: "2026-12-09", expenseIds: [own.id] }))).toBe("BAD_INPUT");

    const pay = { id: randomUUID(), date: "2026-12-08" };
    const r = await expenses.payCard(priya, pay);
    expect(r.paid.map((e) => e.id).sort()).toEqual(onCard.filter((e) => e.date <= "2026-12-08").map((e) => e.id).sort());
    expect(r.paid.every((e) => e.status === "card_paid" && e.owedCents === 0)).toBe(true);
    const n = Number((await db.owner.query("select count(*) from journal where org_id = $1", [org.orgId])).rows[0]!.count);
    expect((await expenses.payCard(priya, pay)).paid).toHaveLength(r.paid.length); // a retry pays nothing more
    expect(Number((await db.owner.query("select count(*) from journal where org_id = $1", [org.orgId])).rows[0]!.count)).toBe(n);
    const after = await expenses.list(val);
    expect(after.cardOwedCents).toBe(-(await balance(settings.cardAccountId)));
    expect(after.expenses.find((e) => e.id === later.id)!.status).toBe("on_card");
    expect(await code(expenses.payCard(priya, { id: randomUUID(), date: "2026-12-08" }))).toBe("BAD_INPUT"); // nothing left by then
    const reader = await org.store.reader();
    const setup = await org.store.setup();
    expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
  });

  it("adds a mileage trip priced by the ledger at the rate on the trip date, paid back like own money", async () => {
    const trip = (extra: Record<string, unknown> = {}) => ({ id: randomUUID(), date: "2026-12-07", description: "Acme site visit", miles: "64", paidWith: "own", ...extra });
    // No rate yet: the ledger says so.
    expect(await expenses.add(sam, trip()).catch((e: Error) => e.message)).toMatch(/mileage rate/);
    const settingsSvc = new DeskSettings(db.pool, org.orgId, () => new Date("2026-12-09T15:00:00Z"), { store: org.store, commands: org.commands });
    expect(await code(settingsSvc.addMileageRate(sam, { id: randomUUID(), perMile: "0.70", from: "2026-01-01" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(settingsSvc.addMileageRate(priya, { id: randomUUID(), perMile: "70", from: "2026-01-01" }))).toBe("BAD_INPUT");
    const rate = { id: randomUUID(), perMile: "0.70", from: "2026-01-01" };
    const set = await settingsSvc.addMileageRate(priya, rate);
    expect(set.mileageRates).toEqual([{ from: "2026-01-01", perMile: "0.7", inForce: true }]);
    expect((await settingsSvc.addMileageRate(priya, rate)).mileageRates).toHaveLength(1); // a retry adds nothing
    expect(await code(settingsSvc.addMileageRate(owner, { id: randomUUID(), perMile: "0.72", from: "2025-06-01" }))).toBe("BAD_INPUT"); // before the one in force

    expect(await code(expenses.add(sam, trip({ paidWith: "card" })))).toBe("BAD_INPUT");
    expect(await code(expenses.add(sam, trip({ miles: "-3" })))).toBe("BAD_INPUT");
    expect(await code(expenses.add(sam, trip({ miles: "1.234" })))).toBe("BAD_INPUT");
    const e = await expenses.add(sam, trip());
    expect(e).toMatchObject({ miles: "64", amountCents: 4480, accountName: "Mileage", paidWith: "own", status: "needs_approval" });
    const approved = await expenses.approve(priya, e.id, { expectedVersion: e.version });
    expect(approved).toMatchObject({ status: "to_pay_back", owedCents: 4480 });
    const { rows } = await db.owner.query(
      `select a.code, l.functional_amount::text as amt, l.quantity::text as q from journal_line l join account a on a.id = l.account_id
        where l.org_id = $1 and l.journal_id = (select journal_ids[1] from document where id = $2) order by l.line_no`, [org.orgId, e.id]);
    expect(rows.find((r) => r.code === "6060")).toMatchObject({ amt: "4480" });
  });

  it("keeps who spent it and how fixed; only the receipt changes", async () => {
    let error = "";
    try { await db.owner.query("update desk_expense set paid_with = 'own' where org_id = $1 and paid_with = 'card'", [org.orgId]); } catch (e) { error = (e as Error).message; }
    expect(error).toMatch(/APPEND_ONLY/);
    error = "";
    try { await db.owner.query("delete from desk_expense where org_id = $1", [org.orgId]); } catch (e) { error = (e as Error).message; }
    expect(error).toMatch(/APPEND_ONLY|refuse/i);
  });

  it("serves expenses over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { expenses });
    const h = { host: "x", "content-type": "application/json" };
    const signIn = async (email: string) => {
      const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email, password: PW } });
      return { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    };
    const samH = await signIn("sam@taper.example"), annH = await signIn("ann@taper.example");
    const made = await api({ method: "POST", path: "/api/expenses", headers: samH, body: exp({ amountCents: 1999 }) });
    expect(made.status).toBe(201);
    const e = (made.body as { expense: { id: string; version: number } }).expense;
    expect((await api({ method: "POST", path: `/api/expenses/${e.id}/approve`, headers: samH, body: { expectedVersion: e.version } })).status).toBe(403);
    expect((await api({ method: "POST", path: `/api/expenses/${e.id}/approve`, headers: annH, body: { expectedVersion: e.version } })).status).toBe(200);
    const list = await api({ method: "GET", path: "/api/expenses", headers: samH, body: undefined, query: { view: "mine" } });
    expect((list.body as { expenses: { spenderId: string }[] }).expenses.every((x) => x.spenderId === sam.id)).toBe(true);
  });

  // QA round 2, High: as for bills, a refused pay-back run had already paid the
  // people checked before the one that failed.
  it("pays a pay-back run all or nothing, and the same run id for other expenses still pays them", async () => {
    const journals = async () => Number((await db.owner.query("select count(*) from journal where org_id = $1", [org.orgId])).rows[0]!.count);
    // Payments post in person order, so the expense that fails belongs to the person paid second.
    const [first, second] = [sam, ann].sort((x, y) => x.id.localeCompare(y.id));
    const owedBack = async (who: DeskUser, date: string, amountCents: number) => {
      const e = await expenses.add(who, exp({ paidWith: "own", date, amountCents, receipt: "r.pdf" }));
      return expenses.approve(priya, e.id, { expectedVersion: e.version });
    };
    const a = await owedBack(first!, "2026-12-01", 1111), b = await owedBack(second!, "2026-12-09", 2222), c = await owedBack(first!, "2026-12-02", 3333);
    const runId = randomUUID();
    const before = await journals();
    expect(await code(expenses.payBack(owner, { id: runId, date: "2026-12-05", expenseIds: [a.id, b.id] }))).toBe("BAD_INPUT");
    expect(await journals()).toBe(before);
    expect((await expenses.list(val)).expenses.find((e) => e.id === a.id)!.status).toBe("to_pay_back");

    const r = await expenses.payBack(owner, { id: runId, date: "2026-12-05", expenseIds: [c.id] });
    expect(r.paid.map((e) => [e.id, e.status])).toEqual([[c.id, "paid_back"]]);
    expect(await journals()).toBe(before + 1);
    await expenses.payBack(owner, { id: runId, date: "2026-12-05", expenseIds: [c.id] });
    expect(await journals()).toBe(before + 1);

    const both = await expenses.payBack(owner, { id: randomUUID(), date: "2026-12-09", expenseIds: [a.id, b.id] });
    expect(both.paid.every((e) => e.status === "paid_back")).toBe(true);
    expect(await journals()).toBe(before + 3);
  });
});
