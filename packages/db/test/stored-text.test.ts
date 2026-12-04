// Text already stored is never refused again, on Postgres (review of #115;
// LED-2, LED-12). Rows are made "as before the rule for new text" with the
// owner role, as the 0024 and #108 tests make old rows: a C1 control or a
// noncharacter, which Postgres keeps. They can still be reversed, voided,
// corrected, filed and remitted, and a party's stored name still goes on its
// journals. The memory store's twin: packages/documents/test/stored-text.test.ts.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { SetupCommand } from "@flexy/ledger";
import { DocumentService, TaxReturnService, type DocumentResult } from "@flexy/documents";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

const C1 = "\u0085", NONCHARACTER = "\ufffe";

function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(JSON.stringify(r)); return r; }

if (!DATABASE_URL) {
  describe("Stored text on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  /** Changes rows as the owner, with the append-only triggers off: rows as they were saved before the rule. */
  async function asBefore(sql: string, params: unknown[]) {
    const c = await db.owner.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      const { rowCount } = await c.query(sql, params);
      await c.query("commit");
      return rowCount;
    } finally {
      c.release();
    }
  }

  async function world(o: Org) {
    let n = 0;
    const run = async (command: SetupCommand) => {
      const r = await o.commands.execute({ key: `stored-${n++}`, principalId: o.ids.michael!, command });
      if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
    };
    const tax = randomUUID(), ap = randomUUID(), transit = randomUUID(), acme = randomUUID(), state = randomUUID();
    await run({ type: "account.create", account: { id: tax, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    await run({ type: "account.create", account: { id: ap, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
    await run({ type: "account.create", account: { id: transit, code: "1050", name: "Payments in transit", type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payments_in_transit" } });
    await run({ type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
    await run({ type: "party.create", party: { id: state, name: "State Department of Revenue", roles: [{ role: "supplier", controlAccountId: ap, termsDays: 20 }] } });
    await run({ type: "taxCode.create", code: "SALES", name: "State sales tax", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
    const docs = new PgDocumentStore(db.pool, o.orgId);
    const service = new DocumentService(docs, o.engine);
    const returns = new TaxReturnService(docs, o.engine);
    const sell = async (amount: string) => {
      const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: acme, documentDate: "2026-12-03" },
        lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: amount, taxCode: "SALES" }] }));
      return saved(await service.approve(d.documentId, 1, o.ids.michael!));
    };
    /** Gives a document's stored tax entries an authority that only text saved before the rule could hold. */
    const authorityOf = (documentId: string, authority: string) =>
      asBefore("update tax_entry set authority = $3 where org_id = $1 and document_id = $2 and authority is not null", [o.orgId, documentId, authority]);
    return { acme, state, transit, docs, service, returns, sell, authorityOf };
  }

  describe("Text already stored is never refused again, on Postgres (review of #115)", () => {
    it("reverses a journal whose stored source ID holds a C1 control and a noncharacter", async () => {
      const o = await newOrg(db.pool);
      const r = await o.engine.submit({ mode: "post", key: "old", principalId: o.ids.michael!, source: { type: "manual_journal", id: "batch-7" }, journals: [{
        entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [
          { accountId: o.ids.cash!, amount: 1000n, currency: "USD" }, { accountId: o.ids.software!, amount: -1000n, currency: "USD" }] }] });
      if (r.status !== "posted") throw new Error(JSON.stringify(r));
      const id = r.journalIds[0]!;
      expect(await asBefore("update journal set source_id = $2 where id = $1", [id, `batch${C1}7${NONCHARACTER}`])).toBe(1);
      const back = await o.engine.reverse({ journalId: id, key: "reverse", principalId: o.ids.michael! });
      if (back.status !== "posted") throw new Error(JSON.stringify(back));
      expect((await o.store.loadJournal(back.journalIds[0]!))!.source).toEqual({ type: "manual_journal", id: `batch${C1}7${NONCHARACTER}` });
    });

    it("voids and corrects invoices whose stored tax entries name an authority with a C1 control", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o);
      const a = await w.sell("100.00");
      const b = await w.sell("200.00");
      expect(await w.authorityOf(a.documentId, `State${C1}`)).toBe(1);
      expect(await w.authorityOf(b.documentId, `State${C1}`)).toBe(1);
      saved(await w.service.void(a.documentId, 1, o.ids.michael!));
      const v = (await w.docs.loadVersion(b.documentId, 1))!;
      saved(await w.service.correct({ documentId: b.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { ...v.header },
        lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: "150.00", taxCode: "SALES" }] }));
      expect((await w.docs.taxEntriesFor(a.documentId)).map((e) => e.authority)).toEqual([`State${C1}`, `State${C1}`]);
    });

    it("files a return built from those entries, and remits one whose stored reference holds a noncharacter, through payments in transit", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o);
      const inv = await w.sell("100.00");
      expect(await w.authorityOf(inv.documentId, `State${C1}`)).toBe(1);
      const p = await w.returns.prepare({ entityId: o.ids.us!, authorities: [`State${C1}`], from: "2026-12-01", to: "2026-12-31" });
      if (p.status !== "prepared") throw new Error(JSON.stringify(p));
      expect(p.amountDue).toBe(625n);
      const filed = await w.returns.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-31", reference: "ST-1" });
      if (filed.status !== "filed") throw new Error(JSON.stringify(filed));
      expect(await asBefore("update tax_return set reference = $2 where id = $1", [p.id, `ST${NONCHARACTER}1`])).toBe(1);
      const r = await w.returns.remit({ key: "remit", principalId: o.ids.michael!, returnId: p.id, date: "2026-12-31", viaAccountId: w.transit, partyId: w.state });
      if (r.status !== "posted") throw new Error(JSON.stringify(r));
      expect((await w.docs.loadTaxReturn(p.id))!.status).toBe("paid");
    });

    it("approves an invoice for a party whose stored name holds a C1 control, and puts the name on the journal as stored", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o);
      expect(await asBefore("update party set name = $2 where id = $1", [w.acme, `Acme${C1}`])).toBe(1);
      const inv = await w.sell("100.00");
      const journal = (await w.docs.loadJournal(inv.record.journalIds[0]!))!;
      const { rows } = await db.owner.query("select body from journal_text where org_id = $1 and digest = $2", [o.orgId, journal.descriptionDigest]);
      expect(rows.map((t) => t.body)).toEqual([`Sales invoice · Acme${C1}`]);
    });
  });
}
