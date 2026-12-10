// Tax exemptions on Postgres (DOC-22, LED-16, CTL-6). An exemption is audited
// setup that reads back as the memory store holds it; a sale to the exempt
// party posts without that authority's tax and names the exemption on its
// entry; the return shows the base as exempt; and an account's default tax
// code is kept with the account.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { PostingEngine, checkInvariants, expiringExemptions, verifyAuditChains, type CommandResult, type SetupCommand } from "@flexy/ledger";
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
    { id: "state", name: "State", authority: "State", accountId: ids.tax, rates: [{ from: "2026-01-01", rate: "0.0625" }], boxes: { base: "1", tax: "2", exempt: "4" } },
    { id: "city", name: "City", authority: "City", accountId: ids.tax, rates: [{ from: "2026-01-01", rate: "0.02" }] }] });
  await must({ type: "taxExemption.create", exemption: {
    id: ids.exemption, partyId: ids.acme, authority: "State", certificateNumber: "ST-ACME-1", validFrom: "2026-12-01", validTo: "2026-12-31" } });
  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine);
  const sell = async (date: string, amount: string, kind: "invoice" | "credit_note" = "invoice", creditsDocumentId?: string) => {
    const d = saved(await service.saveDraft({ kind, direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: date, creditsDocumentId },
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
      expect([p.figures["sales.base.exempt"], p.figures["box.1"], p.figures["box.4"], p.amountDue, p.problems]).toEqual(["100000", undefined, "100000", 0n, []]);
      // Voiding it undoes exactly what it posted.
      saved(await t.service.void(inv.documentId, 1, o.ids.michael!));
      expect((await t.docs.taxEntriesFor(inv.documentId)).reduce((x, e) => x + e.base + e.tax, 0n)).toBe(0n);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("credits a sale with its own treatment, counts a combined return's base once, and holds a certificate to the sale's party (review of #127)", async () => {
      const o = await newOrg(db.pool);
      const t = await exempt(o, db.pool);
      await t.must({ type: "taxExemption.update", exemptionId: t.exemption, changes: { validFrom: "2026-12-05" } });
      // An exempt sale and a combined return: the base counts once, as City taxes it.
      await t.sell("2026-12-06", "1000.00");
      const both = await t.returns.prepare({ entityId: o.ids.us!, authorities: ["State", "City"], from: "2026-12-01", to: "2026-12-31" });
      if (both.status !== "prepared") throw new Error(show(both));
      expect([both.figures["sales.base.taxable"], both.figures["sales.base.exempt"], both.figures["sales.base.exempt.State"]]).toEqual(["100000", undefined, "100000"]);
      // A sale made before the certificate, credited inside it: State's tax comes back too.
      const before = await t.sell("2026-12-02", "1000.00");
      const credit = await t.sell("2026-12-10", "1000.00", "credit_note", before.documentId);
      expect((await t.docs.loadJournal(credit.record.journalIds[0]!))!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([
        [o.ids.receivables, -108250n], [o.ids.software, 100000n], [t.tax, 6250n], [t.tax, 2000n]]);
      // A raw sale to nobody can't use Acme's certificate.
      const raw = await o.engine.submit({ mode: "post", key: "raw", principalId: o.ids.michael!, source: { type: "manual_journal" },
        journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-07", lines: [
          { accountId: o.ids.cash!, amount: 10000n }, { accountId: o.ids.software!, amount: -10000n, taxCode: "SALES" }] }],
        taxEntries: [{ id: randomUUID(), entityId: o.ids.us!, taxCode: "SALES", componentId: "state", authority: "State", direction: "sales", kind: "exempt",
          currency: "USD", base: -10000n, tax: 0n, taxDate: "2026-12-07", exemptionId: t.exemption }] });
      expect(raw.status === "refused" && raw.errors.map((e) => e.code)).toEqual(["TAX_ENTRY_MISMATCH"]);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("lets a state's certificate cover a city that files on the state's return (review of #127)", async () => {
      const o = await newOrg(db.pool);
      const t = await exempt(o, db.pool);
      await t.must({ type: "taxAuthority.create", authority: { code: "TX", name: "Texas", level: "state", currency: "USD" } });
      await t.must({ type: "taxAuthority.create", authority: { code: "AUSTIN", name: "Austin", level: "city", parent: "TX", currency: "USD" } });
      await t.must({ type: "taxRegistration.create", registration: { id: randomUUID(), entityId: o.ids.us!, authority: "TX", validFrom: "2026-01-01", filingFrequency: "monthly", dueOn: "invoice" } });
      await t.must({ type: "taxCode.create", code: "TXAUS", name: "Texas and Austin", kind: "taxable", components: [
        { id: "tx", name: "Texas", authority: "TX", accountId: t.tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
        { id: "austin", name: "Austin", authority: "AUSTIN", accountId: t.tax, rates: [{ from: "2026-01-01", rate: "0.02" }] }] });
      const tx = randomUUID();
      await t.must({ type: "taxExemption.create", exemption: { id: tx, partyId: t.acme, authority: "TX", certificateNumber: "TX-1", validFrom: "2026-12-01" } });
      const d = saved(await t.service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: t.acme, documentDate: "2026-12-03" },
        lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "TXAUS" }] }));
      const inv = saved(await t.service.approve(d.documentId, 1, o.ids.michael!));
      expect((await t.docs.taxEntriesFor(inv.documentId)).map((e) => [e.authority, e.kind, e.tax, e.exemptionId]).sort()).toEqual([
        ["AUSTIN", "exempt", 0n, tx], ["TX", "exempt", 0n, tx]]);
    });

    it("checks the certificate again under the commit's locks (review of #127)", async () => {
      const o = await newOrg(db.pool);
      const t = await exempt(o, db.pool);
      let cut = false;
      const gated = new Proxy(o.store, { get: (target, p) => {
        if (p !== "commit") { const v = Reflect.get(target, p); return typeof v === "function" ? v.bind(target) : v; }
        return async (plan: never, work: never) => {
          if (!cut) { cut = true; await t.must({ type: "taxExemption.update", exemptionId: t.exemption, changes: { validTo: "2026-11-30" } }); }
          return target.commit(plan, work);
        };
      } });
      const service = new DocumentService(t.docs, new PostingEngine(gated));
      const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: t.acme, documentDate: "2026-12-03" },
        lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "SALES" }] }));
      const r = await service.approve(d.documentId, 1, o.ids.michael!);
      expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["SNAPSHOT_STALE"]);
      expect(await t.docs.taxEntriesFor(d.documentId)).toEqual([]);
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
