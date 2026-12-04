// #36 M7 and M8 on Postgres. Voiding a part-paid invoice releases its
// settlements in the void's own commit. A due-date correction reaches the
// open item as dated history in open_item_due_date; open_item and the
// journals stay as they are, and the table refuses changes.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, type SetupCommand } from "@flexy/ledger";
import { DocumentService, PaymentService, type DocumentResult, type SaveDraftRequest } from "@flexy/documents";
import type { SqlPool } from "../src";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function saved(r: DocumentResult) { if (r.status !== "saved") throw new Error(JSON.stringify(r)); return r; }

async function world(o: Org, pool: SqlPool) {
  const acme = randomUUID();
  const r = await o.commands.execute({ key: "vd-party", principalId: o.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } } satisfies SetupCommand });
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine, { now: () => "2026-12-03T20:00:00.000Z" });
  const payments = new PaymentService(docs, o.engine);
  const header = { entityId: o.ids.us!, partyId: acme, documentDate: "2026-12-03", dueDate: "2027-01-02" };
  const lines = [{ accountId: o.ids.software!, description: "Fee", quantity: "1", unitPrice: "100.00" }];
  const invoice = async () => {
    const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header, lines }));
    saved(await service.approve(d.documentId, 1, o.ids.michael!));
    return { id: d.documentId, item: (await docs.openItemsFor(d.documentId))[0]!.item.id };
  };
  const edit = (id: string, extra: Partial<SaveDraftRequest> = {}): SaveDraftRequest =>
    ({ documentId: id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!, header, lines, ...extra });
  const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table} where org_id = $1`, [o.orgId])).rows[0]!.n as number;
  return { acme, docs, service, payments, header, lines, invoice, edit, count };
}

if (!DATABASE_URL) {
  describe("Postgres void and due date", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: voiding a part-paid invoice releases its settlements (#36 M7)", () => {
    it("the 60.00 goes back to the receipt, in one commit, and a retry replays", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const inv = await w.invoice();
      const pay = await w.payments.record({
        key: "r1", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: w.acme, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "60.00",
        via: { accountId: o.ids.cash! }, applications: [{ itemId: inv.item, amount: "60.00" }],
      });
      if (pay.status !== "posted") throw new Error(JSON.stringify(pay));
      const first = saved(await w.service.void(inv.id, 1, o.ids.michael!));
      expect(first.record).toMatchObject({ status: "voided", number: "INV-000001" });
      const open = async (id: string) => (await w.docs.openItems({ ids: [id] }))[0]!.open;
      expect([await open(inv.item), await open(pay.itemIds[0]!)]).toEqual([0n, -6000n]);
      const settlements = await w.docs.settlementsFor(inv.item);
      expect(settlements.map((x) => [x.amount, x.releasesSettlementId !== undefined])).toEqual([[6000n, false], [-6000n, true]]);
      expect(settlements[1]!.releasesSettlementId).toBe(settlements[0]!.id);
      expect(await w.docs.accountBalance(o.ids.us!, o.ids.receivables!)).toBe(-6000n);

      const journals = await w.count("journal");
      expect(saved(await w.service.void(inv.id, 1, o.ids.michael!)).record).toEqual(first.record);
      expect([await w.count("journal"), await w.count("settlement")]).toEqual([journals, 2]);
    });
  });

  describe("Postgres: a void releases by the same path as a release, on dates that are open (review of #77)", () => {
    it("a euro invoice paid at another rate: the realized difference is reversed with the release", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const fx = randomUUID();
      const made = await o.commands.execute({ key: "vd-fx", principalId: o.ids.michael!, command: { type: "account.create", account: { id: fx, code: "7900", name: "Realized currency gains and losses", type: "expense", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } } });
      expect(made.status).toBe("done");
      const service = new DocumentService(w.docs, o.engine, { now: () => "2026-12-03T20:00:00.000Z", realizedFxAccountId: fx });
      const payments = new PaymentService(w.docs, o.engine, { realizedFxAccountId: fx });
      const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { ...w.header, entityId: o.ids.uk!, currency: "EUR" }, lines: [{ ...w.lines[0]!, unitPrice: "1200.00" }] }));
      saved(await service.approve(d.documentId, 1, o.ids.michael!));
      const [item] = await w.docs.openItemsFor(d.documentId);
      const pay = await payments.record({
        key: "eur", principalId: o.ids.michael!, entityId: o.ids.uk!, partyId: w.acme, role: "customer", direction: "in", date: "2026-12-10", currency: "EUR", amount: "1200.00",
        via: { accountId: o.ids.cash!, amount: "1020.00" }, applications: [{ itemId: item!.item.id, amount: "1200.00" }],
      });
      expect(pay.status).toBe("posted");
      const fxNet = async () => (await db.pool.query("select coalesce(sum(functional_amount), 0)::text as n from journal_line where org_id = $1 and account_id = $2", [o.orgId, fx])).rows[0]!.n as string;
      expect(await fxNet()).toBe("-1800");
      saved(await service.void(d.documentId, 1, o.ids.michael!));
      expect(await fxNet()).toBe("0");
      const { rows } = await db.pool.query("select settlement_date::text as d from settlement where org_id = $1 and releases_settlement_id is not null", [o.orgId]);
      expect(rows.map((r) => r.d)).toEqual(["2026-12-10"]);
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (a: string) => setup.account(a) }))).toEqual([]);
    });

    it("a plain receipt in a January closed since: the release moves to the first open day", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const run = async (key: string, command: SetupCommand) => expect((await o.commands.execute({ key, principalId: o.ids.michael!, command })).status).toBe("done");
      await run("vd-2027", { type: "calendar.addYear", calendarId: o.ids.cal!, fiscalYear: 2027 });
      const period = (n: number) => o.store.setup().then((s) => s.periods(o.ids.cal!).find((p) => p.fiscalYear === 2027 && p.number === n)!.id);
      const [jan, feb] = [await period(1), await period(2)];
      for (const [i, p] of [jan, feb].entries()) await run(`vd-open-${i}`, { type: "period.setStatus", entityId: o.ids.us!, periodId: p, module: "gl", status: "open" });
      const inv = await w.invoice();
      const pay = await w.payments.record({
        key: "jan", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: w.acme, role: "customer", direction: "in", date: "2027-01-05", currency: "USD", amount: "100.00",
        via: { accountId: o.ids.cash! }, applications: [{ itemId: inv.item, amount: "100.00" }],
      });
      expect(pay.status).toBe("posted");
      await run("vd-close", { type: "period.setStatus", entityId: o.ids.us!, periodId: jan, module: "gl", status: "closed" });
      saved(await w.service.void(inv.id, 1, o.ids.michael!));
      const { rows } = await db.pool.query("select settlement_date::text as d from settlement where org_id = $1 and releases_settlement_id is not null", [o.orgId]);
      expect(rows.map((r) => r.d)).toEqual(["2027-02-01"]);
    });
  });

  describe("Postgres: a document with two items: a correction reaches the item the document stands on now (review of #77, B1)", () => {
    // The second item is opened on an earlier date than the first, so ordering items by date puts
    // the old, closed item last.
    const setupTwo = async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const northwind = randomUUID();
      const made = await o.commands.execute({ key: "vd-party-2", principalId: o.ids.michael!, command: { type: "party.create", party: { id: northwind, name: "Northwind", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 10 }] } } });
      expect(made.status).toBe("done");
      const late = { ...w.header, documentDate: "2026-12-10" };
      const id = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: late, lines: w.lines })).documentId;
      saved(await w.service.approve(id, 1, o.ids.michael!));
      const [old] = await w.docs.openItemsFor(id);
      const live = async () => (await w.docs.openItemsFor(id)).filter((i) => i.open !== 0n);
      const dueRows = async (itemId: string) => (await db.pool.query("select due_date::text as d from open_item_due_date where item_id = $1 order by document_version", [itemId])).rows.map((r) => r.d as string);
      return { o, w, northwind, id, old: old!.item.id, live, dueRows };
    };

    it("approved, unapproved and approved again with an earlier date: a new due date goes to the new item", async () => {
      const { o, w, id, old, live, dueRows } = await setupTwo();
      saved(await w.service.unapprove(id, 1, o.ids.michael!));
      saved(await w.service.saveDraft({ documentId: id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: w.header, lines: w.lines }));
      saved(await w.service.approve(id, 2, o.ids.michael!));
      const [now] = await live();
      saved(await w.service.correct(w.edit(id, { expectedVersion: 2, header: { ...w.header, dueDate: "2027-02-01" } })));
      expect([await dueRows(now!.item.id), await dueRows(old)]).toEqual([["2027-02-01"], []]);
      expect((await live()).map((i) => i.item.dueDate)).toEqual(["2027-02-01"]);
    });

    it("after a change of party and an earlier date: a new due date, then a new amount, go to the new party's item", async () => {
      const { o, w, northwind, id, old, live, dueRows } = await setupTwo();
      const edit = (version: number, extra: Partial<SaveDraftRequest["header"]>, unitPrice = "100.00") =>
        w.edit(id, { expectedVersion: version, header: { ...w.header, partyId: northwind, ...extra }, lines: [{ ...w.lines[0]!, unitPrice }] });
      saved(await w.service.correct(edit(1, {})));
      const [now] = await live();
      expect(now!.item.partyId).toBe(northwind);
      saved(await w.service.correct(edit(2, { dueDate: "2027-02-01" })));
      expect([await dueRows(now!.item.id), await dueRows(old)]).toEqual([["2027-02-01"], []]);
      saved(await w.service.correct(edit(3, { dueDate: "2027-02-01" }, "90.00")));
      expect((await live()).map((i) => [i.item.id, i.open])).toEqual([[now!.item.id, 9000n]]);
      const reader = await o.store.reader();
      const setup = await o.store.setup();
      expect(checkInvariants(Object.assign(reader, { account: (a: string) => setup.account(a) }))).toEqual([]);
    });
  });

  describe("Postgres: a due-date correction reaches the open item as dated history (#36 M8)", () => {
    it("writes one history row with the version, leaves open_item and the journals alone, and replays", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const inv = await w.invoice();
      const journals = await w.count("journal");
      const change = w.edit(inv.id, { header: { ...w.header, dueDate: "2027-02-01" } });
      const first = saved(await w.service.correct(change));
      expect(first.current.header.dueDate).toBe("2027-02-01");
      expect((await w.docs.openItemsFor(inv.id)).map((i) => i.item.dueDate)).toEqual(["2027-02-01"]);
      expect(await w.docs.dueDatesFor(inv.item)).toMatchObject([
        { dueDate: "2027-01-02" },
        { dueDate: "2027-02-01", documentVersion: 2, postingId: expect.any(String), recordedAt: expect.any(String) },
      ]);
      // The item's own row keeps the date it was opened with, and nothing posted.
      const { rows } = await db.pool.query("select due_date::text from open_item where id = $1", [inv.item]);
      expect([rows[0]!.due_date, await w.count("journal")]).toEqual(["2027-01-02", journals]);

      expect(saved(await w.service.correct(change)).record).toEqual(first.record);
      expect(await w.count("open_item_due_date")).toBe(1);

      // A memo-only change writes no row; a later amount change keeps the corrected due date on the same item.
      saved(await w.service.correct(w.edit(inv.id, { expectedVersion: 2, header: { ...w.header, dueDate: "2027-02-01", memo: "Per call" } })));
      expect(await w.count("open_item_due_date")).toBe(1);
      saved(await w.service.correct(w.edit(inv.id, { expectedVersion: 3, header: { ...w.header, dueDate: "2027-03-01" }, lines: [{ ...w.lines[0]!, unitPrice: "90.00" }] })));
      const [item] = await w.docs.openItemsFor(inv.id);
      expect([item!.item.id, item!.item.dueDate, item!.open]).toEqual([inv.item, "2027-03-01", 9000n]);
      // The history reads back in order, with the version that made each change.
      expect((await w.docs.dueDatesFor(inv.item)).map((d) => [d.dueDate, d.documentVersion])).toEqual([["2027-01-02", undefined], ["2027-02-01", 2], ["2027-03-01", 4]]);
    });

    it("the database refuses to change history, or to give an item a due date from another document", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const inv = await w.invoice();
      const other = await w.invoice();
      saved(await w.service.correct(w.edit(inv.id, { header: { ...w.header, dueDate: "2027-02-01" } })));
      saved(await w.service.correct(w.edit(other.id, { header: { ...w.header, memo: "v2" } })));
      await expect(db.pool.query("update open_item_due_date set due_date = '2028-01-01' where item_id = $1", [inv.item])).rejects.toThrow(/APPEND_ONLY/);
      await expect(db.pool.query("delete from open_item_due_date where item_id = $1", [inv.item])).rejects.toThrow(/APPEND_ONLY/);
      const insert = (item: string, doc: string, version: number) => db.pool.query(
        `insert into open_item_due_date (item_id, document_id, document_version, org_id, due_date, posting_id, recorded_at)
         select $1, $2, $3, org_id, '2028-01-01', posting_id, now() from open_item_due_date where item_id = $1`, [item, doc, version]);
      // Another document's version can't move this item's due date.
      await expect(insert(inv.item, other.id, 2)).rejects.toThrow(/did not open it/);
      // A version that doesn't exist, and a second change for one version.
      await expect(insert(inv.item, inv.id, 9)).rejects.toThrow(/foreign key/);
      await expect(insert(inv.item, inv.id, 2)).rejects.toThrow(/duplicate key/);

      // A temp table named open_item, saying the other document opened the item, can't stand in for the real one.
      const c = await db.pool.connect();
      try {
        await c.query("begin");
        await c.query("create temp table open_item as select * from public.open_item where false");
        await c.query("insert into pg_temp.open_item select * from public.open_item where id = $1", [inv.item]);
        await c.query("update pg_temp.open_item set document_id = $2 where id = $1", [inv.item, other.id]);
        const forged = c.query(
          `insert into public.open_item_due_date (item_id, document_id, document_version, org_id, due_date, posting_id, recorded_at)
           select $1, $2, 2, org_id, '2028-01-01', posting_id, now() from public.open_item_due_date where item_id = $1`, [inv.item, other.id]);
        await expect(forged).rejects.toThrow(/did not open it/);
      } finally {
        await c.query("rollback");
        c.release();
      }
    });
  });
}
