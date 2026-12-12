// Tax authorities and registrations on Postgres (LED-15, LED-16, CTL-6).
// They are audited setup that reads back exactly as the memory store holds
// it; a code charges only an authority the entity is registered with on the
// tax date; tax falls due on payment when the registration says so; a return
// filed for a registration records it; and migration 0060 carries a setup
// written before it over, so it keeps working and nothing posted changes.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { CommandEngine, PostingEngine, checkInvariants, verifyAuditChains, type CommandResult, type PostingResult, type SetupCommand, type TaxRegistration } from "@flexy/ledger";
import { DocumentService, PaymentService, TaxReturnService, type DocumentResult } from "@flexy/documents";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, taxSetup, type Org, type ScratchDatabase } from "./support";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
/**
 * The 0060 test builds a scratch database from the migrations, waiting its turn for the
 * migration lock other test files hold, then takes it back to before 0060 and runs 0060
 * again. That grows with each migration and with the runner's load, and passed CI near
 * vitest's default 5 s. The timeout covers building the database; it isn't what the test
 * checks (as in migrations-0042-0043 and link-tables).
 */
const BUILD_TIMEOUT = 120_000;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
const codes = (r: CommandResult | PostingResult | DocumentResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]);

/** Texas with Austin under it, the accounts tax posts to, a code for both, and a customer. */
async function texas(o: Org, pool: ScratchDatabase["pool"]) {
  const ids = { tax: randomUUID(), pending: randomUUID(), acme: randomUUID(), reg: randomUUID() };
  const run = (command: SetupCommand, principalId = o.ids.michael!) => o.commands.execute({ key: `tx-${randomUUID()}`, principalId, command });
  const must = async (command: SetupCommand) => { const r = await run(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  for (const [id, code, name] of [[ids.tax, "2200", "Sales tax payable"], [ids.pending, "2201", "Sales tax not yet due"]] as const) {
    await must({ type: "account.create", account: { id, code, name, type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  }
  await must({ type: "party.create", party: { id: ids.acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
  await must({ type: "taxAuthority.create", authority: { code: "TX", name: "Texas Comptroller", level: "state", currency: "USD" } });
  await must({ type: "taxAuthority.create", authority: { code: "AUSTIN", name: "City of Austin", level: "city", parent: "TX", currency: "USD" } });
  await must({ type: "taxCode.create", code: "TXAUS", name: "Texas and Austin sales tax", kind: "taxable", components: [
    { id: "tx", name: "Texas", authority: "TX", accountId: ids.tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
    { id: "austin", name: "Austin", authority: "AUSTIN", accountId: ids.tax, rates: [{ from: "2026-01-01", rate: "0.02" }] },
  ] });
  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine);
  const sell = async (date: string, amount: string, entityId = o.ids.us!) => {
    const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId, partyId: ids.acme, documentDate: date },
      lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: amount, taxCode: "TXAUS" }] }));
    return service.approve(d.documentId, 1, o.ids.michael!);
  };
  const register = (r: Partial<TaxRegistration> = {}) => must({ type: "taxRegistration.create", registration: {
    id: ids.reg, entityId: o.ids.us!, authority: "TX", number: "32012345678", validFrom: "2026-12-05", filingFrequency: "monthly", dueOn: "invoice", ...r } });
  return { ...ids, run, must, docs, service, sell, register, returns: new TaxReturnService(docs, o.engine), payments: new PaymentService(docs, o.engine) };
}

if (!DATABASE_URL) {
  describe("Tax registrations on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: tax authorities and registrations (LED-15, LED-16, CTL-6)", () => {
    it("keeps authorities and registrations as audited setup that reads back as the memory store holds it", async () => {
      const o = await newOrg(db.pool);
      const t = await texas(o, db.pool);
      await t.register({ dueOn: "payment", notYetDueAccountId: t.pending });
      await t.must({ type: "taxRegistration.update", registrationId: t.reg, changes: { validTo: "2027-06-30", filingFrequency: "quarterly", number: null } });
      await t.must({ type: "taxAuthority.update", code: "AUSTIN", changes: { name: "Austin", parent: null } });
      const s = await o.store.setup();
      expect(s.taxAuthority("TX")).toEqual({ code: "TX", name: "Texas Comptroller", level: "state", currency: "USD", version: 1 });
      expect(s.taxAuthority("AUSTIN")).toEqual({ code: "AUSTIN", name: "Austin", level: "city", currency: "USD", version: 2 });
      expect(s.taxRegistrations(o.ids.us!)).toEqual([{
        id: t.reg, entityId: o.ids.us!, authority: "TX", validFrom: "2026-12-05", validTo: "2027-06-30", filingFrequency: "quarterly", dueOn: "payment",
        notYetDueAccountId: t.pending, version: 2,
      }]);
      const audit = (await o.store.loadAuditEntries()).filter((e) => e.command.startsWith("taxAuthority.") || e.command.startsWith("taxRegistration."));
      expect(audit.map((e) => [e.command, e.targetId, e.oldValue ?? null, e.newValue])).toEqual([
        ["taxAuthority.create", "TX", null, { code: "TX", name: "Texas Comptroller", level: "state", currency: "USD", version: 1 }],
        ["taxAuthority.create", "AUSTIN", null, { code: "AUSTIN", name: "City of Austin", level: "city", parent: "TX", currency: "USD", version: 1 }],
        ["taxRegistration.create", t.reg, null, { id: t.reg, entityId: o.ids.us!, authority: "TX", number: "32012345678", validFrom: "2026-12-05",
          filingFrequency: "monthly", dueOn: "payment", notYetDueAccountId: t.pending, version: 1 }],
        ["taxRegistration.update", t.reg, { validTo: null, filingFrequency: "monthly", number: "32012345678" }, { validTo: "2027-06-30", filingFrequency: "quarterly", number: null }],
        ["taxAuthority.update", "AUSTIN", { name: "City of Austin", parent: "TX" }, { name: "Austin", parent: null }],
      ]);
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads).ok).toBe(true);
      // One in force on any day, as in memory; and the basis is fixed.
      expect(codes(await t.run({ type: "taxRegistration.create", registration: {
        id: randomUUID(), entityId: o.ids.us!, authority: "TX", validFrom: "2027-01-01", filingFrequency: "monthly", dueOn: "invoice" } }))).toEqual(["TAX_REGISTRATION_OVERLAP"]);
      expect(codes(await t.run({ type: "taxRegistration.update", registrationId: t.reg, changes: { dueOn: "invoice" } as never }))).toEqual(["TAX_REGISTRATION_INVALID"]);
    });

    it("refuses a registration ID another organization uses, and leaves its registration alone", async () => {
      const a = await newOrg(db.pool), b = await newOrg(db.pool);
      const ta = await texas(a, db.pool), tb = await texas(b, db.pool);
      await ta.register();
      const r = await tb.run({ type: "taxRegistration.create", registration: {
        id: ta.reg, entityId: b.ids.us!, authority: "TX", validFrom: "2020-01-01", filingFrequency: "annual", dueOn: "invoice" } });
      expect(codes(r)).toEqual(["ID_IN_USE"]);
      expect((await db.owner.query("select org_id, valid_from::text from tax_registration where id = $1", [ta.reg])).rows).toEqual([{ org_id: a.orgId, valid_from: "2026-12-05" }]);
    });

    it("charges an authority only while the entity is registered with it, under the registration of the authority above it", async () => {
      const o = await newOrg(db.pool);
      const t = await texas(o, db.pool);
      await t.register({ validTo: "2026-12-20" });
      const early = await t.sell("2026-12-03", "1000.00");
      expect(early.status === "refused" && early.errors.map((e) => [e.code, e.line, e.field])).toEqual([["TAX_NOT_REGISTERED", 1, "taxCode"], ["TAX_NOT_REGISTERED", 1, "taxCode"]]);
      const inv = saved(await t.sell("2026-12-05", "1000.00"));
      expect((await t.docs.taxEntriesFor(inv.documentId)).map((e) => [e.authority, e.tax]).sort()).toEqual([["AUSTIN", -2000n], ["TX", -6250n]]);
      expect(codes(await t.sell("2026-12-21", "100.00"))).toEqual(["TAX_NOT_REGISTERED", "TAX_NOT_REGISTERED"]);
      expect(codes(await t.sell("2026-12-05", "100.00", o.ids.uk!))).toEqual(["TAX_NOT_REGISTERED", "TAX_NOT_REGISTERED"]);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("takes tax due on payment from the registration, and files a return for it that records it", async () => {
      const o = await newOrg(db.pool);
      const t = await texas(o, db.pool);
      await t.register({ validFrom: "2026-12-01", dueOn: "payment", notYetDueAccountId: t.pending });
      const inv = saved(await t.sell("2026-12-03", "1000.00"));
      expect([await t.docs.accountBalance(o.ids.us!, t.pending), await t.docs.accountBalance(o.ids.us!, t.tax)]).toEqual([-8250n, 0n]);
      const item = (await t.docs.openItemsFor(inv.documentId))[0]!.item.id;
      expect((await t.payments.record({ key: "pay", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: t.acme, role: "customer", direction: "in",
        date: "2026-12-10", currency: "USD", amount: "1082.50", via: { accountId: o.ids.cash! }, applications: [{ itemId: item, amount: "1082.50" }] })).status).toBe("posted");
      expect([await t.docs.accountBalance(o.ids.us!, t.pending), await t.docs.accountBalance(o.ids.us!, t.tax)]).toEqual([0n, -8250n]);
      const p = await t.returns.prepare({ registrationId: t.reg, from: "2026-12-01", to: "2026-12-31" });
      if (p.status !== "prepared") throw new Error(show(p));
      expect([p.request.authorities, p.amountDue, p.problems]).toEqual([["TX", "AUSTIN"], 8250n, []]);
      expect((await t.returns.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2027-01-20" })).status).toBe("filed");
      expect((await t.docs.loadTaxReturn(p.id))!.registrationId).toBe(t.reg);
      expect((await db.owner.query("select registration_id from tax_return where id = $1", [p.id])).rows).toEqual([{ registration_id: t.reg }]);
      const periods = await t.returns.periods(t.reg, "2026-12-31");
      expect(periods).toEqual([{ from: "2026-12-01", to: "2026-12-31", status: "filed", returnIds: [p.id] }]);
    });
  });

  describe("Postgres: review of #125 (LED-15, LED-16)", () => {
    const pay = (o: Org, t: Awaited<ReturnType<typeof texas>>, key: string, itemId: string, date: string, amount: string) => t.payments.record({
      key, principalId: o.ids.michael!, entityId: o.ids.us!, partyId: t.acme, role: "customer", direction: "in", date, currency: "USD", amount,
      via: { accountId: o.ids.cash! }, applications: [{ itemId, amount }] });
    const balances = async (o: Org, t: Awaited<ReturnType<typeof texas>>) =>
      [await t.docs.accountBalance(o.ids.us!, t.tax), await t.docs.accountBalance(o.ids.us!, t.pending), await t.docs.accountBalance(o.ids.us!, o.ids.receivables!)];

    it("makes a paid invoice's tax due when a correction finds it waiting after the basis was fixed (B1), and moves tax waiting after Austin leaves Texas (B2)", async () => {
      const o = await newOrg(db.pool);
      const t = await texas(o, db.pool);
      await t.register({ validFrom: "2026-12-01" });
      const inv = saved(await t.sell("2026-12-03", "1000.00"));
      const item = (await t.docs.openItemsFor(inv.documentId))[0]!.item.id;
      expect((await pay(o, t, "p1", item, "2026-12-10", "1082.50")).status).toBe("posted");
      await t.must({ type: "taxRegistration.update", registrationId: t.reg, changes: { validTo: "2026-11-30" } });
      const cash = randomUUID();
      await t.must({ type: "taxRegistration.create", registration: {
        id: cash, entityId: o.ids.us!, authority: "TX", validFrom: "2026-12-01", filingFrequency: "monthly", dueOn: "payment", notYetDueAccountId: t.pending } });
      const v = (await t.docs.loadVersion(inv.documentId, 1))!;
      saved(await t.service.correct({ documentId: inv.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!,
        header: v.header, lines: [{ accountId: o.ids.supplies!, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "TXAUS" }] }));
      expect(await balances(o, t)).toEqual([-8250n, 0n, 0n]);
      // B2: an invoice's tax waits; Austin moves out from under Texas; the payment still makes it due.
      const later = saved(await t.sell("2026-12-12", "1000.00"));
      const other = saved(await t.sell("2026-12-12", "100.00"));
      await t.must({ type: "taxAuthority.update", code: "AUSTIN", changes: { parent: null } });
      // A raw move of Austin's tax on the other invoice that makes a hundred times what waits due is refused (round 2).
      const austin = { entityId: o.ids.us!, documentId: other.documentId, taxCode: "TXAUS", componentId: "austin", authority: "AUSTIN", direction: "sales", kind: "taxable",
        rate: "0.02", currency: "USD", taxDate: "2026-12-14", journal: 0 } as const;
      const raw = await o.engine.submit({ mode: "post", key: "hundredfold", principalId: o.ids.michael!, source: { type: "manual_journal" },
        journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-14", lines: [
          { accountId: t.pending, amount: 200n, taxCode: "TXAUS" }, { accountId: t.tax, amount: -20000n, taxCode: "TXAUS" }, { accountId: o.ids.cash!, amount: 19800n }] }],
        taxEntries: [
          { ...austin, id: randomUUID(), base: 10000n, tax: 200n, notYetDue: true, lineNo: 1 },
          { ...austin, id: randomUUID(), base: -1000000n, tax: -20000n, lineNo: 2, baseGroup: `due:${other.documentId}:TXAUS:raw` }] });
      expect(codes(raw)).toEqual(["TAX_NOT_REGISTERED", "TAX_NOT_REGISTERED"]);
      expect((await pay(o, t, "p2", (await t.docs.openItemsFor(later.documentId))[0]!.item.id, "2026-12-15", "1082.50")).status).toBe("posted");
      expect(await balances(o, t)).toEqual([-16500n, -825n, 10825n]);
      expect(codes(await t.sell("2026-12-16", "100.00"))).toEqual(["TAX_NOT_REGISTERED"]);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("keeps a registration's not-yet-due account (B3), lets purchase tax nobody recovers through, and holds a return to its registration's days", async () => {
      const o = await newOrg(db.pool);
      const t = await texas(o, db.pool);
      await t.register({ validFrom: "2026-12-01", validTo: "2026-12-20", dueOn: "payment", notYetDueAccountId: t.pending });
      const r = await t.run({ type: "taxRegistration.update", registrationId: t.reg, changes: { notYetDueAccountId: t.tax } });
      expect(r.status === "refused" && r.errors.map((e) => [e.code, e.field])).toEqual([["TAX_REGISTRATION_INVALID", "notYetDueAccountId"]]);
      // Nor can the table be changed underneath: the app may not write the column, and the owner is stopped by the trigger.
      const c = await db.owner.connect();
      try {
        await expect(c.query("update tax_registration set not_yet_due_account_id = $2 where id = $1", [t.reg, t.tax])).rejects.toThrow(/TAX_REGISTRATION_INVALID/);
      } finally {
        c.release();
      }
      await t.must({ type: "taxCode.create", code: "HOTEL", name: "Hotel tax", kind: "taxable", components: [
        { id: "hotel", name: "Hotel", authority: "AUSTIN", accountId: t.tax, recoverable: "0", rates: [{ from: "2026-01-01", rate: "0.06" }] }] });
      const vendor = randomUUID(), ap = randomUUID();
      await t.must({ type: "account.create", account: { id: ap, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
      await t.must({ type: "party.create", party: { id: vendor, name: "Hotel", roles: [{ role: "supplier", controlAccountId: ap, termsDays: 30 }] } });
      const bill = saved(await t.service.saveDraft({ kind: "invoice", direction: "purchase", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: vendor, documentDate: "2026-12-03" },
        lines: [{ accountId: o.ids.software!, description: "Room", quantity: "1", unitPrice: "100.00", taxCode: "HOTEL" }] }));
      expect((await t.service.approve(bill.documentId, 1, o.ids.michael!)).status).toBe("saved");
      expect((await t.docs.taxEntriesFor(bill.documentId)).map((e) => [e.direction, e.authority, e.tax])).toEqual([["purchase", "AUSTIN", 0n]]);
      const late = await t.returns.prepare({ registrationId: t.reg, from: "2026-12-01", to: "2026-12-31" });
      expect(late.status === "refused" && late.errors.map((e) => [e.code, e.field])).toEqual([["TAX_RETURN_INVALID", "to"]]);
      const unregistered = await t.returns.prepare({ entityId: o.ids.uk!, authorities: ["TX"], from: "2026-12-01", to: "2026-12-20" });
      expect(unregistered.status === "refused" && unregistered.errors.map((e) => [e.code, e.field])).toEqual([["TAX_RETURN_INVALID", "authorities"]]);
    });

    it("checks the registration again under the commit's locks", async () => {
      const o = await newOrg(db.pool);
      const t = await texas(o, db.pool);
      await t.register({ validFrom: "2026-12-01" });
      let cut = false;
      const gated = new Proxy(o.store, { get: (target, p) => {
        if (p !== "commit") { const v = Reflect.get(target, p); return typeof v === "function" ? v.bind(target) : v; }
        return async (plan: never, work: never) => {
          if (!cut) { cut = true; await t.must({ type: "taxRegistration.update", registrationId: t.reg, changes: { validTo: "2026-12-05" } }); }
          return target.commit(plan, work);
        };
      } });
      const service = new DocumentService(t.docs, new PostingEngine(gated));
      const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: t.acme, documentDate: "2026-12-10" },
        lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "TXAUS" }] }));
      const r = await service.approve(d.documentId, 1, o.ids.michael!);
      expect(codes(r)).toEqual(["TAX_NOT_REGISTERED", "TAX_NOT_REGISTERED"]);
      expect((await t.docs.taxEntriesFor(d.documentId))).toEqual([]);
    });

    it("refuses tax on a day no registration covers when the registration ends between the document's read and the engine's (round 2)", async () => {
      const o = await newOrg(db.pool);
      const t = await texas(o, db.pool);
      await t.register({ validFrom: "2026-12-01" });
      let cut = false;
      const gated = new Proxy(o.store, { get: (target, p) => {
        if (p !== "setup") { const v = Reflect.get(target, p); return typeof v === "function" ? v.bind(target) : v; }
        return async () => {
          if (!cut) { cut = true; await t.must({ type: "taxRegistration.update", registrationId: t.reg, changes: { validTo: "2026-12-05" } }); }
          return target.setup();
        };
      } });
      const service = new DocumentService(t.docs, new PostingEngine(gated));
      const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: t.acme, documentDate: "2026-12-10" },
        lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "TXAUS" }] }));
      expect(codes(await service.approve(d.documentId, 1, o.ids.michael!))).toEqual(["TAX_NOT_REGISTERED", "TAX_NOT_REGISTERED"]);
      expect(await t.docs.taxEntriesFor(d.documentId)).toEqual([]);
    });
  });

  // Its own database: it takes the schema back to before 0060 and runs 0060 again.
  describe("migration 0060 on a setup written before it", () => {
    it("registers each entity with each authority it posted tax for, on the basis its components said, reports a mixed basis, and nothing posted changes", async () => {
      const old = await scratchDatabase();
      try {
        const o = await newOrg(old.pool);
        await taxSetup(o);
        const ids = { tax: randomUUID(), pending: randomUUID(), use: randomUUID(), acme: randomUUID() };
        const must = async (command: SetupCommand) => {
          const r = await o.commands.execute({ key: `m-${randomUUID()}`, principalId: o.ids.michael!, command });
          if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`);
        };
        for (const [id, code] of [[ids.tax, "2200"], [ids.pending, "2201"], [ids.use, "2210"]] as const) {
          await must({ type: "account.create", account: { id, code, name: `Tax ${code}`, type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
        }
        await must({ type: "party.create", party: { id: ids.acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
        await must({ type: "taxAuthority.create", authority: { code: "Cash", name: "Cash", level: "state", currency: "USD" } });
        await must({ type: "taxAuthority.create", authority: { code: "Use", name: "Use", level: "state", currency: "USD" } });
        // State on the invoice in SALES and on payment in STATE_CASH; Cash only ever on payment; Use only self-assessed.
        await must({ type: "taxCode.create", code: "SALES", name: "State and City", kind: "taxable", components: [
          { id: "state", name: "State", authority: "State", accountId: ids.tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
          { id: "city", name: "City", authority: "City", accountId: ids.tax, rates: [{ from: "2026-01-01", rate: "0.02" }] }] });
        await must({ type: "taxCode.create", code: "STATE_CASH", name: "State, on payment", kind: "taxable", components: [
          { id: "state", name: "State", authority: "State", accountId: ids.tax, notYetDueAccountId: ids.pending, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
        await must({ type: "taxCode.create", code: "CASH", name: "Cash, on payment", kind: "taxable", components: [
          { id: "cash", name: "Cash", authority: "Cash", accountId: ids.tax, notYetDueAccountId: ids.pending, rates: [{ from: "2026-01-01", rate: "0.1" }] }] });
        await must({ type: "taxCode.create", code: "USE", name: "Use tax", kind: "self_assessed", components: [
          { id: "use", name: "Use", authority: "Use", accountId: ids.use, recoverable: "0", rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
        const docs = new PgDocumentStore(old.pool, o.orgId);
        const service = new DocumentService(docs, o.engine);
        const returns = new TaxReturnService(docs, o.engine);
        const sell = async (taxCode: string, date = "2026-12-03") => {
          const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: date },
            lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode }] }));
          return saved(await service.approve(d.documentId, 1, o.ids.michael!));
        };
        // Cash's tax fell due on payment: registered so, to post as it did then.
        await must({ type: "taxRegistration.create", registration: {
          id: randomUUID(), entityId: o.ids.us!, authority: "Cash", validFrom: "2020-01-01", filingFrequency: "monthly", dueOn: "payment", notYetDueAccountId: ids.pending } });
        await sell("SALES");
        await sell("CASH", "2026-12-02");
        // Use tax the US entity self-assessed, and returned the old way: which took a registration then too, so one is made
        // here, and dropped with the rest below; 0060 carries the pair over because the entity posted its tax (round 2).
        await must({ type: "taxRegistration.create", registration: {
          id: randomUUID(), entityId: o.ids.us!, authority: "Use", validFrom: "2020-01-01", filingFrequency: "monthly", dueOn: "invoice" } });
        const vendor = randomUUID(), ap = randomUUID();
        await must({ type: "account.create", account: { id: ap, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
        await must({ type: "party.create", party: { id: vendor, name: "Out-of-state vendor", roles: [{ role: "supplier", controlAccountId: ap, termsDays: 30 }] } });
        const bill = saved(await service.saveDraft({ kind: "invoice", direction: "purchase", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: vendor, documentDate: "2026-12-04" },
          lines: [{ accountId: o.ids.supplies!, description: "Parts", quantity: "1", unitPrice: "100.00", taxCode: "USE" }] }));
        saved(await service.approve(bill.documentId, 1, o.ids.michael!));
        const use = await returns.prepare({ entityId: o.ids.us!, authorities: ["Use"], from: "2026-12-01", to: "2026-12-10" });
        if (use.status !== "prepared") throw new Error(show(use));
        expect((await returns.file({ prepared: use, principalId: o.ids.michael!, filedOn: "2026-12-11" })).status).toBe("filed");
        const p = await returns.prepare({ entityId: o.ids.us!, authorities: ["State", "City"], from: "2026-12-01", to: "2026-12-10" });
        if (p.status !== "prepared") throw new Error(show(p));
        expect((await returns.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-11" })).status).toBe("filed");
        const journalsBefore = (await old.owner.query("select count(*)::int as n, string_agg(hash, ',' order by entity_id, sequence_no) as h from journal where org_id = $1", [o.orgId])).rows[0];
        const entriesBefore = (await old.owner.query("select count(*)::int as n from tax_entry where org_id = $1", [o.orgId])).rows[0];

        // The schema as it was before 0060, with the components as they were written then: each said whether its tax fell due on payment.
        const c = await old.owner.connect();
        try {
          await c.query("begin");
          await c.query("alter table tax_return drop constraint tax_return_registration_fk");
          await c.query("drop trigger tax_return_registration_guard on tax_return");
          await c.query("drop function tax_return_registration_guard()");
          await c.query("alter table tax_return drop column registration_id");
          await c.query("drop table tax_registration");
          await c.query("drop function tax_registration_guard()");
          await c.query("drop table tax_authority");
          await c.query("drop function tax_authority_guard()");
          await c.query(`update tax_code set components = (select jsonb_agg(case when e.x ? 'notYetDueAccountId' then e.x || '{"dueOn": "payment"}'::jsonb else e.x end order by e.i)
                                                             from jsonb_array_elements(components) with ordinality as e(x, i))
                          where org_id = $1 and code in ('STATE_CASH', 'CASH')`, [o.orgId]);
          await c.query("commit");
        } finally {
          c.release();
        }

        const notices: string[] = [];
        const m = await old.owner.connect();
        try {
          (m as unknown as { on(event: "notice", f: (n: { message?: string }) => void): void }).on("notice", (n) => notices.push(n.message ?? ""));
          await m.query(readFileSync(join(migrations, "0060_tax_registrations.sql"), "utf8"));
        } finally {
          m.release();
        }
        // State's components disagreed: it is carried over on the invoice basis, and the migration says so.
        expect(notices).toEqual([`0060: organization ${o.orgId}: State is carried over with its tax due on the invoice, though STATE_CASH said on payment; register it again on payment if that is right`]);

        // Every authority a component or entry names, by its code, with nothing yet known of its level, parent or currency.
        // (HMRC, which taxSetup made but no code or entry names, isn't one.)
        const s = await o.store.setup();
        expect(s.taxAuthorities()).toEqual(["Cash", "City", "State", "Use"].map((code) => ({ code, name: code, version: 1 })));
        // Each entity with each authority it posted sales or recovered purchase tax for, from its calendar's first day:
        // State on the invoice, as not all its components said payment. The UK entity posted none, so it has none.
        const regs = (entityId: string) => s.taxRegistrations(entityId).map((r) => [r.authority, r.validFrom, r.validTo, r.filingFrequency, r.dueOn, r.notYetDueAccountId]);
        // Use tax it only self-assessed counts too: it files a return for it (round 2).
        expect(regs(o.ids.us!)).toEqual([
          ["Cash", "2026-01-01", undefined, undefined, "payment", ids.pending],
          ["City", "2026-01-01", undefined, undefined, "invoice", undefined],
          ["State", "2026-01-01", undefined, undefined, "invoice", undefined],
          ["Use", "2026-01-01", undefined, undefined, "invoice", undefined],
        ]);
        expect(regs(o.ids.uk!)).toEqual([]);
        // So the next period's use-tax return can be prepared, the old way.
        expect((await returns.prepare({ entityId: o.ids.us!, authorities: ["Use"], from: "2026-12-11", to: "2026-12-31" })).status).toBe("prepared");
        // Components read without the flag, and keep their own not-yet-due accounts.
        expect(s.taxCode("CASH")!.components[0]).toEqual({ id: "cash", name: "Cash", authority: "Cash", accountId: ids.tax, notYetDueAccountId: ids.pending, rates: [{ from: "2026-01-01", rate: "0.1" }] });
        // Nothing posted changed, and the filed return stands, with no registration and the ID it had.
        expect((await old.owner.query("select count(*)::int as n, string_agg(hash, ',' order by entity_id, sequence_no) as h from journal where org_id = $1", [o.orgId])).rows[0]).toEqual(journalsBefore);
        expect((await old.owner.query("select count(*)::int as n from tax_entry where org_id = $1", [o.orgId])).rows[0]).toEqual(entriesBefore);
        expect((await docs.loadTaxReturn(p.id))!.registrationId).toBeUndefined();
        const again = await returns.prepare({ entityId: o.ids.us!, authorities: ["State", "City"], from: "2026-12-01", to: "2026-12-10" });
        expect(again.status === "prepared" && again.id).toBe(p.id);
        // It keeps posting: Cash's tax falls due on payment by its registration; State's now on the invoice, under either code.
        await sell("CASH");
        await sell("STATE_CASH");
        expect([await docs.accountBalance(o.ids.us!, ids.pending), await docs.accountBalance(o.ids.us!, ids.tax)]).toEqual([-20000n, -(8250n + 6250n)]);
        expect(checkInvariants(await o.store.reader())).toEqual([]);
        // An authority the entity never charged needs a registration first.
        const uk = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: ids.acme, documentDate: "2026-12-03" },
          lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "SALES" }] }));
        expect(codes(await service.approve(uk.documentId, 1, o.ids.michael!))).toEqual(["TAX_NOT_REGISTERED", "TAX_NOT_REGISTERED"]);
        // And its registrations are ordinary setup: one is ended, and a new one takes over from the next day.
        const cash = s.taxRegistrations(o.ids.us!).find((r) => r.authority === "Cash")!;
        const commands = new CommandEngine(o.store);
        expect((await commands.execute({ key: "end", principalId: o.ids.michael!, command: { type: "taxRegistration.update", registrationId: cash.id, changes: { validTo: "2025-12-31", filingFrequency: "monthly" } } })).status).toBe("done");
      } finally {
        await old.drop();
      }
    }, BUILD_TIMEOUT);
  });
}
