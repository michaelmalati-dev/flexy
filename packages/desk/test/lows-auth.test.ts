// QA round 2, Lows (auth and approvals): owners demoting each other deadlocked;
// emails had no length limit; a receipt could be swapped after approval, and
// changing a receipt, a bill (round 1 H1) or an idea didn't stop that person
// approving it; anyone could resubmit someone's expense; a client admin could
// turn back on a login the team disabled.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBills, DeskBooks, DeskExpenses, DeskIdeas, ensureBooks, ensureDeskApp, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}

describe.skipIf(!DATABASE_URL)("Taper Desk: auth and approval hardening", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let bills: DeskBills, expenses: DeskExpenses, ideas: DeskIdeas;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, ann: DeskUser, jo: DeskUser, cat: DeskUser;
  let acct: Record<string, string>;
  let supplier: string;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId, () => clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    bills = new DeskBills(db.pool, org.orgId, link(), () => clock);
    expenses = new DeskExpenses(db.pool, org.orgId, link(), () => clock);
    ideas = new DeskIdeas(db.pool, org.orgId, () => clock);
    const acme = randomUUID();
    const r = await org.commands.execute({ key: `p-${acme}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    ann = await auth.createUser({ email: "ann@taper.example", name: "Ann", role: "member", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    cat = await auth.createUser({ email: "cat@acme.example", name: "Cat", role: "client_user", partyId: acme, password: PW }, owner);
    acct = Object.fromEntries((await new DeskBooks(db.pool, org.orgId, link()).accounts(sam)).expense.map((a) => [a.name, a.id]));
    supplier = (await bills.addSupplier(owner, { id: randomUUID(), name: "QA Supplies" })).id;
  });
  afterAll(async () => { await db.drop(); });

  it("two owners demoting each other at once: one wins, the other gets LAST_OWNER, never a deadlock", async () => {
    const second = await auth.createUser({ email: "olga@taper.example", name: "Olga", role: "owner", password: PW }, owner);
    for (let round = 0; round < 8; round++) {
      const results = await Promise.all([
        code(auth.setRole(second.id, "member", owner, owner.id)),
        code(auth.setRole(owner.id, "member", second, second.id)),
      ]);
      expect(results.sort()).toEqual(["LAST_OWNER", "resolved"]);
      // Put both back as owners for the next round.
      const left = results[0] === "resolved" ? owner : second;
      const demoted = left === owner ? second : owner;
      const winner = (await db.owner.query("select id from desk_user where org_id = $1 and role = 'owner'", [org.orgId])).rows.map((x) => x.id);
      const by = winner.includes(owner.id) ? owner : second;
      await auth.setRole(by.id === owner.id ? second.id : owner.id, "owner", by, by.id);
      void demoted;
    }
  });

  it("refuses an email over 254 characters", async () => {
    const at = "@taper.example";
    expect(await code(auth.createUser({ email: `${"a".repeat(255 - at.length)}${at}`, name: "Long", role: "member", password: PW }, owner))).toBe("BAD_INPUT");
    expect(await code(auth.createUser({ email: `${"a".repeat(254 - at.length)}${at}`, name: "Long", role: "member", password: PW }, owner))).toBe("resolved");
  });

  it("locks a receipt once the expense is approved, logs each change, and whoever changes one can't approve it", async () => {
    const own = (extra: Record<string, unknown> = {}) => ({ id: randomUUID(), date: "2026-12-04", accountId: acct["Travel and meals"], description: "qa_test_ lunch", amountCents: 4000, paidWith: "own", receipt: "r.pdf", ...extra });
    const a = await expenses.add(sam, own());
    const approved = await expenses.approve(ann, a.id, { expectedVersion: a.version });
    expect(approved.status).toBe("to_pay_back");
    expect(await code(expenses.setReceipt(sam, a.id, { receipt: "different-receipt.pdf" }))).toBe("DOCUMENT_STATE");
    // A missing receipt can still be added after approval (card charges are flagged for one), and it's logged.
    const card = await expenses.add(sam, own({ paidWith: "card", receipt: undefined, amountCents: 1500 }));
    await expenses.approve(ann, card.id, { expectedVersion: card.version });
    expect((await expenses.setReceipt(sam, card.id, { receipt: "found-it.pdf" })).receipt).toBe("found-it.pdf");
    expect(await code(expenses.setReceipt(sam, card.id, { receipt: "another.pdf" }))).toBe("DOCUMENT_STATE");

    const b = await expenses.add(sam, own({ amountCents: 3000 }));
    await expenses.setReceipt(priya, b.id, { receipt: "priya-swapped.pdf" });
    expect(await code(expenses.approve(priya, b.id, { expectedVersion: b.version }))).toBe("ROLE_NOT_ALLOWED");
    const listed = (await expenses.list(priya)).expenses.find((e) => e.id === b.id)!;
    expect(listed.cannotApprove).toMatch(/You changed this expense or its receipt/);
    // The swap made a new version (QA round 3, M-1): the version from before it is stale.
    expect(await code(expenses.approve(ann, b.id, { expectedVersion: b.version }))).toBe("VERSION_STALE");
    expect(listed.version).toBeGreaterThan(b.version);
    expect((await expenses.approve(ann, b.id, { expectedVersion: listed.version })).status).toBe("to_pay_back");
    const log = (await db.owner.query("select actor_id, what, detail from desk_change where org_id = $1 and subject_id = $2", [org.orgId, b.id])).rows;
    expect(log).toEqual([{ actor_id: priya.id, what: "receipt", detail: "r.pdf → priya-swapped.pdf" }]);
  });

  it("whoever edits a sent-back expense or bill can't approve it, and only the spender resubmits an expense", async () => {
    // Round 1 H1: a member edits someone else's sent-back bill from $100 to $450 and approves it.
    const bill = await bills.enter(sam, { id: randomUUID(), supplierId: supplier, reference: `QA-${randomUUID().slice(0, 6)}`, billDate: "2026-12-01", dueOn: "2026-12-30",
      lines: [{ accountId: acct["AI usage"], description: "qa_test_ AI usage", quantity: "1", unitPrice: "100.00" }] });
    const back = await bills.sendBack(ann, bill.id, { expectedVersion: bill.version, note: "Check the amount" });
    const edited = await bills.update(ann, bill.id, { supplierId: supplier, reference: "QA-edited", billDate: "2026-12-01", dueOn: "2026-12-30",
      lines: [{ accountId: acct["AI usage"], description: "qa_test_ AI usage", quantity: "1", unitPrice: "450.00" }], expectedVersion: back.version });
    expect(await code(bills.approve(ann, bill.id, { expectedVersion: edited.version }))).toBe("ROLE_NOT_ALLOWED");
    expect((await bills.approve(priya, bill.id, { expectedVersion: edited.version })).status).toBe("to_pay");

    const e = await expenses.add(sam, { id: randomUUID(), date: "2026-12-04", accountId: acct["Travel and meals"], description: "qa_test_ taxi", amountCents: 2500, paidWith: "own", receipt: "t.pdf" });
    const sent = await expenses.sendBack(ann, e.id, { expectedVersion: e.version, note: "Add the trip" });
    expect(await code(expenses.resubmit(ann, e.id, { expectedVersion: sent.version }))).toBe("ROLE_NOT_ALLOWED");
    expect((await expenses.resubmit(sam, e.id, { expectedVersion: sent.version })).status).toBe("needs_approval");
  });

  it("a partner who rewrites someone's idea can't then decide it", async () => {
    const idea = await ideas.create(sam, { id: randomUUID(), title: "qa_test_ idea", problem: "A problem.", build: "A build.", doneWhen: "Done.", reach: 2, impact: 2, sure: 2, weeks: 4 });
    await ideas.update(priya, idea.id, { title: "qa_test_ Priya's version", problem: "A problem.", build: "A build.", doneWhen: "Done.", reach: 5, impact: 5, sure: 5, weeks: 0.5 });
    expect(await code(ideas.decide(priya, idea.id, { decision: "approve" }))).toBe("SELF_CHANGE");
    expect((await ideas.decide(owner, idea.id, { decision: "approve" })).status).toBe("approved");
  });

  it("keeps a login the team disabled away from the client admin", async () => {
    await auth.disableUser(cat.id, owner, owner.id);
    expect(await code(auth.setStatus(cat.id, "active", jo, jo.id))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(auth.resetPassword(cat.id, "another-password-123", jo, jo.id))).toBe("ROLE_NOT_ALLOWED");
    await auth.setStatus(cat.id, "active", owner, owner.id);
    // One the client admin disabled themselves, they can turn back on.
    await auth.disableUser(cat.id, jo, jo.id);
    expect(await code(auth.setStatus(cat.id, "active", jo, jo.id))).toBe("resolved");
  });
});
