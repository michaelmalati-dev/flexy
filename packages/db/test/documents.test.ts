// M2 slice 1 on Postgres: parties and items round-trip, drafts keep every
// version, a concurrent save loses cleanly, and numbers stay gapless.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, verifyChains, type PostingRequest, type SetupCommand } from "@flexy/ledger";
import { DocumentService, PaymentService, TaxReturnService } from "@flexy/documents";
import { PgDocumentStore, allocateNumber } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, taxSetup, type Org } from "./support";

let ids: Record<"ap" | "acme" | "paperco" | "consult" | "widget", string>;

/** Gives the org a payables account, two parties and two items, with IDs of its own. */
async function withParties(o: Org) {
  ids = { ap: randomUUID(), acme: randomUUID(), paperco: randomUUID(), consult: randomUUID(), widget: randomUUID() };
  let n = 0;
  const run = async (command: SetupCommand) => {
    const r = await o.commands.execute({ key: `docs-${n++}`, principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await run({ type: "account.create", account: { id: ids.ap, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
  await run({ type: "party.create", party: { id: ids.acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30, defaultDimensions: { [o.ids.dept!]: o.ids.sales! } }] } });
  await run({ type: "party.create", party: { id: ids.paperco, name: "PaperCo", taxId: "12-3456789", roles: [{ role: "supplier", controlAccountId: ids.ap, termsDays: 15, defaultAccountId: o.ids.supplies! }] } });
  await run({ type: "item.create", item: { id: ids.consult, code: "CONSULT", name: "Consulting hour", unit: "hour", salePrice: "125.00", currency: "USD", incomeAccountId: o.ids.software!, tracked: false } });
  await run({ type: "item.create", item: { id: ids.widget, code: "WIDGET", name: "Widget", unit: "each", salePrice: "0.125", currency: "USD", incomeAccountId: o.ids.software!, tracked: true } });
}

/** A Postgres store where a twin request commits just before this request's next read (LED-12). */
class RacyPgStore extends PgDocumentStore {
  before: { openItems?: (() => Promise<unknown>) | undefined; loadDocument?: (() => Promise<unknown>) | undefined } = {};
  private async fire(name: "openItems" | "loadDocument"): Promise<void> {
    const f = this.before[name];
    this.before[name] = undefined;
    if (f) await f();
  }
  override async openItems(...args: Parameters<PgDocumentStore["openItems"]>): ReturnType<PgDocumentStore["openItems"]> {
    await this.fire("openItems");
    return super.openItems(...args);
  }
  override async loadDocument(...args: Parameters<PgDocumentStore["loadDocument"]>): ReturnType<PgDocumentStore["loadDocument"]> {
    await this.fire("loadDocument");
    return super.loadDocument(...args);
  }
}

/** A Postgres store where a twin request commits just before this one reads the entity's tax entries (#92). */
class RacyTaxStore extends PgDocumentStore {
  before: (() => Promise<unknown>) | undefined = undefined;
  override async taxEntriesForEntity(...args: Parameters<PgDocumentStore["taxEntriesForEntity"]>): ReturnType<PgDocumentStore["taxEntriesForEntity"]> {
    const f = this.before;
    this.before = undefined;
    if (f) await f();
    return super.taxEntriesForEntity(...args);
  }
}

/** A Postgres document store that runs `before` once, just before the next save writes: another person's action landing mid-save. */
class RacyStore extends PgDocumentStore {
  before: (() => Promise<unknown>) | undefined = undefined;
  override async saveVersion(...args: Parameters<PgDocumentStore["saveVersion"]>): Promise<void> {
    const f = this.before;
    this.before = undefined;
    if (f) await f();
    return super.saveVersion(...args);
  }
}

if (!DATABASE_URL) {
  describe("Documents on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Documents on Postgres", () => {
    it("round-trips parties and items exactly", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const s = await o.store.setup();
      expect(s.party(ids.acme)!.roles[0]).toMatchObject({ role: "customer", termsDays: 30, defaultDimensions: { [o.ids.dept!]: o.ids.sales! } });
      expect(s.party(ids.paperco)).toMatchObject({ taxId: "12-3456789", archived: false, version: 1 });
      expect(s.item(ids.widget)!.salePrice).toBe("0.125");
      expect(s.item(ids.consult)!.salePrice).toBe("125.00");
    });

    it("saves drafts with defaults, keeps every version, and posts nothing", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const header = { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-03" };
      const v1 = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header, lines: [{ itemId: ids.consult, quantity: "3" }, { itemId: ids.widget, quantity: "2.5" }] });
      if (v1.status !== "saved") throw new Error(JSON.stringify(v1));
      const stored = (await docs.loadVersion(v1.documentId, 1))!;
      expect(stored.lines.map((l) => l.amount)).toEqual([37500n, 31n]);
      expect(stored.lines[0]!.sources).toMatchObject({ accountId: "item", unitPrice: "item", [`dimensions.${o.ids.dept}`]: "party" });
      expect(stored.header.dueDate).toBe("2027-01-02");
      expect((await docs.loadDocument(v1.documentId))).toMatchObject({ status: "draft", currentVersion: 1, number: undefined });

      const edit = (qty: string) => service.saveDraft({ documentId: v1.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!, header, lines: [{ itemId: ids.consult, quantity: qty }] });
      const [a, b] = await Promise.all([edit("4"), edit("5")]);
      expect([a.status, b.status].sort()).toEqual(["refused", "saved"]);
      expect((await docs.loadDocument(v1.documentId))!.currentVersion).toBe(2);
      expect((await docs.loadVersion(v1.documentId, 1))!.subtotal).toBe(37531n);

      const { rows } = await db.owner.query("select count(*)::int as n from journal where org_id = $1", [o.orgId]);
      expect(rows[0]!.n).toBe(0);
    });

    it("never changes a version or removes a document, even at the database", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const d = await service.saveDraft({ kind: "invoice", direction: "purchase", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.paperco, documentDate: "2026-12-03" }, lines: [{ description: "Paper", quantity: "1", unitPrice: "20" }] });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      expect((await service.deleteDraft(d.documentId, 1)).status).toBe("saved");
      for (const sql of ["update document_version set subtotal = 1 where document_id = $1", "delete from document where id = $1"]) {
        let error = "";
        try { await db.owner.query(sql, [d.documentId]); } catch (e) { error = (e as Error).message; }
        expect(error).toMatch(/APPEND_ONLY/);
      }
      expect((await docs.loadVersion(d.documentId, 1))!.subtotal).toBe(2000n);
    });

    it("refuses an ID another organization uses, and leaves that organization's row alone", async () => {
      const a = await newOrg(db.pool);
      await withParties(a);
      const b = await newOrg(db.pool);
      const r = await b.commands.execute({ key: "steal", principalId: b.ids.michael!, command: { type: "party.create", party: {
        id: ids.acme, name: "Not Acme", roles: [{ role: "customer", controlAccountId: b.ids.receivables!, termsDays: 7 }] } } });
      expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["ID_IN_USE"]);
      const { rows } = await db.owner.query("select org_id, name from party where id = $1", [ids.acme]);
      expect(rows).toEqual([{ org_id: a.orgId, name: "Acme Corp" }]);
      const audit = await db.owner.query("select count(*)::int as n from audit_log where org_id = $1 and request_key = 'steal'", [b.orgId]);
      expect(audit.rows[0]!.n).toBe(0);
    });

    it("approves in one commit: journal, number and open item together; once under concurrency", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const header = { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-03" };
      const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header, lines: [{ itemId: ids.consult, quantity: "3" }] });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));

      const [a, b] = await Promise.all([service.approve(d.documentId, 1, o.ids.michael!), service.approve(d.documentId, 1, o.ids.michael!)]);
      expect([a, b].map((r) => (r.status === "saved" ? r.record.number : r.status))).toEqual(["INV-000001", "INV-000001"]);
      const record = (await docs.loadDocument(d.documentId))!;
      expect(record).toMatchObject({ status: "approved", number: "INV-000001", eventCount: 1 });
      const j = (await docs.loadJournal(record.journalIds[0]!))!;
      expect(j.lines.map((l) => [l.accountId, l.functionalAmount, l.subledgerKind ?? null])).toEqual([
        [o.ids.receivables, 37500n, "receivables"], [o.ids.software, -37500n, null],
      ]);
      expect((await service.settlementState(d.documentId))!.items.map((i) => [i.original, i.open])).toEqual([[37500n, 37500n]]);

      const u = await service.unapprove(d.documentId, 1, o.ids.michael!);
      expect(u.status === "saved" && u.record).toMatchObject({ status: "draft", number: "INV-000001", eventCount: 2 });
      expect((await docs.openItemsFor(d.documentId)).map((i) => i.open)).toEqual([0n]);
      const again = await service.approve(d.documentId, 1, o.ids.michael!);
      expect(again.status === "saved" && again.record.number).toBe("INV-000001");
      const next = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header, lines: [{ itemId: ids.consult, quantity: "1" }] });
      const n2 = next.status === "saved" ? await service.approve(next.documentId, 1, o.ids.michael!) : next;
      expect(n2.status === "saved" && n2.record.number).toBe("INV-000002");

      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
      const { rows } = await db.owner.query(
        `select sum(l.functional_amount)::text as ledger,
                (select sum(x.functional_amount)::text from journal_line x where x.org_id = $1 and x.subledger_record_id is not null) as items
           from journal_line l where l.org_id = $1 and l.account_id = $2`, [o.orgId, o.ids.receivables]);
      expect(rows[0]).toEqual({ ledger: "50000", items: "50000" });
    });

    it("answers a retry whose twin committed between its reads with the twin's result, for a payment and an approval", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const docs = new RacyPgStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const me = o.ids.michael!;
      const bill = await service.saveDraft({ kind: "invoice", direction: "purchase", principalId: me, header: { entityId: o.ids.us!, partyId: ids.paperco, documentDate: "2026-12-03" }, lines: [{ accountId: o.ids.supplies!, description: "Paper", quantity: "1", unitPrice: "300.00" }] });
      if (bill.status !== "saved") throw new Error(JSON.stringify(bill));

      let first: unknown;
      docs.before.loadDocument = async () => { first = await service.approve(bill.documentId, 1, me); };
      const again = await service.approve(bill.documentId, 1, me);
      expect([again.status, again.status === "saved" && again.record.number]).toEqual(["saved", "BILL-000001"]);
      expect(again.status === "saved" && first !== undefined && (first as typeof again).status === "saved" && again.record.journalIds).toEqual((first as Extract<typeof again, { status: "saved" }>).record.journalIds);

      const billItem = (await docs.openItemsFor(bill.documentId))[0]!.item.id;
      // A second bill, so the payment records two settlements: a replay lists them in the original order.
      const bill2 = await service.saveDraft({ kind: "invoice", direction: "purchase", principalId: me, header: { entityId: o.ids.us!, partyId: ids.paperco, documentDate: "2026-12-03" }, lines: [{ accountId: o.ids.supplies!, description: "Ink", quantity: "1", unitPrice: "100.00" }] });
      if (bill2.status !== "saved") throw new Error(JSON.stringify(bill2));
      expect((await service.approve(bill2.documentId, 1, me)).status).toBe("saved");
      const bill2Item = (await docs.openItemsFor(bill2.documentId))[0]!.item.id;
      const pay = { key: "pay", principalId: me, entityId: o.ids.us!, partyId: ids.paperco, role: "supplier" as const, direction: "out" as const,
        date: "2026-12-10", currency: "USD", amount: "400.00", via: { accountId: o.ids.cash! }, applications: [{ itemId: billItem, amount: "300.00" }, { itemId: bill2Item, amount: "100.00" }] };
      let twin: unknown;
      docs.before.openItems = async () => { twin = await payments.record(pay); };
      const retry = await payments.record(pay);
      expect(retry).toEqual(twin);
      expect(retry.status).toBe("posted");
      expect(await payments.record(pay)).toEqual(twin);
      expect((await payments.record({ ...pay, amount: "-1" })).status).toBe("refused");
      expect((await docs.settlementsFor(billItem)).length).toBe(1);
    });

    it("keeps an approval or a void that lands while a draft save or a words-only correction is being written", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const docs = new RacyStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const me = o.ids.michael!;
      const header = { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-03" };
      const lines = (q: string) => [{ itemId: ids.consult, quantity: q }];
      const stale = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code) : r.status);

      const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: me, header, lines: lines("3") });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      docs.before = () => service.approve(d.documentId, 1, me);
      expect(stale(await service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: me, header, lines: lines("4") }))).toEqual(["VERSION_STALE"]);
      expect(await docs.loadDocument(d.documentId)).toMatchObject({ status: "approved", number: "INV-000001", currentVersion: 1, eventCount: 1 });

      // A words-only correction is an engine commit: the void lands inside it, before it takes its locks.
      const commit = o.store.commit.bind(o.store);
      let raced = false;
      o.store.commit = async (plan, work) => {
        if (!raced) { raced = true; expect((await service.void(d.documentId, 1, me)).status).toBe("saved"); }
        return commit(plan, work);
      };
      expect(stale(await service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: me, header: { ...header, memo: "Per call" }, lines: lines("3") }))).toEqual(["VERSION_STALE"]);
      expect(await docs.loadDocument(d.documentId)).toMatchObject({ status: "voided", number: "INV-000001", currentVersion: 1, eventCount: 2 });
      const { rows } = await db.owner.query("select count(*)::int as n from document_version where org_id = $1 and document_id = $2", [o.orgId, d.documentId]);
      expect(rows[0]!.n).toBe(1);
    });

    it("posts worked example 3 on Postgres: a euro bill paid from sterling, the loss on the bill's item, the bank's rate", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const fx = o.ids.fx!, transit = randomUUID();
      for (const [id, code, name, extra] of [[transit, "1050", "Payments in transit", { controlSubledger: "payments_in_transit" }]] as const) {
        const r = await o.commands.execute({ key: `acct-${code}`, principalId: o.ids.michael!, command: { type: "account.create", account: { id, code, name, type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } } });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      }
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const bill = await service.saveDraft({ kind: "invoice", direction: "purchase", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: ids.paperco, documentDate: "2026-12-03", currency: "EUR" }, lines: [{ accountId: o.ids.supplies!, description: "Paper", quantity: "1", unitPrice: "1200.00" }] });
      if (bill.status !== "saved") throw new Error(JSON.stringify(bill));
      expect((await service.approve(bill.documentId, 1, o.ids.michael!)).status).toBe("saved");
      const billItem = (await docs.openItemsFor(bill.documentId))[0]!.item.id;

      const pay = { key: "eur-pay", principalId: o.ids.michael!, entityId: o.ids.uk!, partyId: ids.paperco, role: "supplier" as const, direction: "out" as const,
        date: "2026-12-10", currency: "EUR", amount: "1200.00", via: { accountId: transit, amount: "1020.00" }, applications: [{ itemId: billItem, amount: "1200.00" }] };
      const [p1, p2] = await Promise.all([payments.record(pay), payments.record(pay)]);
      if (p1.status !== "posted" || p2.status !== "posted") throw new Error(JSON.stringify([p1.status, p2.status]));
      const lines = async (ids: readonly string[]) => Promise.all(ids.map(async (id) => (await docs.loadJournal(id))!.lines.map((l) => [l.accountId, l.functionalAmount])));
      expect(await lines(p1.journalIds)).toEqual([[[ids.ap, 102000n], [transit, -102000n]], [[fx, 1800n], [ids.ap, -1800n]]]);
      expect((await service.settlementState(bill.documentId))!.state).toBe("paid");

      const transitItem = p1.itemIds.find((id) => id !== p1.itemIds[0])!;
      const cleared = await payments.clear({ key: "bank", principalId: o.ids.michael!, itemId: transitItem, bankAccountId: o.ids.cash!, bankAmount: "1021.50", date: "2026-12-12" });
      if (cleared.status !== "posted") throw new Error(JSON.stringify(cleared));
      expect(await lines(cleared.journalIds)).toEqual([[[transit, 102000n], [fx, 150n], [o.ids.cash, -102150n]]]);

      // Released, the bill reopens and the loss reverses; a second release is refused.
      const settlementId = p1.settlementIds[0]!;
      expect((await payments.release({ key: "undo", principalId: o.ids.michael!, settlementId, date: "2026-12-14" })).status).toBe("posted");
      expect((await payments.release({ key: "undo-2", principalId: o.ids.michael!, settlementId, date: "2026-12-14" })).status).toBe("refused");
      expect((await service.settlementState(bill.documentId))!.state).toBe("unpaid");
      expect((await docs.settlementsFor(billItem)).map((x) => x.amount)).toEqual([120000n, -120000n]);

      // From the stored rows alone: chains hold, every control account equals its items' open value.
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
      const { rows } = await db.owner.query(
        `select a.id, coalesce(sum(l.functional_amount), 0)::text as ledger,
                (select coalesce(sum(x.fn), 0)::text from (
                   select l2.functional_amount as fn from journal_line l2 where l2.org_id = $1 and l2.account_id = a.id and l2.subledger_record_id is not null
                   union all select -s.functional_amount from settlement s join open_item i on i.id = s.debit_item_id where s.org_id = $1 and i.control_account_id = a.id
                   union all select s.functional_amount from settlement s join open_item i on i.id = s.credit_item_id where s.org_id = $1 and i.control_account_id = a.id) x) as items
           from account a left join journal_line l on l.account_id = a.id and l.org_id = $1
          where a.org_id = $1 and a.control_subledger is not null group by a.id`, [o.orgId]);
      for (const r of rows) expect(r.ledger).toBe(r.items);
      for (const sql of ["update settlement set amount = 1", "delete from settlement"]) {
        let error = "";
        try { await db.owner.query(`${sql} where org_id = $1`, [o.orgId]); } catch (e) { error = (e as Error).message; }
        expect(error).toMatch(/APPEND_ONLY/);
      }
    });

    it("posts worked example 5 on Postgres: the version, reversal, replacement and released excess commit together", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const header = { entityId: o.ids.us!, partyId: ids.paperco, documentDate: "2026-12-03" };
      const lines = [{ accountId: o.ids.supplies!, description: "Repairs", quantity: "1", unitPrice: "1000.00" }];
      const d = await service.saveDraft({ kind: "invoice", direction: "purchase", principalId: o.ids.michael!, header, lines });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
      const item = (await docs.openItemsFor(d.documentId))[0]!.item.id;
      const pay = await payments.record({ key: "pay", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: ids.paperco, role: "supplier", direction: "out",
        date: "2026-12-05", currency: "USD", amount: "1000.00", via: { accountId: o.ids.cash! }, applications: [{ itemId: item, amount: "1000.00" }] });
      if (pay.status !== "posted") throw new Error(JSON.stringify(pay));

      const change = { documentId: d.documentId, expectedVersion: 1, kind: "invoice" as const, direction: "purchase" as const, principalId: o.ids.michael!, header,
        lines: [{ ...lines[0]!, unitPrice: "900.00" }] };
      const preview = await service.previewCorrection(change);
      expect(preview.status === "preview" && preview.sentences[1]).toBe("100.00 USD of the 2026-12-05 payment becomes a credit with PaperCo.");
      const [a, b] = await Promise.all([service.correct(change), service.correct(change)]);
      expect([a.status, b.status]).toContain("saved");
      const record = (await docs.loadDocument(d.documentId))!;
      expect(record).toMatchObject({ status: "approved", number: "BILL-000001", currentVersion: 2, eventCount: 2 });
      expect((await docs.loadVersion(d.documentId, 2))!.subtotal).toBe(90000n);
      expect((await docs.loadJournal(record.journalIds[0]!))!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([[ids.ap, -90000n], [o.ids.supplies, 90000n]]);
      const balances = await docs.openItems({ ids: [item, pay.itemIds[0]!] });
      expect(balances.map((x) => x.open)).toEqual([0n, 10000n]);
      const { rows } = await db.owner.query("select count(*)::int as n from journal where org_id = $1 and journal_type = 'reversal'", [o.orgId]);
      expect(rows[0]!.n).toBe(1);

      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
    });

    it("posts a card receipt, a chargeback and a payout on Postgres, and receipts in transit returns to zero", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const rit = randomUUID(), fees = randomUUID();
      for (const [id, code, name, type, extra] of [[rit, "1060", "Receipts in transit", "asset", { controlSubledger: "receipts_in_transit" }], [fees, "6950", "Processing fees", "expense", {}]] as const) {
        const r = await o.commands.execute({ key: `acct-${code}`, principalId: o.ids.michael!, command: { type: "account.create", account: { id, code, name, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } } });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      }
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const inv = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-01" }, lines: [{ accountId: o.ids.software!, description: "Order", quantity: "1", unitPrice: "500.00" }] });
      if (inv.status !== "saved") throw new Error(JSON.stringify(inv));
      await service.approve(inv.documentId, 1, o.ids.michael!);
      const item = (await docs.openItemsFor(inv.documentId))[0]!.item.id;
      const cardPay = await payments.record({ key: "card", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: ids.acme, role: "customer", direction: "in", date: "2026-12-03", currency: "USD", amount: "500.00", via: { accountId: rit }, applications: [{ itemId: item, amount: "500.00" }] });
      if (cardPay.status !== "posted") throw new Error(JSON.stringify(cardPay));
      const cb = await payments.chargeback({ key: "cb", principalId: o.ids.michael!, receiptItemId: cardPay.itemIds[0]!, transitAccountId: rit, date: "2026-12-20", fee: "15.00", feeAccountId: fees });
      if (cb.status !== "posted") throw new Error(JSON.stringify(cb));
      expect((await service.settlementState(inv.documentId))!.state).toBe("unpaid");
      // The card money and the chargeback cancel in the processor's hands; it charges the 15.00 fee.
      const po = await payments.payout({ key: "po", principalId: o.ids.michael!, entityId: o.ids.us!, itemIds: [cardPay.itemIds[1]!, ...cb.itemIds], bankAccountId: o.ids.cash!, bankAmount: "0.00", fees: "-15.00", feeAccountId: fees, date: "2026-12-21" });
      expect(po.status).toBe("refused");
      const po2 = await payments.payout({ key: "po2", principalId: o.ids.michael!, entityId: o.ids.us!, itemIds: [cardPay.itemIds[1]!, cb.itemIds[0]!], bankAccountId: o.ids.cash!, bankAmount: "0.00", date: "2026-12-21" });
      expect(po2.status).toBe("posted");
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
      const open = new Map((await docs.openItems({ ids: [cardPay.itemIds[1]!, ...cb.itemIds] })).map((x) => [x.item.id, x.open]));
      expect([cardPay.itemIds[1]!, ...cb.itemIds].map((id) => open.get(id))).toEqual([0n, 0n, -1500n]);
    });

    it("releases a bounced payment with its early-payment discount on Postgres: the discount's journal reverses (#36 M2)", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const inv = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-01" }, lines: [{ accountId: o.ids.software!, description: "Order", quantity: "1", unitPrice: "375.00" }] });
      if (inv.status !== "saved") throw new Error(JSON.stringify(inv));
      await service.approve(inv.documentId, 1, o.ids.michael!);
      const item = (await docs.openItemsFor(inv.documentId))[0]!.item.id;
      // Office supplies stands in for the discounts account.
      const paid = await payments.record({ key: "pay", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: ids.acme, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "367.50", via: { accountId: o.ids.cash! }, applications: [{ itemId: item, amount: "367.50", discount: "7.50" }], discountAccountId: o.ids.supplies! });
      if (paid.status !== "posted") throw new Error(JSON.stringify(paid));
      expect((await docs.journalsNaming(paid.itemIds[1]!)).map((j) => j.id)).toEqual([paid.journalIds[1]]);
      const bounce = await payments.release({ key: "bounce", principalId: o.ids.michael!, settlementId: paid.settlementIds[0]!, date: "2026-12-09" });
      if (bounce.status !== "posted") throw new Error(JSON.stringify(bounce));
      expect(bounce.settlementIds).toHaveLength(2);
      const open = new Map((await docs.openItems({ ids: [item, ...paid.itemIds] })).map((x) => [x.item.id, x.open]));
      expect([item, ...paid.itemIds].map((id) => open.get(id))).toEqual([37500n, -36750n, 0n]);
      const { rows } = await db.owner.query(
        "select account_id, sum(functional_amount)::text as v from journal_line where org_id = $1 and account_id = any($2::uuid[]) group by account_id",
        [o.orgId, [o.ids.supplies, o.ids.receivables]]);
      expect(Object.fromEntries(rows.map((r) => [r.account_id, r.v]))).toEqual({ [o.ids.supplies!]: "0", [o.ids.receivables!]: "750" });
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    });

    it("applies a euro deposit dated before the invoice at the deposit's rate, on Postgres", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const deposits = randomUUID();
      const made = await o.commands.execute({ key: "acct-2300", principalId: o.ids.michael!, command: { type: "account.create", account: { id: deposits, code: "2300", name: "Customer deposits", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "customer_deposits" } } });
      if (made.status !== "done") throw new Error(JSON.stringify(made));
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const dep = await payments.record({ key: "dep", principalId: o.ids.michael!, entityId: o.ids.uk!, partyId: ids.acme, role: "customer", direction: "in", date: "2026-12-01", currency: "EUR", amount: "300.00", via: { accountId: o.ids.eurBank! }, depositAccountId: deposits });
      if (dep.status !== "posted") throw new Error(JSON.stringify(dep));
      const inv = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: ids.acme, documentDate: "2026-12-16", currency: "EUR" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "1000.00" }] });
      if (inv.status !== "saved") throw new Error(JSON.stringify(inv));
      await service.approve(inv.documentId, 1, o.ids.michael!);
      const item = (await docs.openItemsFor(inv.documentId))[0]!.item.id;
      const applied = await payments.applyDeposit({ key: "apply", principalId: o.ids.michael!, depositItemId: dep.itemIds[0]!, targetItemId: item, amount: "300.00", date: "2026-12-16" });
      expect(applied.status).toBe("posted");
      const { rows } = await db.owner.query(
        "select account_id, sum(functional_amount)::text as v from journal_line where org_id = $1 and account_id = any($2::uuid[]) group by account_id",
        [o.orgId, [o.ids.software, deposits]]);
      expect(Object.fromEntries(rows.map((r) => [r.account_id, r.v]))).toEqual({ [o.ids.software!]: "-83381", [deposits]: "0" });
      // Released on Postgres (#36 M2): the money is back in customer deposits at its own rate, and the income adjustment is gone.
      if (applied.status !== "posted") throw new Error(JSON.stringify(applied));
      const back = await payments.release({ key: "unapply", principalId: o.ids.michael!, settlementId: applied.settlementIds[0]!, date: "2026-12-17" });
      expect(back.status).toBe("posted");
      expect([await docs.accountBalance(o.ids.uk!, o.ids.software!), await docs.accountBalance(o.ids.uk!, deposits)]).toEqual([-83330n, -25050n]);
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    });

    it("taxes an invoice on Postgres: tax lines, entries per authority, and a dated rate change that leaves it alone", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const tax = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("acct-tax", { type: "account.create", account: { id: tax, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await taxSetup(o, {}, ["State", "City"]);
      await run("tc", { type: "taxCode.create", code: "SALES", name: "State and city", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
        { id: "city", name: "City", authority: "City", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.02" }] }] });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-03" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "5000.00", taxCode: "SALES" }] });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      const a = await service.approve(d.documentId, 1, o.ids.michael!);
      if (a.status !== "saved") throw new Error(JSON.stringify(a));
      expect((await docs.loadJournal(a.record.journalIds[0]!))!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([
        [o.ids.receivables, 541250n], [o.ids.software, -500000n], [tax, -31250n], [tax, -10000n]]);
      const entries = (await docs.taxEntriesFor(d.documentId)).map((e) => [e.authority, e.base, e.tax, e.rate]).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
      expect(entries).toEqual([["City", -500000n, -10000n, "0.02"], ["State", -500000n, -31250n, "0.0625"]]);
      await run("rate", { type: "taxCode.addRate", code: "SALES", componentId: "state", from: "2026-12-15", rate: "0.07" });
      expect((await o.store.setup()).taxCode("SALES")!.components[0]!.rates.map((r) => r.rate)).toEqual(["0.0625", "0.07"]);
      const v = await service.void(d.documentId, 1, o.ids.michael!);
      expect(v.status).toBe("saved");
      const { rows } = await db.owner.query("select sum(tax)::text as t, count(*)::int as n from tax_entry where org_id = $1", [o.orgId]);
      expect(rows[0]).toEqual({ t: "0", n: 4 });
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    });

    it("files and pays a tax return on Postgres; its entries can't be filed twice or changed", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const tax = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("acct-tax", { type: "account.create", account: { id: tax, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await taxSetup(o);
      await run("tc", { type: "taxCode.create", code: "SALES", name: "State and city", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
        { id: "city", name: "City", authority: "City", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.02" }] }] });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const returns = new TaxReturnService(docs, o.engine);
      const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-03" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "5000.00", taxCode: "SALES" }] });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      await service.approve(d.documentId, 1, o.ids.michael!);
      const p = await returns.prepare({ entityId: o.ids.us!, authorities: ["State", "City"], from: "2026-12-01", to: "2026-12-10" });
      if (p.status !== "prepared") throw new Error(JSON.stringify(p));
      expect([p.amountDue, p.problems]).toEqual([41250n, []]);
      const [f1, f2] = await Promise.all([
        returns.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-12" }),
        returns.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-12" }),
      ]);
      expect([f1.status, f2.status]).toEqual(["filed", "filed"]); // one filing; the retry replays it
      const paid = await returns.remit({ key: "remit", principalId: o.ids.michael!, returnId: p.id, date: "2026-12-12", viaAccountId: o.ids.cash! });
      expect(paid.status).toBe("posted");
      expect((await docs.loadTaxReturn(p.id))).toMatchObject({ status: "paid", amountDue: 41250n });
      expect(await docs.accountBalance(o.ids.us!, tax)).toBe(0n);
      for (const sql of ["update tax_return set amount_due = 1 where org_id = $1", "delete from tax_return_entry where org_id = $1", "update tax_return set status = 'filed' where org_id = $1"]) {
        let error = "";
        try { await db.owner.query(sql, [o.orgId]); } catch (e) { error = (e as Error).message; }
        expect(error).toMatch(/APPEND_ONLY/);
      }
      const { rows } = await db.owner.query("select count(*)::int as n from tax_return_entry where org_id = $1", [o.orgId]);
      expect(rows[0]!.n).toBe(2);
    });

    it("states return bases in the entity's currency on Postgres: GBP and EUR sales of a GBP entity add up as pounds (#36 M5)", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const vat = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("acct-vat", { type: "account.create", account: { id: vat, code: "2210", name: "VAT payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await taxSetup(o);
      await run("vat", { type: "taxCode.create", code: "VAT20", name: "VAT 20%", kind: "taxable", components: [
        { id: "vat", name: "VAT", authority: "HMRC", accountId: vat, rates: [{ from: "2026-01-01", rate: "0.2" }], boxes: { base: "6", tax: "1" } }] });
      await run("zero", { type: "taxCode.create", code: "ZERO", name: "Zero-rated", kind: "zero_rated" });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const returns = new TaxReturnService(docs, o.engine);
      const invoice = async (currency: string, amount: string, taxCode: string) => {
        const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: ids.acme, documentDate: "2026-12-15", currency }, lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: amount, taxCode }] });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        const a = await service.approve(d.documentId, 1, o.ids.michael!);
        if (a.status !== "saved") throw new Error(JSON.stringify(a));
        return d.documentId;
      };
      const hmrc = async () => {
        const p = await returns.prepare({ entityId: o.ids.uk!, authorities: ["HMRC"], from: "2026-12-01", to: "2026-12-31" });
        if (p.status !== "prepared") throw new Error(JSON.stringify(p));
        return p;
      };
      await invoice("GBP", "1000.00", "VAT20");
      await invoice("EUR", "1000.00", "VAT20"); // 0.8333 on Dec 15
      const zero = await invoice("EUR", "500.00", "ZERO");
      const p = await hmrc();
      expect([p.figures, p.amountDue, p.problems]).toEqual([
        { "box.1": "36666", "box.6": "183330", "sales.base.taxable": "183330", "sales.base.zero_rated": "41665", "sales.tax.HMRC.vat": "36666" }, 36666n, []]);
      const stored = async () => (await db.owner.query("select currency, base::text, functional_base::text from tax_entry where org_id = $1 order by currency desc, base", [o.orgId])).rows.map((r) => [String(r.currency), r.base, r.functional_base]);
      expect(await stored()).toEqual([["GBP", "-100000", "-100000"], ["EUR", "-100000", "-83330"], ["EUR", "-50000", "-41665"]]);
      // Voiding undoes exactly what was stored.
      expect((await service.void(zero, 1, o.ids.michael!)).status).toBe("saved");
      expect((await hmrc()).figures["sales.base.zero_rated"]).toBe("0");
      expect((await stored()).at(-1)).toEqual(["EUR", "50000", "41665"]);
      // The database refuses a new entry with no functional base, and one in pounds that isn't its base.
      const insert = (currency: string, functional: string | null) => db.owner.query(
        `insert into tax_entry (id, org_id, entity_id, posting_id, tax_code, direction, kind, currency, base, tax, tax_date, functional_base)
         select gen_random_uuid(), org_id, entity_id, posting_id, tax_code, direction, kind, $2, base, 0, tax_date, $3::bigint from tax_entry where org_id = $1 limit 1`, [o.orgId, currency, functional]);
      await expect(insert("EUR", null)).rejects.toThrow(/tax_entry_functional_base_stated/);
      await expect(insert("GBP", "-1")).rejects.toThrow(/TAX_ENTRY_MISMATCH/);
    });

    it("undoes rows from before 0024 exactly on Postgres: a voided EUR bill and credit note, and a sale unapproved before the migration (review of #70)", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const vat = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("acct-vat", { type: "account.create", account: { id: vat, code: "2210", name: "VAT payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await taxSetup(o);
      await run("vat", { type: "taxCode.create", code: "VAT20", name: "VAT 20%", kind: "taxable", components: [
        { id: "vat", name: "VAT", authority: "HMRC", accountId: vat, rates: [{ from: "2026-01-01", rate: "0.2" }], boxes: { base: "6", tax: "1" } }] });
      await run("zero", { type: "taxCode.create", code: "ZERO", name: "Zero-rated", kind: "zero_rated" });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const returns = new TaxReturnService(docs, o.engine);
      const post = async (kind: "invoice" | "credit_note", direction: "sales" | "purchase", amount: string, taxCode = "VAT20", date = "2026-12-15") => {
        const d = await service.saveDraft({ kind, direction, principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: direction === "sales" ? ids.acme : ids.paperco, documentDate: date, currency: "EUR" },
          lines: [{ accountId: direction === "sales" ? o.ids.software! : o.ids.supplies!, description: "Goods", quantity: "1", unitPrice: amount, taxCode }] });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        const a = await service.approve(d.documentId, 1, o.ids.michael!);
        if (a.status !== "saved") throw new Error(JSON.stringify(a));
        return d.documentId;
      };
      const figures = async () => {
        const p = await returns.prepare({ entityId: o.ids.uk!, authorities: ["HMRC"], from: "2026-12-01", to: "2026-12-31" });
        if (p.status !== "prepared") throw new Error(JSON.stringify(p));
        return [p.figures, p.problems];
      };
      const saved = async (r: Promise<{ status: string }>) => { const x = await r; if (x.status !== "saved") throw new Error(JSON.stringify(x)); };
      const bill = await post("invoice", "purchase", "600.01");
      const credit = await post("credit_note", "sales", "100.01");
      const undone = await post("invoice", "sales", "333.33");
      await saved(service.unapprove(undone, 1, o.ids.michael!));
      const zero = await post("invoice", "sales", "300.00", "ZERO", "2026-12-02"); // 0.8350
      const fresh = await figures();
      expect(fresh).toEqual([{ "box.1": "-11667", "box.6": "41665", "purchases.base.taxable": "49999", "purchases.tax.HMRC.vat": "-10000", "sales.base.taxable": "-8334", "sales.base.zero_rated": "25050", "sales.tax.HMRC.vat": "-1667" }, []]);
      // Make them rows from before 0024: no functional base. Only the migration's own role can do this.
      const stored = (await db.owner.query("select id, functional_base::text as fb from tax_entry where org_id = $1", [o.orgId])).rows;
      const c = await db.owner.connect();
      try {
        await c.query("begin");
        await c.query("alter table tax_entry drop constraint tax_entry_functional_base_stated");
        await c.query("set local session_replication_role = replica");
        await c.query("update tax_entry set functional_base = null where org_id = $1", [o.orgId]);
        await c.query("set local session_replication_role = origin");
        await c.query("alter table tax_entry add constraint tax_entry_functional_base_stated check (functional_base is not null) not valid");
        await c.query("commit");
      } finally {
        c.release();
      }
      // The return works each old row out to what it would have stored: the same figures, and the old unapproved pair cancels.
      expect(await figures()).toEqual(fresh);
      // Voiding and correcting old documents posts, and each reversal stores exactly the negation of its original.
      await saved(service.void(bill, 1, o.ids.michael!));
      await saved(service.void(credit, 1, o.ids.michael!));
      const v = (await docs.loadVersion(zero, 1))!;
      await saved(service.correct({ documentId: zero, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!,
        header: { ...v.header, documentDate: "2026-12-15" }, lines: [{ accountId: o.ids.software!, description: "Goods", quantity: "1", unitPrice: "300.00", taxCode: "ZERO" }] }));
      expect((await figures())[0]).toEqual({ "box.1": "0", "box.6": "0", "purchases.base.taxable": "0", "purchases.tax.HMRC.vat": "0", "sales.base.taxable": "0", "sales.base.zero_rated": "24999", "sales.tax.HMRC.vat": "0" });
      const old = new Map(stored.map((r) => [String(r.id), BigInt(String(r.fb))]));
      const now = (await db.owner.query("select id, functional_base::text as fb from tax_entry where org_id = $1", [o.orgId])).rows;
      expect(now.filter((r) => !old.has(String(r.id))).every((r) => r.fb !== null)).toBe(true);
      // Old rows at what they stood at, plus the new rows: only the corrected zero-rated sale is left, at Dec 15's rate.
      expect(now.reduce((t, r) => t + (r.fb === null ? old.get(String(r.id))! : BigInt(String(r.fb))), 0n)).toBe(-24999n);
    });

    it("carries tax owed back into the next return on Postgres, once, and settles both with one remittance; a refund closes another (#36 M3)", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const tax = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("acct-tax", { type: "account.create", account: { id: tax, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await taxSetup(o);
      await run("tc", { type: "taxCode.create", code: "STATE", name: "State", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.0825" }] }] });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const returns = new TaxReturnService(docs, o.engine);
      const sell = async (kind: "invoice" | "credit_note", date: string, amount: string) => {
        const d = await service.saveDraft({ kind, direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: date }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: amount, taxCode: "STATE" }] });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
      };
      const prep = async (from: string, to: string) => {
        const p = await returns.prepare({ entityId: o.ids.us!, authorities: ["State"], from, to });
        if (p.status !== "prepared") throw new Error(JSON.stringify(p));
        return p;
      };
      const file = async (p: Awaited<ReturnType<typeof prep>>) => (await returns.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-31" })).status;
      const taxBalance = () => docs.accountBalance(o.ids.us!, tax);
      const statusOf = async (id: string) => (await docs.loadTaxReturn(id))!.status;

      await sell("credit_note", "2026-12-02", "100.00");
      const credit = await prep("2026-12-01", "2026-12-05");
      expect([credit.amountDue, await file(credit), await taxBalance()]).toEqual([-825n, "filed", 825n]);
      await sell("invoice", "2026-12-07", "1000.00");
      await sell("invoice", "2026-12-12", "1000.00");
      // Two returns prepared at once both see the credit; filed at once, only one carries it.
      const [a, b] = [await prep("2026-12-06", "2026-12-10"), await prep("2026-12-06", "2026-12-15")];
      expect([a.carried, a.amountDue, b.amountDue]).toEqual([[{ returnId: credit.id, credit: 825n }], 7425n, 15675n]);
      expect((await Promise.all([file(a), file(b)])).sort()).toEqual(["filed", "refused"]);
      const { rows } = await db.owner.query("select carried_return_id, return_id from tax_return_carried where org_id = $1", [o.orgId]);
      expect(rows.length).toBe(1);
      const winner = String(rows[0]!.return_id) === a.id ? a : b;
      expect([(await docs.loadTaxReturn(winner.id))!.carriedReturnIds, (await prep("2026-12-16", "2026-12-31")).carried]).toEqual([[credit.id], []]);
      // The winner's remittance pays its amount due and clears the credit's entries with its own.
      const remit = await returns.remit({ key: "remit", principalId: o.ids.michael!, returnId: winner.id, date: "2026-12-31", viaAccountId: o.ids.cash! });
      expect(remit.status).toBe("posted");
      const [c, w] = [(await docs.loadTaxReturn(credit.id))!, (await docs.loadTaxReturn(winner.id))!];
      expect([c.status, w.status, c.remittancePostingId === w.remittancePostingId]).toEqual(["paid", "paid", true]);
      // What is left on the tax account is exactly what no return has settled yet.
      const rest = await prep("2026-12-06", "2026-12-31");
      expect([rest.problems, -(await taxBalance())]).toEqual([[], rest.amountDue]);

      // A refund closes a return that is owed back; then there is nothing to carry.
      expect(await file(rest)).toBe("filed");
      expect((await returns.remit({ key: "remit-rest", principalId: o.ids.michael!, returnId: rest.id, date: "2026-12-31", viaAccountId: o.ids.cash! })).status).toBe("posted");
      await sell("credit_note", "2026-12-20", "200.00");
      const owed = await prep("2026-12-16", "2026-12-31");
      expect([owed.amountDue, await file(owed)]).toEqual([-1650n, "filed"]);
      const refund = { key: "refund", principalId: o.ids.michael!, returnId: owed.id, date: "2026-12-31", viaAccountId: o.ids.cash! };
      const [r1, r2] = await Promise.all([returns.refund(refund), returns.refund({ ...refund, key: "refund-twin" })]);
      expect([r1.status, r2.status].sort()).toEqual(["posted", "refused"]);
      // The winner's retry replays its answer.
      expect(await returns.refund(r1.status === "posted" ? refund : { ...refund, key: "refund-twin" })).toEqual(r1.status === "posted" ? r1 : r2);
      expect([await statusOf(owed.id), await taxBalance()]).toEqual(["paid", 0n]);
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    });

    it("reports a zero-rated sale once to each authority on Postgres when a combined return and a single one are filed at the same moment (#63)", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      // A return names only authorities the entity holds a registration covering (LED-16).
      await taxSetup(o);
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("zero", { type: "taxCode.create", code: "ZERO", name: "Zero-rated", kind: "zero_rated" });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const returns = new TaxReturnService(docs, o.engine);
      const sell = async (date: string, amount: string) => {
        const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: date }, lines: [{ accountId: o.ids.software!, description: "Export", quantity: "1", unitPrice: amount, taxCode: "ZERO" }] });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
      };
      const prep = async (authorities: string[]) => {
        const p = await returns.prepare({ entityId: o.ids.us!, authorities, from: "2026-12-01", to: "2026-12-10" });
        if (p.status !== "prepared") throw new Error(JSON.stringify(p));
        return p;
      };
      const file = async (p: Awaited<ReturnType<typeof prep>>) => (await returns.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-12" })).status;
      await sell("2026-12-03", "400.00");
      expect(await file(await prep(["State"]))).toBe("filed");
      await sell("2026-12-05", "100.00"); // late: no authority has had it
      // [State, City] reports the first sale to City only and the late one to both; [City] reports both to City.
      const [combined, city] = [await prep(["State", "City"]), await prep(["City"])];
      expect(combined.reported.map((l) => [l.entry.base, l.authorities])).toEqual([[-40000n, ["City"]], [-10000n, ["State", "City"]]]);
      expect([combined.figures["sales.base.zero_rated"], combined.figures["sales.base.zero_rated.State"], combined.figures["sales.base.zero_rated.City"]]).toEqual(["50000", "10000", "50000"]);
      // Filed at once, both would report to City: one is refused.
      expect((await Promise.all([file(combined), file(city)])).sort()).toEqual(["filed", "refused"]);
      // Prepared again, the loser reports only what is still missing, and files.
      const won = (await docs.loadTaxReturn(combined.id)) ? combined : city;
      const again = await prep(won === combined ? ["City"] : ["State", "City"]);
      expect(again.reported.map((l) => [l.entry.base, l.authorities])).toEqual(won === combined ? [] : [[-10000n, ["State"]]]);
      expect(await file(again)).toBe("filed");
      // Each sale reached each authority exactly once.
      const { rows } = await db.owner.query(
        `select e.base::text as base, r.authority, count(*)::int as n from tax_return_reported r join tax_entry e on e.id = r.entry_id
          where r.org_id = $1 group by 1, 2 order by 1, 2`, [o.orgId]);
      expect(rows.map((r) => [r.base, r.authority, r.n])).toEqual([["-10000", "City", 1], ["-10000", "State", 1], ["-40000", "City", 1], ["-40000", "State", 1]]);
      // The stored return gives back which authorities a partly reported entry went to.
      const partly = (await docs.loadTaxReturn(won === combined ? combined.id : again.id))!;
      const [first, late] = combined.reported.map((l) => l.entry.id) as [string, string];
      expect(partly.reportedAuthorities).toEqual(won === combined ? { [first]: ["City"] } : { [late]: ["State"] });
    });

    it("carries a credit once on Postgres when two returns that carry it are filed together, and never settles a carried credit alone (review of #76)", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const tax = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("acct-tax", { type: "account.create", account: { id: tax, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await taxSetup(o);
      await run("tc", { type: "taxCode.create", code: "STATE", name: "State", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.0825" }] }] });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const returns = new TaxReturnService(docs, o.engine);
      // Each filing waits at the engine until the other gets there: neither has committed when the other prepares again,
      // so the engine's check under the lock decides, every time.
      let waiting: (() => void)[] = [];
      const meet = () => new Promise<void>((resolve) => { waiting.push(resolve); if (waiting.length === 2) { waiting.forEach((f) => f()); waiting = []; } });
      const gated = new Proxy(o.engine, { get: (t, p) => (p === "submit" ? async (r: PostingRequest) => { await meet(); return t.submit(r); }
        : typeof Reflect.get(t, p) === "function" ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p)) });
      const together = new TaxReturnService(docs, gated);
      const sell = async (kind: "invoice" | "credit_note", date: string, amount: string) => {
        const d = await service.saveDraft({ kind, direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: date }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: amount, taxCode: "STATE" }] });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
      };
      const prep = async (from: string, to: string) => {
        const p = await returns.prepare({ entityId: o.ids.us!, authorities: ["State"], from, to });
        if (p.status !== "prepared") throw new Error(JSON.stringify(p));
        return p;
      };
      const codes = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code).join() : r.status);

      await sell("credit_note", "2026-12-02", "100.00");
      const credit = await prep("2026-12-01", "2026-12-05");
      expect([credit.amountDue, codes(await returns.file({ prepared: credit, principalId: o.ids.michael!, filedOn: "2026-12-06" }))]).toEqual([-825n, "filed"]);
      await sell("invoice", "2026-12-12", "1000.00");
      // A return with no entries of its own and one for a later period both carry the credit; nothing else is shared.
      const [a, b] = [await prep("2026-12-06", "2026-12-10"), await prep("2026-12-11", "2026-12-15")];
      expect([a.lines.length, a.carried, a.amountDue, b.carried, b.amountDue]).toEqual([0, [{ returnId: credit.id, credit: 825n }], -825n, [{ returnId: credit.id, credit: 825n }], 7425n]);
      const both = await Promise.all([a, b].map((p) => together.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-16" })));
      expect(both.map(codes).sort()).toEqual(["TAX_RETURN_INVALID", "filed"]);
      const { rows } = await db.owner.query("select return_id from tax_return_carried where org_id = $1 and carried_return_id = $2", [o.orgId, credit.id]);
      expect(rows.length).toBe(1);

      // In the engine itself: carrying the credit again, and settling it alone, are refused before anything is written.
      const raw = (key: string, req: Pick<PostingRequest, "source" | "taxReturn">) => o.engine.submit({ mode: "post", key, principalId: o.ids.michael!, journals: [], ...req });
      expect(codes(await raw("carry-again", { source: { type: "tax.return.file" }, taxReturn: { action: "file", taxReturn: {
        id: randomUUID(), entityId: o.ids.us!, authorities: ["State"], from: "2027-01-01", to: "2027-01-31", status: "filed", entryIds: [], carriedReturnIds: [credit.id],
        amountDue: -825n, figures: {}, filedBy: o.ids.michael!, filedOn: "2027-01-31" } } }))).toBe("TAX_RETURN_INVALID");
      expect(codes(await raw("settle-alone", { source: { type: "tax.return.remit" }, taxReturn: { action: "remit", returnId: credit.id, entityId: o.ids.us! } }))).toBe("TAX_RETURN_INVALID");
      expect([(await docs.loadTaxReturn(credit.id))!.status, (await db.owner.query("select 1 from tax_return_carried where org_id = $1", [o.orgId])).rows.length]).toEqual(["filed", 1]);
    });

    it("keeps base groups and reported zero-rated sales on Postgres: State and City file separately, each counting a base once", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const tax = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("acct-tax", { type: "account.create", account: { id: tax, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await taxSetup(o);
      await run("tc", { type: "taxCode.create", code: "SALES", name: "State and city", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
        { id: "city", name: "City", authority: "City", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.02" }] }] });
      await run("zero", { type: "taxCode.create", code: "ZERO", name: "Zero-rated", kind: "zero_rated" });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const returns = new TaxReturnService(docs, o.engine);
      for (const [amount, taxCode] of [["1000.00", "SALES"], ["400.00", "ZERO"]] as const) {
        const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-03" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: amount, taxCode }] });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
      }
      const prep = async (authorities: string[], from: string, to: string) => {
        const p = await returns.prepare({ entityId: o.ids.us!, authorities, from, to });
        if (p.status !== "prepared") throw new Error(JSON.stringify(p));
        return p;
      };
      expect((await prep(["State", "City"], "2026-12-01", "2026-12-10")).figures["sales.base.taxable"]).toBe("100000");
      const state = await prep(["State"], "2026-12-01", "2026-12-10");
      const city = await prep(["City"], "2026-12-01", "2026-12-10");
      expect([state.figures["sales.base.zero_rated"], city.figures["sales.base.zero_rated"], city.figures["sales.base.taxable"]]).toEqual(["40000", "40000", "100000"]);
      for (const p of [state, city]) expect((await returns.file({ prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-12" })).status).toBe("filed");
      expect((await docs.loadTaxReturn(state.id))!.reportedEntryIds).toEqual(state.reported.map((l) => l.entry.id));
      expect((await prep(["State"], "2026-12-01", "2026-12-31")).figures["sales.base.zero_rated"]).toBeUndefined();
      // Under the lock: a return reporting an entry its authorities already have, or one that doesn't exist, is refused.
      const fileRaw = (key: string, id: string, reportedEntryIds: string[]) => o.engine.submit({
        mode: "post", key, principalId: o.ids.michael!, source: { type: "tax.return.file" }, journals: [],
        taxReturn: { action: "file", taxReturn: { id, entityId: o.ids.us!, authorities: ["State"], from: "2026-12-11", to: "2026-12-31",
          status: "filed", entryIds: [], reportedEntryIds, amountDue: 0n, figures: {}, filedBy: o.ids.michael!, filedOn: "2026-12-31" } },
      });
      const codes = (r: Awaited<ReturnType<typeof fileRaw>>) => (r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]);
      expect(codes(await fileRaw("raw-1", randomUUID(), state.reported.map((l) => l.entry.id)))).toEqual(["TAX_ENTRY_REPORTED"]);
      expect(codes(await fileRaw("raw-2", randomUUID(), [randomUUID()]))).toEqual(["TAX_ENTRY_UNKNOWN"]);
      const { rows: reportedRows } = await db.owner.query("select authority from tax_return_reported where org_id = $1 order by authority", [o.orgId]);
      expect(reportedRows.map((r) => r.authority)).toEqual(["City", "State"]);
      // While an AI agent's filing waits, a person filing the same return is pointed at it.
      const next = await prep(["State"], "2026-12-11", "2026-12-20");
      const proposal = await returns.file({ prepared: next, principalId: o.ids.bot!, filedOn: "2026-12-21" });
      if (proposal.status !== "proposed") throw new Error(JSON.stringify(proposal));
      const mine = await returns.file({ prepared: next, principalId: o.ids.michael!, filedOn: "2026-12-21" });
      expect(mine.status === "refused" && [mine.errors.map((e) => e.code), mine.proposalId]).toEqual([["TAX_RETURN_PROPOSED"], proposal.proposalId]);
      // A sale lands in the period while the proposal waits: approving it is refused as stale, the
      // proposal returns to the agent, and its key is free for the return as the ledger gives it now (#63).
      const late = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-15" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "200.00", taxCode: "SALES" }] });
      if (late.status !== "saved") throw new Error(JSON.stringify(late));
      expect((await service.approve(late.documentId, 1, o.ids.michael!)).status).toBe("saved");
      expect(codes(await o.engine.approve(proposal.proposalId, o.ids.controller!))).toEqual(["TAX_RETURN_STALE"]);
      expect((await db.owner.query("select status from proposal where id = $1", [proposal.proposalId])).rows[0]!.status).toBe("returned");
      expect(await docs.loadTaxReturn(next.id)).toBeUndefined();
      const fresh = await prep(["State"], "2026-12-11", "2026-12-20");
      const refiled = await returns.file({ prepared: fresh, principalId: o.ids.michael!, filedOn: "2026-12-21" });
      expect(refiled.status === "filed" && refiled.taxReturn.amountDue).toBe(1250n);
      let error = "";
      try { await db.owner.query("delete from tax_return_reported where org_id = $1", [o.orgId]); } catch (e) { error = (e as Error).message; }
      expect(error).toMatch(/APPEND_ONLY/);
    });

    it("answers both of two filings of one prepared return when the first commits while the second prepares it again (#92)", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const tax = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("acct-tax", { type: "account.create", account: { id: tax, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await taxSetup(o);
      await run("tc", { type: "taxCode.create", code: "STATE", name: "State", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const returns = new TaxReturnService(docs, o.engine);
      const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-03" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "1000.00", taxCode: "STATE" }] });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
      const p = await returns.prepare({ entityId: o.ids.us!, authorities: ["State"], from: "2026-12-01", to: "2026-12-10" });
      if (p.status !== "prepared") throw new Error(JSON.stringify(p));
      const req = { prepared: p, principalId: o.ids.michael!, filedOn: "2026-12-11", reference: "ST-1" };
      // The second filing has looked and found the return unfiled; the first commits just before it prepares the return again.
      const racy = new RacyTaxStore(db.pool, o.orgId);
      let first: Awaited<ReturnType<typeof returns.file>> | undefined;
      racy.before = async () => { first = await returns.file(req); };
      const twin = await new TaxReturnService(racy, o.engine).file(req);
      expect(first!.status).toBe("filed");
      expect(twin).toEqual(first);
      // The same moment with another reference isn't a twin: it is told the return is filed, not that its copy is stale.
      const other = new RacyTaxStore(db.pool, o.orgId);
      const p2 = await returns.prepare({ entityId: o.ids.us!, authorities: ["State"], from: "2026-12-11", to: "2026-12-20" });
      if (p2.status !== "prepared") throw new Error(JSON.stringify(p2));
      other.before = async () => { expect((await returns.file({ ...req, prepared: p2, filedOn: "2026-12-21" })).status).toBe("filed"); };
      const late = await new TaxReturnService(other, o.engine).file({ ...req, prepared: p2, filedOn: "2026-12-21", reference: "ST-2" });
      expect(late.status === "refused" && late.errors.map((e) => e.code)).toEqual(["TAX_RETURN_FILED"]);
      const { rows } = await db.owner.query("select count(*)::int as n from tax_return where org_id = $1", [o.orgId]);
      expect(rows[0]!.n).toBe(2);
    });

    it("counts on Postgres only the tax entries that can join an agent's waiting filing (review of #80, S2)", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const tax = randomUUID(), pending = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      await run("acct-tax", { type: "account.create", account: { id: tax, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await run("acct-pending", { type: "account.create", account: { id: pending, code: "2201", name: "Sales tax not yet due", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      // State's tax falls due on payment on Dec 5 alone, and on the invoice either side of it (LED-15).
      await taxSetup(o, { State: [{ from: "2020-01-01", to: "2026-12-04", dueOn: "invoice" }, { from: "2026-12-05", to: "2026-12-05", dueOn: "payment", notYetDueAccountId: pending },
        { from: "2026-12-06", dueOn: "invoice" }] });
      await run("tc-state", { type: "taxCode.create", code: "STATE", name: "State", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
      await run("tc-city", { type: "taxCode.create", code: "CITY", name: "City", kind: "taxable", components: [
        { id: "city", name: "City", authority: "City", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.02" }] }] });
      await run("tc-later", { type: "taxCode.create", code: "LATER", name: "State, due on payment", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: tax, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const returns = new TaxReturnService(docs, o.engine);
      const sell = async (date: string, amount: string, taxCode = "STATE") => {
        const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: date }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: amount, taxCode }] });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
      };
      const prep = async (from: string, to: string) => {
        const p = await returns.prepare({ entityId: o.ids.us!, authorities: ["State"], from, to });
        if (p.status !== "prepared") throw new Error(JSON.stringify(p));
        return p;
      };
      const propose = async (p: Awaited<ReturnType<typeof prep>>) => {
        const r = await returns.file({ prepared: p, principalId: o.ids.bot!, filedOn: "2026-12-21" });
        if (r.status !== "proposed") throw new Error(JSON.stringify(r));
        return r.proposalId;
      };
      const codes = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code) : [r.status]);

      await sell("2026-12-03", "1000.00");
      const p = await prep("2026-12-01", "2026-12-10");
      const first = await propose(p);
      await sell("2026-12-20", "50.00"); // after the period
      await sell("2026-12-04", "70.00", "CITY"); // another authority's
      await sell("2026-12-05", "80.00", "LATER"); // State's, but not due until it is paid
      expect((await prep("2026-12-01", "2026-12-10")).figures).toEqual(p.figures);
      expect(codes(await o.engine.approve(first, o.ids.controller!))).toEqual(["posted"]);
      // A sale dated in the filed period joins the next return as an adjustment: that return's waiting filing goes back.
      const second = await propose(await prep("2026-12-11", "2026-12-20"));
      await sell("2026-12-06", "10.00");
      expect(codes(await o.engine.approve(second, o.ids.controller!))).toEqual(["TAX_RETURN_STALE"]);
      expect((await db.owner.query("select status from proposal where id = $1", [second])).rows[0]!.status).toBe("returned");
    });

    it("makes tax due on payment on Postgres, and moves it back when the payment is released", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const vat = randomUUID(), pending = randomUUID();
      const run = async (key: string, command: SetupCommand) => {
        const r = await o.commands.execute({ key, principalId: o.ids.michael!, command });
        if (r.status !== "done") throw new Error(JSON.stringify(r));
      };
      for (const [id, code] of [[vat, "2200"], [pending, "2201"]] as const) {
        await run(`acct-${code}`, { type: "account.create", account: { id, code, name: `Tax ${code}`, type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      }
      // Cash accounting: VAT falls due on payment, by the registration (LED-15).
      await taxSetup(o, { HMRC: [{ from: "2020-01-01", dueOn: "payment", notYetDueAccountId: pending }] });
      await run("tc", { type: "taxCode.create", code: "VAT_CASH", name: "VAT, cash accounting", kind: "taxable", components: [
        { id: "vat", name: "VAT", authority: "HMRC", accountId: vat, rates: [{ from: "2026-01-01", rate: "0.2" }] }] });
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-02" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "1000.00", taxCode: "VAT_CASH" }] });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      await service.approve(d.documentId, 1, o.ids.michael!);
      const item = (await docs.openItemsFor(d.documentId))[0]!.item.id;
      const p = await payments.record({ key: "p", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: ids.acme, role: "customer", direction: "in", date: "2026-12-10", currency: "USD", amount: "400.00", via: { accountId: o.ids.cash! }, applications: [{ itemId: item, amount: "400.00" }] });
      if (p.status !== "posted") throw new Error(JSON.stringify(p));
      expect([await docs.accountBalance(o.ids.us!, pending), await docs.accountBalance(o.ids.us!, vat)]).toEqual([-13333n, -6667n]);
      expect((await docs.loadSettlement(p.settlementIds[0]!))!.taxJournalId).toBeDefined();
      const r = await payments.release({ key: "r", principalId: o.ids.michael!, settlementId: p.settlementIds[0]!, date: "2026-12-12" });
      expect(r.status).toBe("posted");
      expect([await docs.accountBalance(o.ids.us!, pending), await docs.accountBalance(o.ids.us!, vat)]).toEqual([-20000n, 0n]);
      expect((await docs.taxEntriesFor(d.documentId)).filter((e) => e.notYetDue).length).toBe(3);

      // A write-off that a correction applied again, then released (review of #72): only the write-off comes back.
      const badDebt = randomUUID(), sales = randomUUID();
      await run("acct-6900", { type: "account.create", account: { id: badDebt, code: "6900", name: "Bad debts", type: "expense", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await run("acct-4000", { type: "account.create", account: { id: sales, code: "4000", name: "Sales", type: "revenue", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      const wo = await payments.adjust({ key: "wo", principalId: o.ids.michael!, itemId: item, amount: "1200.00", accountId: badDebt, type: "write_off", date: "2026-12-15", reason: "Customer closed" });
      if (wo.status !== "posted") throw new Error(JSON.stringify(wo));
      expect([await docs.accountBalance(o.ids.us!, pending), await docs.accountBalance(o.ids.us!, badDebt)]).toEqual([0n, 100000n]);
      const recoded = await service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-02" }, lines: [{ accountId: sales, description: "Work", quantity: "1", unitPrice: "1000.00", taxCode: "VAT_CASH" }] });
      expect(recoded.status).toBe("saved");
      const all = await docs.settlementsFor(item);
      const gone = new Set(all.flatMap((x) => (x.releasesSettlementId ? [x.releasesSettlementId] : [])));
      const again = all.find((x) => x.type === "write_off" && !x.releasesSettlementId && !gone.has(x.id))!;
      expect(again.id).not.toBe(wo.settlementIds[0]);
      const undone = await payments.release({ key: "undo-wo", principalId: o.ids.michael!, settlementId: again.id, date: "2026-12-18" });
      expect(undone.status).toBe("posted");
      // 1,200.00 is owed again; receivables also holds the 400.00 receipt released above, as a credit.
      expect([await docs.accountBalance(o.ids.us!, sales), await docs.accountBalance(o.ids.us!, pending), await docs.accountBalance(o.ids.us!, vat), await docs.accountBalance(o.ids.us!, badDebt), await docs.accountBalance(o.ids.us!, o.ids.receivables!)])
        .toEqual([-100000n, -20000n, 0n, 0n, 80000n]);
      expect((await docs.openItemsFor(d.documentId)).map((b) => [b.open, b.openFunctional])).toEqual([[120000n, 120000n]]);
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    });

    it("corrects an applied EUR credit note on Postgres: the difference on the invoice comes back before it is applied again (round 2 of #72)", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const lines = (unitPrice: string) => [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice }];
      const doc = async (kind: "invoice" | "credit_note", date: string, price: string) => {
        const d = await service.saveDraft({ kind, direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: ids.acme, documentDate: date, currency: "EUR" }, lines: lines(price) });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
        return { id: d.documentId, item: (await docs.openItemsFor(d.documentId))[0]!.item.id };
      };
      // The invoice at 0.8350, the credit note at 0.8333: applied, the 0.17 difference sits on the invoice.
      const inv = await doc("invoice", "2026-12-03", "1000.00");
      const cn = await doc("credit_note", "2026-12-16", "100.00");
      expect((await payments.apply({ key: "a", principalId: o.ids.michael!, targetItemId: inv.item, sourceItemId: cn.item, amount: "100.00", date: "2026-12-16", type: "credit_note" })).status).toBe("posted");
      const r = await service.correct({ documentId: cn.id, expectedVersion: 1, kind: "credit_note", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: ids.acme, documentDate: "2026-12-16", currency: "EUR" }, lines: lines("110.00") });
      expect(r.status).toBe("saved");
      const balance = async (id: string) => (await docs.openItems({ ids: [id] })).map((b) => [b.open, b.openFunctional])[0];
      expect([await balance(inv.item), await balance(cn.item)]).toEqual([[90000n, 75150n], [-1000n, -833n]]);
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    });

    it("spends money and transfers on Postgres, with numbers and no open items", async () => {
      const o = await newOrg(db.pool);
      await withParties(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const spend = await service.saveDraft({ kind: "cash", direction: "purchase", principalId: o.ids.michael!, header: { entityId: o.ids.us!, documentDate: "2026-12-03", bankAccountId: o.ids.cash! }, lines: [{ accountId: o.ids.supplies!, description: "Paper", quantity: "1", unitPrice: "25.00" }] });
      if (spend.status !== "saved") throw new Error(JSON.stringify(spend));
      const a = await service.approve(spend.documentId, 1, o.ids.michael!);
      expect(a.status === "saved" && a.record.number).toBe("SPD-000001");
      const t = await service.saveDraft({ kind: "transfer", direction: "purchase", principalId: o.ids.michael!, header: { entityId: o.ids.us!, documentDate: "2026-12-03", bankAccountId: o.ids.cash!, toBankAccountId: o.ids.eurBank!, amount: "1060.00", toAmount: "1000.00" }, lines: [] });
      if (t.status !== "saved") throw new Error(JSON.stringify(t));
      const b = await service.approve(t.documentId, 1, o.ids.michael!);
      if (b.status !== "saved") throw new Error(JSON.stringify(b));
      expect((await docs.loadJournal(b.record.journalIds[0]!))!.lines.map((l) => [l.accountId, l.txAmount, l.functionalAmount])).toEqual([[o.ids.eurBank, 100000n, 106000n], [o.ids.cash, -106000n, -106000n]]);
      expect((await docs.loadVersion(t.documentId, 1))!.header).toMatchObject({ toAmount: "1000.00", amount: "1060.00" });
      const { rows } = await db.owner.query("select count(*)::int as n from open_item where org_id = $1", [o.orgId]);
      expect(rows[0]!.n).toBe(0);
    });

    it("refuses at the database a control-account line that names no item", async () => {
      const o = await newOrg(db.pool);
      const { rows } = await db.owner.query("select prosrc from pg_proc where proname = 'check_subledger_line'");
      expect(rows).toHaveLength(1);
      const r = await o.engine.submit({ mode: "post", key: "raw", principalId: o.ids.michael!, source: { type: "import" }, journals: [{
        entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [
          { accountId: o.ids.receivables!, amount: 100n, currency: "USD", taxCode: "OUT_OF_SCOPE" },
          { accountId: o.ids.software!, amount: -100n, currency: "USD", taxCode: "OUT_OF_SCOPE" }] }] });
      expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["SUBLEDGER_RECORD_MISSING"]);
    });

    it("numbers gaplessly under concurrency, and a rollback leaves no gap", async () => {
      const o = await newOrg(db.pool);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const got = await Promise.all(Array.from({ length: 25 }, () => docs.allocateNumber(o.ids.us!, "INV")));
      expect([...got].sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));

      const c = await db.owner.connect();
      await c.query("begin");
      expect(await allocateNumber(c, o.orgId, o.ids.us!, "INV")).toBe(26);
      await c.query("rollback");
      c.release();
      expect(await docs.allocateNumber(o.ids.us!, "INV")).toBe(26);
      expect(await docs.allocateNumber(o.ids.uk!, "INV")).toBe(1);
    });
  });
}
