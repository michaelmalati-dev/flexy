// Tax return follow-ups on Postgres (#102, LED-16, DOC-8, AI-4): a base box
// counts a base once when a component on the invoice and one due on payment
// both fill it; a row from before base groups (0017) on a document with a
// negative line takes its own journal's rate; an agent's filing that reports
// an entry that doesn't exist goes back to the agent.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { SetupCommand } from "@flexy/ledger";
import { DocumentService, PaymentService, TaxReturnService } from "@flexy/documents";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

if (!DATABASE_URL) {
  describe("Tax return boxes and old rows on Postgres (#102)", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  /** A customer, a tax account, a not-yet-due account and the services, for one organization. */
  async function world(o: Org) {
    let n = 0;
    const run = async (command: SetupCommand) => {
      const r = await o.commands.execute({ key: `tax-${n++}`, principalId: o.ids.michael!, command });
      if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
    };
    const tax = randomUUID(), pending = randomUUID(), acme = randomUUID();
    for (const [id, code, name] of [[tax, "2200", "Sales tax payable"], [pending, "2201", "Sales tax not yet due"]] as const) {
      await run({ type: "account.create", account: { id, code, name, type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    }
    await run({ type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
    const docs = new PgDocumentStore(db.pool, o.orgId);
    const service = new DocumentService(docs, o.engine);
    const payments = new PaymentService(docs, o.engine);
    const returns = new TaxReturnService(docs, o.engine);
    const sell = async (entityId: string, date: string, currency: string, lines: { unitPrice: string; quantity?: string; taxCode: string }[]) => {
      const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId, partyId: acme, documentDate: date, currency },
        lines: lines.map((l) => ({ accountId: o.ids.software!, description: "Goods", quantity: l.quantity ?? "1", unitPrice: l.unitPrice, taxCode: l.taxCode })) });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      const a = await service.approve(d.documentId, 1, o.ids.michael!);
      if (a.status !== "saved") throw new Error(JSON.stringify(a));
      return d.documentId;
    };
    const pay = async (key: string, documentId: string, date: string, amount: string) => {
      const item = (await docs.openItemsFor(documentId))[0]!.item.id;
      const r = await payments.record({ key, principalId: o.ids.michael!, entityId: o.ids.us!, partyId: acme, role: "customer", direction: "in", date, currency: "USD", amount,
        via: { accountId: o.ids.cash! }, applications: [{ itemId: item, amount }] });
      if (r.status !== "posted") throw new Error(JSON.stringify(r));
    };
    const prep = async (entityId: string, authorities: string[], from: string, to: string) => {
      const p = await returns.prepare({ entityId, authorities, from, to });
      if (p.status !== "prepared") throw new Error(JSON.stringify(p));
      return p;
    };
    const file = async (p: Awaited<ReturnType<typeof prep>>) => {
      const r = await returns.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-31" });
      if (r.status !== "filed") throw new Error(JSON.stringify(r));
      return r.taxReturn;
    };
    return { run, tax, pending, docs, service, sell, pay, prep, file };
  }

  /** The split code and the shared-box code of the tests below. */
  async function boxCodes(w: Awaited<ReturnType<typeof world>>) {
    await w.run({ type: "taxCode.create", code: "SPLITBOX", name: "State in two parts, City on payment", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: w.tax, rates: [{ from: "2026-01-01", rate: "0.05" }], boxes: { base: "1" } },
      { id: "state2", name: "State, on payment", authority: "State", accountId: w.tax, dueOn: "payment", notYetDueAccountId: w.pending, rates: [{ from: "2026-01-01", rate: "0.05" }], boxes: { base: "1" } },
      { id: "city", name: "City", authority: "City", accountId: w.tax, dueOn: "payment", notYetDueAccountId: w.pending, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "2" } },
    ] });
    await w.run({ type: "taxCode.create", code: "SHAREDBOX", name: "State on invoice, City on payment, one base box", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: w.tax, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "3" } },
      { id: "city", name: "City", authority: "City", accountId: w.tax, dueOn: "payment", notYetDueAccountId: w.pending, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "3" } },
    ] });
  }

  describe("Tax return boxes and old rows on Postgres (#102)", () => {
    it("counts a base once in a box that a component on the invoice and one due on payment both fill, and once in a box two authorities share", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o);
      await w.run({ type: "taxCode.create", code: "SPLITBOX", name: "State in two parts, City on payment", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: w.tax, rates: [{ from: "2026-01-01", rate: "0.05" }], boxes: { base: "1" } },
        { id: "state2", name: "State, on payment", authority: "State", accountId: w.tax, dueOn: "payment", notYetDueAccountId: w.pending, rates: [{ from: "2026-01-01", rate: "0.05" }], boxes: { base: "1" } },
        { id: "city", name: "City", authority: "City", accountId: w.tax, dueOn: "payment", notYetDueAccountId: w.pending, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "2" } },
      ] });
      await w.run({ type: "taxCode.create", code: "SHAREDBOX", name: "State on invoice, City on payment, one base box", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: w.tax, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "3" } },
        { id: "city", name: "City", authority: "City", accountId: w.tax, dueOn: "payment", notYetDueAccountId: w.pending, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "3" } },
      ] });
      const split = await w.sell(o.ids.us!, "2026-12-02", "USD", [{ unitPrice: "1000.00", taxCode: "SPLITBOX" }]); // 1,200.00 with tax
      await w.pay("p1", split, "2026-12-05", "600.00");
      await w.pay("p2", split, "2026-12-08", "600.00");
      const state = await w.prep(o.ids.us!, ["State"], "2026-12-01", "2026-12-10");
      expect([state.figures["sales.base.taxable"], state.figures["box.1"], state.figures["box.2"]]).toEqual(["100000", "100000", undefined]);
      const both = await w.prep(o.ids.us!, ["State", "City"], "2026-12-01", "2026-12-10");
      expect([both.figures["box.1"], both.figures["box.2"]]).toEqual(["100000", "100000"]);
      const shared = await w.sell(o.ids.us!, "2026-12-12", "USD", [{ unitPrice: "1000.00", taxCode: "SHAREDBOX" }]);
      await w.pay("p3", shared, "2026-12-15", "1200.00");
      expect((await w.prep(o.ids.us!, ["State", "City"], "2026-12-11", "2026-12-20")).figures["box.3"]).toBe("100000");
      expect((await w.prep(o.ids.us!, ["City"], "2026-12-11", "2026-12-20")).figures["box.3"]).toBe("100000");
    });

    it("across filed returns: State's box doesn't take the base again, a combined return's filed box isn't filled twice, and City's shared box gets its base", async () => {
      // State's invoice filed on State's own return; the payment lands on a combined return.
      let o = await newOrg(db.pool);
      let w = await world(o);
      await boxCodes(w);
      const split = await w.sell(o.ids.us!, "2026-12-02", "USD", [{ unitPrice: "1000.00", taxCode: "SPLITBOX" }]);
      const state = await w.file(await w.prep(o.ids.us!, ["State"], "2026-12-01", "2026-12-10"));
      await w.pay("p1", split, "2026-12-15", "1200.00");
      const both = await w.prep(o.ids.us!, ["State", "City"], "2026-12-11", "2026-12-20");
      expect([state.figures["box.1"], both.figures["box.1"], both.figures["box.2"]]).toEqual(["100000", undefined, "100000"]);
      expect((await w.docs.loadTaxReturn(state.id))!.figures).toEqual(state.figures);
      // The invoice filed on a combined return; the payment lands on the next one.
      o = await newOrg(db.pool);
      w = await world(o);
      await boxCodes(w);
      const again = await w.sell(o.ids.us!, "2026-12-02", "USD", [{ unitPrice: "1000.00", taxCode: "SPLITBOX" }]);
      const first = await w.file(await w.prep(o.ids.us!, ["State", "City"], "2026-12-01", "2026-12-10"));
      await w.pay("p1", again, "2026-12-15", "1200.00");
      const next = await w.prep(o.ids.us!, ["State", "City"], "2026-12-11", "2026-12-20");
      expect([first.figures["box.1"], next.figures["box.1"], next.figures["box.2"]]).toEqual(["100000", undefined, "100000"]);
      expect((await w.docs.loadTaxReturn(first.id))!.figures).toEqual(first.figures);
      // State's invoice filed on State's own return, with a box City shares: City's payment gives City the base, once.
      o = await newOrg(db.pool);
      w = await world(o);
      await boxCodes(w);
      const shared = await w.sell(o.ids.us!, "2026-12-02", "USD", [{ unitPrice: "1000.00", taxCode: "SHAREDBOX" }]);
      const own = await w.file(await w.prep(o.ids.us!, ["State"], "2026-12-01", "2026-12-10"));
      await w.pay("p1", shared, "2026-12-15", "1200.00");
      expect([own.figures["box.3"], (await w.prep(o.ids.us!, ["State", "City"], "2026-12-11", "2026-12-20")).figures["box.3"]]).toEqual(["100000", "100000"]);
    });

    it("works out a row from before base groups at its own journal's rate when the corrected document has a negative line", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o);
      await w.run({ type: "taxCode.create", code: "ZERO", name: "Zero-rated", kind: "zero_rated" });
      // 500.00 less 100.00 on Dec 2 (0.8350), moved to Dec 15 (0.8333): 334.00 on, 334.00 off, 333.32 on.
      const lines = [{ unitPrice: "500.00", taxCode: "ZERO" }, { unitPrice: "100.00", quantity: "-1", taxCode: "ZERO" }];
      const id = await w.sell(o.ids.uk!, "2026-12-02", "EUR", lines);
      const v = (await w.docs.loadVersion(id, 1))!;
      const fixed = await w.service.correct({ documentId: id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!,
        header: { ...v.header, documentDate: "2026-12-15" }, lines: v.lines.map((l) => ({ accountId: l.accountId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxCode: l.taxCode })) });
      expect(fixed.status).toBe("saved");
      const figures = async () => (await w.prep(o.ids.uk!, ["HMRC"], "2026-12-01", "2026-12-31")).figures;
      const fresh = await figures();
      expect(fresh["sales.base.zero_rated"]).toBe("33332");
      // Make them rows from before 0017 and 0024: no base group and no functional base. Only the migration's own role can.
      const c = await db.owner.connect();
      try {
        await c.query("begin");
        await c.query("alter table tax_entry drop constraint tax_entry_functional_base_stated");
        await c.query("set local session_replication_role = replica");
        const { rowCount } = await c.query("update tax_entry set base_group = null, functional_base = null where org_id = $1", [o.orgId]);
        expect(rowCount).toBe(3);
        await c.query("set local session_replication_role = origin");
        await c.query("alter table tax_entry add constraint tax_entry_functional_base_stated check (functional_base is not null) not valid");
        await c.query("commit");
      } finally {
        c.release();
      }
      expect(await figures()).toEqual(fresh); // 333.32, not 334.00
    });

    it("returns an agent's filing that reports an entry that doesn't exist (AI-4)", async () => {
      const o = await newOrg(db.pool);
      const r = await o.engine.submit({
        mode: "post", key: "unknown-entry", principalId: o.ids.bot!, source: { type: "tax.return.file" }, journals: [],
        taxReturn: { action: "file", taxReturn: { id: randomUUID(), entityId: o.ids.us!, authorities: ["State"], from: "2026-12-01", to: "2026-12-31",
          status: "filed", entryIds: [], reportedEntryIds: [randomUUID()], amountDue: 0n, figures: {}, filedBy: o.ids.bot!, filedOn: "2026-12-31" } },
      });
      if (r.status !== "proposed") throw new Error(JSON.stringify(r));
      const approved = await o.engine.approve(r.proposalId, o.ids.controller!);
      expect(approved.status === "refused" && approved.errors.map((e) => e.code)).toEqual(["TAX_ENTRY_UNKNOWN"]);
      expect((await db.owner.query("select status from proposal where id = $1", [r.proposalId])).rows[0]!.status).toBe("returned");
    });
  });
}
