// QA round 4, M-7: names are one line. A carriage return or other control
// character in a customer's, supplier's or deal's company name is refused, so
// it can't break a CSV row (or an email subject) later.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBills, DeskCrm, DeskCustomers, ensureBooks, ensureDeskApp, type DeskUser } from "../src";

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}
const BAD = ["qa_test_cr\r=1+1", "qa_test_lf\nx", "qa_test_tab\tx", "qa_test_nul\u0000x", "qa_test_ls x", "qa_test_c1\u0085x"];

describe.skipIf(!DATABASE_URL)("one-line names (QA round 4, M-7)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let owner: DeskUser;
  let customers: DeskCustomers, bills: DeskBills, crm: DeskCrm;
  const link = () => ({ store: org.store, commands: org.commands });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-01");
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: "correct horse battery" }, null);
    customers = new DeskCustomers(db.pool, org.orgId, link());
    bills = new DeskBills(db.pool, org.orgId, link());
    crm = new DeskCrm(db.pool, org.orgId);
  });
  afterAll(async () => { await db.drop(); });

  it("refuses control characters in customer, supplier and company names", async () => {
    for (const name of BAD) {
      expect(await code(customers.create(owner, { id: randomUUID(), name })), JSON.stringify(name)).toBe("BAD_INPUT");
      expect(await code(bills.addSupplier(owner, { id: randomUUID(), name })), JSON.stringify(name)).toBe("BAD_INPUT");
      expect(await code(crm.create(owner, { id: randomUUID(), company: name })), JSON.stringify(name)).toBe("BAD_INPUT");
    }
    const ok = await customers.create(owner, { id: randomUUID(), name: "José Núñez & Sons, Inc." });
    expect(await code(customers.update(owner, ok.id, { name: "qa_test\r=1+1", expectedVersion: ok.version, requestId: randomUUID() }))).toBe("BAD_INPUT");
    expect(await code(bills.addSupplier(owner, { id: randomUUID(), name: "O'Brien Hosting" }))).toBe("resolved");
  });
});
