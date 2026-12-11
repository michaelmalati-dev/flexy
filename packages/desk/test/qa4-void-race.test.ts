// QA round 4, C-1: voiding an invoice while a payment is being recorded must
// never void a paid invoice. Before the fix, the void checked for payments
// before the ledger void, and a payment landing in between was released by the
// void, leaving the customer's cash unapplied and Collections no longer tying
// to accounts receivable.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBooks, DeskCollections, ensureBooks, ensureDeskApp, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!DATABASE_URL)("Taper Desk: void racing a payment (QA round 4, C-1)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let books: DeskBooks, collections: DeskCollections;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser;
  let revenue: Record<string, string>;
  let customer: string;
  const clock = new Date("2026-12-10T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId, () => clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-01");
    books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    collections = new DeskCollections(db.pool, org.orgId, link(), () => clock);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    revenue = Object.fromEntries((await books.accounts(sam)).revenue.map((a) => [a.name, a.id]));
    customer = randomUUID();
    const r = await org.commands.execute({ key: `p-${customer}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: customer, name: "Cyberdyne", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
  });
  afterAll(async () => { await db.drop(); });

  const newInvoice = async () => {
    const d = await books.createDraft(sam, { id: randomUUID(), customerId: customer, issuedOn: "2026-12-10", dueOn: "2026-12-24", memo: "qa_test_race",
      lines: [{ accountId: revenue.Subscriptions, description: "qa_test_l", quantity: "1", unitPrice: "10" }] });
    return books.create(priya, d.id, { expectedVersion: d.version });
  };

  it("never voids an invoice a payment landed on, and the books still tie", { timeout: 120_000 }, async () => {
    const outcomes: string[] = [];
    for (let trial = 0; trial < 16; trial++) {
      const inv = await newInvoice();
      const delay = trial % 4 === 0 ? 0 : 5 * (trial % 8);
      const [paid, voided] = await Promise.all([
        code(books.receivePayment(priya, inv.id, { id: randomUUID(), date: "2026-12-10", amountCents: 1000 })),
        sleep(delay).then(() => code(books.void(owner, inv.id, { expectedVersion: inv.version }))),
      ]);
      outcomes.push(`${paid}/${voided}`);
      // Exactly one of the two wins; the loser is refused as a conflict (409), never both.
      expect([paid, voided].filter((x) => x === "resolved"), `trial ${trial}: ${paid} / ${voided}`).toHaveLength(1);
      expect(["DOCUMENT_STATE", "VERSION_STALE"], `trial ${trial}`).toContain(paid === "resolved" ? voided : paid);
      const after = await books.getInvoice(owner, inv.id);
      if (voided === "resolved") expect(after.status, `trial ${trial}`).toBe("voided");
      else expect(after.status, `trial ${trial}`).toBe("paid");
    }
    // No customer cash is left unapplied: what Invoices and Collections say is owed still ties to accounts receivable.
    const c = await collections.get(owner);
    expect(c.matchesBooks, outcomes.join(" ")).toBe(true);
  });
});
