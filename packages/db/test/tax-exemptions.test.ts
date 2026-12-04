// Tax exemptions on Postgres (DOC-22, LED-16, CTL-6). An exemption is audited
// setup that reads back as the memory store holds it; a sale to the exempt
// party posts without that authority's tax and names the exemption on its
// entry; the return shows the base as exempt; and an account's default tax
// code is kept with the account.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, expiringExemptions, verifyAuditChains, type CommandResult, type SetupCommand } from "@flexy/ledger";
import { DocumentService, TaxReturnService, type DocumentResult } from "@flexy/documents";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, taxSetup, type Org, type ScratchDatabase } from "./support";

const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
const codes = (r: CommandResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]);

/** State and City sales tax, a customer, and the customer exempt from State's tax for December. */
async function exempt(o: Org, pool: ScratchDatabase["pool"]) {
  await taxSetup(o);
  const ids = { tax: randomUUID(), acme: randomUUID(), exemption: randomUUID() };
  const run = (command: SetupCommand) => o.commands.execute({ key: `ex-${randomUUID()}`, principalId: o.ids.michael!, command });
  const must = async (command: SetupCommand) => { const r = await run(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  await must({ type: "account.create", account: { id: ids.tax, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await must({ type: "party.create", party: { id: ids.acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
  await must({ type: "taxCode.create", code: "SALES", name: "State and city", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: ids.tax, rates: [{ from: "2026-01-01", rate: "0.0625" }], boxes: { base: "1", tax: "2" } },
    { id: "city", name: "City", authority: "City", accountId: ids.tax, rates: [{ from: "2026-01-01", rate: "0.02" }] }] });
  await must({ type: "taxExemption.create", exemption: {
    id: ids.exemption, partyId: ids.acme, authority: "State", certificateNumber: "ST-ACME-1", validFrom: "2026-12-01", validTo: "2026-12-31" } });
  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine);
  const sell = async (date: string, amount: string) => {
    const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: date },
      lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: amount, taxCode: "SALES" }] }));
    return saved(await service.approve(d.documentId, 1, o.ids.michael!));
  };
  return { ...ids, run, must, docs, service, sell, returns: new TaxReturnService(docs, o.engine) };
}

if (!DATABASE_URL) {
  describe("Tax exemptions on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: tax exemptions (DOC-22, LED-16, CTL-6)", () => {
    it("keeps an exemption as audited setup that reads back as the memory store holds it, one in force a day", async () => {
      const o = await newOrg(db.pool);
      const t = await exempt(o, db.pool);
      await t.must({ type: "taxExemption.update", exemptionId: t.exemption, changes: { certificateNumber: "ST-ACME-2", validTo: null } });
      const s = await o.store.setup();
      expect(s.taxExemptions(t.acme)).toEqual([{ id: t.exemption, partyId: t.acme, authority: "State", certificateNumber: "ST-ACME-2", validFrom: "2026-12-01", version: 2 }]);
      const audit = (await o.store.loadAuditEntries()).filter((e) => e.command.startsWith("taxExemption."));
      expect(audit.map((e) => [e.command, e.targetId, e.oldValue ?? null, e.newValue])).toEqual([
        ["taxExemption.create", t.exemption, null, { id: t.exemption, partyId: t.acme, authority: "State", certificateNumber: "ST-ACME-1", validFrom: "2026-12-01", validTo: "2026-12-31", version: 1 }],
        ["taxExemption.update", t.exemption, { certificateNumber: "ST-ACME-1", validTo: "2026-12-31" }, { certificateNumber: "ST-ACME-2", validTo: null }],
      ]);
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads).ok).toBe(true);
      expect(codes(await t.run({ type: "taxExemption.create", exemption: {
        id: randomUUID(), partyId: t.acme, authority: "State", certificateNumber: "X", validFrom: "2027-06-01" } }))).toEqual(["TAX_EXEMPTION_OVERLAP"]);
      // About to lapse: none, now that it lasts; another, ending soon, is listed.
      await t.must({ type: "taxExemption.create", exemption: { id: randomUUID(), partyId: t.acme, authority: "City", certificateNumber: "CI-1", validFrom: "2026-01-01", validTo: "2026-12-20" } });
      expect(expiringExemptions(await o.store.setup(), "2026-12-03", 30).map((x) => [x.authority, x.validTo])).toEqual([["City", "2026-12-20"]]);
    });

    it("refuses an exemption ID another organization uses, and leaves its exemption alone", async () => {
      const a = await newOrg(db.pool), b = await newOrg(db.pool);
      const ta = await exempt(a, db.pool), tb = await exempt(b, db.pool);
      const r = await tb.run({ type: "taxExemption.create", exemption: { id: ta.exemption, partyId: tb.acme, authority: "City", certificateNumber: "Y", validFrom: "2020-01-01" } });
      expect(codes(r)).toEqual(["ID_IN_USE"]);
      expect((await db.owner.query("select org_id, authority from tax_exemption where id = $1", [ta.exemption])).rows).toEqual([{ org_id: a.orgId, authority: "State" }]);
    });

    it("posts a sale to the exempt party without State's tax, names the exemption on its entry, and reports the base to State as exempt", async () => {
      const o = await newOrg(db.pool);
      const t = await exempt(o, db.pool);
      const inv = await t.sell("2026-12-03", "1000.00");
      expect((await t.docs.loadJournal(inv.record.journalIds[0]!))!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([
        [o.ids.receivables, 102000n], [o.ids.software, -100000n], [t.tax, -2000n]]);
      expect((await t.docs.taxEntriesFor(inv.documentId)).map((e) => [e.authority, e.kind, e.base, e.tax, e.exemptionId]).sort()).toEqual([
        ["City", "taxable", -100000n, -2000n, undefined], ["State", "exempt", -100000n, 0n, t.exemption]]);
      expect((await db.owner.query("select count(*)::int as n from tax_entry where org_id = $1 and exemption_id = $2", [o.orgId, t.exemption])).rows).toEqual([{ n: 1 }]);
      const p = await t.returns.prepare({ entityId: o.ids.us!, authorities: ["State"], from: "2026-12-01", to: "2026-12-31" });
      if (p.status !== "prepared") throw new Error(show(p));
      expect([p.figures["sales.base.exempt"], p.figures["box.1"], p.amountDue, p.problems]).toEqual(["100000", "100000", 0n, []]);
      // Voiding it undoes exactly what it posted.
      saved(await t.service.void(inv.documentId, 1, o.ids.michael!));
      expect((await t.docs.taxEntriesFor(inv.documentId)).reduce((x, e) => x + e.base + e.tax, 0n)).toBe(0n);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("keeps an account's default tax code, and a new line on the account takes it", async () => {
      const o = await newOrg(db.pool);
      const t = await exempt(o, db.pool);
      await t.must({ type: "account.update", accountId: o.ids.software!, changes: { defaultTaxCode: "SALES" } });
      expect((await o.store.setup()).account(o.ids.software!)!.defaultTaxCode).toBe("SALES");
      const d = saved(await t.service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: t.acme, documentDate: "2026-12-03" },
        lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: "10.00" }] }));
      expect([d.current.lines[0]!.taxCode, d.current.lines[0]!.sources.taxCode]).toEqual(["SALES", "account"]);
      await t.must({ type: "account.update", accountId: o.ids.software!, changes: { defaultTaxCode: undefined } });
      expect((await o.store.setup()).account(o.ids.software!)!.defaultTaxCode).toBeUndefined();
    });
  });
}
