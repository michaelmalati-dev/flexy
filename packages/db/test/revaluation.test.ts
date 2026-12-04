// Period-end revaluation on Postgres (LED-9): the monetary flag and the
// entity's unrealized currency account are stored (migration 0030); a run is
// stored with what it read, numbered under the entity's lock; its parts post
// under natural keys; a retry replays and a rerun reverses the earlier run;
// two runs at once leave one run standing; and the recheck under the locks
// sees a back-dated posting, as in memory.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  RevaluationService, checkInvariants, revaluationPartKey,
  type DraftLine, type Id, type PostingResult, type RevaluationResult, type SetupCommand,
} from "@flexy/ledger";
import { DocumentService, PaymentService } from "@flexy/documents";
import { PgDocumentStore, type SqlPool } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase } from "./support";

const JOB = "revaluation.open_items";
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function codes(r: PostingResult | RevaluationResult | { status: string; errors?: { code: string }[] }): string[] {
  return r.status === "refused" ? (r as { errors: { code: string }[] }).errors.map((e) => e.code) : [];
}
function done(r: RevaluationResult): Extract<RevaluationResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
}

if (!DATABASE_URL) {
  describe("Postgres revaluation", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());
  // Direct reads go through the owner's pool where the harness has one (#86); the stores use db.pool.
  const direct: SqlPool = (db as unknown as { owner?: SqlPool }).owner ?? db.pool;

  /** newOrg plus payables, deposits and an unrealized account, a party, 2027 with January open, and a Dec 31 rate. */
  async function world(options: { partSize?: number } = {}) {
    const o = await newOrg(db.pool);
    const ids: Record<string, string> & { ap: Id; deposits: Id; unrealized: Id; party: Id } = {
      ...o.ids, ap: randomUUID(), deposits: randomUUID(), unrealized: randomUUID(), party: randomUUID(),
    };
    let n = 0;
    const run = async (command: SetupCommand) => {
      const r = await o.commands.execute({ key: `reval-${n++}`, principalId: o.ids.michael!, command });
      if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`);
    };
    const acct = (id: string, code: string, type: "asset" | "liability" | "expense", extra: object = {}) =>
      run({ type: "account.create", account: { id, code, name: `Account ${code}`, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } });
    await acct(ids.ap, "2000", "liability", { controlSubledger: "payables" });
    await acct(ids.deposits, "2300", "liability", { controlSubledger: "customer_deposits" });
    await acct(ids.unrealized, "7910", "expense");
    await run({ type: "entity.update", entityId: ids.uk!, changes: { unrealizedFxAccountId: ids.unrealized } });
    await run({ type: "party.create", party: { id: ids.party, name: "Euro Supplies", roles: [
      { role: "customer", controlAccountId: ids.receivables!, termsDays: 30 }, { role: "supplier", controlAccountId: ids.ap, termsDays: 30 },
    ] } });
    await run({ type: "calendar.addYear", calendarId: ids.cal!, fiscalYear: 2027 });
    const jan = (await o.store.setup()).periods(ids.cal!).find((p) => p.fiscalYear === 2027 && p.number === 1)!.id;
    await run({ type: "period.setStatus", entityId: ids.uk!, periodId: jan, module: "gl", status: "open" });
    await run({ type: "rate.add", rate: { from: "EUR", to: "GBP", date: "2026-12-31", type: "daily", rate: "0.8420", source: "test" } });
    await run({ type: "rate.add", rate: { from: "EUR", to: "GBP", date: "2027-01-15", type: "daily", rate: "0.8500", source: "test" } });
    const service = new RevaluationService(o.store, o.engine, { partSize: options.partSize });
    const revalue = (key: string) => service.revalueOpenItems({ key, principalId: o.ids.michael!, entityId: ids.uk!, periodId: ids.dec! });
    /** Opens a euro item in the UK entity: the control line names it, the other side goes to software. */
    const openItem = async (key: string, amount: bigint, account: Id = ids.receivables!, date = "2026-12-03") => {
      const id = randomUUID();
      const r = await o.engine.submit({
        mode: "post", key, principalId: o.ids.michael!, source: { type: "test.document", id: key },
        openItems: [{ id, entityId: ids.uk!, partyId: ids.party, controlAccountId: account, subledger: account === ids.ap ? "payables" : "receivables", currency: "EUR", openedOn: date }],
        journals: [{ entityId: ids.uk!, effectiveDate: date, lines: [
          { accountId: account, amount, currency: "EUR", partyId: ids.party, subledgerRecordId: id },
          { accountId: ids.software!, amount: -amount, currency: "EUR" },
        ] }],
      });
      if (r.status !== "posted") throw new Error(show(r));
      return id;
    };
    /** A line on an item at the item's own rate, against the euro bank. */
    const moveItem = (key: string, itemId: Id, amount: bigint, date: string) => o.engine.submit({
      mode: "post", key, principalId: o.ids.michael!, source: { type: "test.receipt", id: key },
      journals: [{ entityId: ids.uk!, effectiveDate: date, lines: [
        { accountId: ids.receivables!, amount, currency: "EUR", partyId: ids.party, subledgerRecordId: itemId, rate: "0.8350" } as DraftLine,
        { accountId: ids.eurBank!, amount: -amount, currency: "EUR", rate: "0.8350" },
      ] }],
    });
    const reader = () => o.store.reader();
    /** An item's lines through a date, in its own currency and in sterling. */
    const itemBalance = async (itemId: Id, through?: string) => {
      let tx = 0n, functional = 0n;
      for (const j of (await reader()).allJournals()) {
        if (through && j.effectiveDate > through) continue;
        for (const l of j.lines) if (l.subledgerRecordId === itemId) { tx += l.txAmount; functional += l.functionalAmount; }
      }
      return { tx, functional };
    };
    /** Revaluation journals no journal reverses. */
    const standing = async () => {
      const journals = (await reader()).allJournals();
      const reversed = new Set(journals.flatMap((j) => (j.reversesJournalId ? [j.reversesJournalId] : [])));
      return journals.filter((j) => j.type === "revaluation" && !reversed.has(j.id));
    };
    const clean = async () => {
      const setup = await o.store.setup();
      return checkInvariants(Object.assign(await reader(), { account: (id: string) => setup.account(id) }), setup.dimensions());
    };
    return { o, ids, jan, service, revalue, openItem, moveItem, itemBalance, standing, clean };
  }

  describe("Postgres revaluation (LED-9)", () => {
    it("stores the monetary flag and the entity's unrealized account, and reads them back", async () => {
      const w = await world();
      const row = async (id: Id) => (await direct.query("select monetary from account where id = $1", [id])).rows[0]!.monetary;
      expect([await row(w.ids.deposits), await row(w.ids.ap), await row(w.ids.unrealized)]).toEqual([false, true, true]);
      const setup = await w.o.store.setup();
      expect([setup.account(w.ids.deposits)!.monetary, setup.account(w.ids.ap)!.monetary]).toEqual([false, true]);
      const r = await w.o.commands.execute({ key: "flip", principalId: w.ids.michael!, command: { type: "account.update", accountId: w.ids.ap, changes: { monetary: false } } });
      expect(r.status).toBe("done");
      expect(await row(w.ids.ap)).toBe(false);
      const entity = async () => (await direct.query("select unrealized_fx_account_id from entity where id = $1", [w.ids.uk])).rows[0]!.unrealized_fx_account_id;
      expect(await entity()).toBe(w.ids.unrealized);
      expect((await w.o.store.setup()).entity(w.ids.uk!)!.unrealizedFxAccountId).toBe(w.ids.unrealized);
      const bad = await w.o.commands.execute({ key: "bad", principalId: w.ids.michael!, command: { type: "entity.update", entityId: w.ids.uk!, changes: { unrealizedFxAccountId: w.ids.receivables! } } });
      expect(codes(bad)).toEqual(["ACCOUNT_INVALID"]);
      const clear = await w.o.commands.execute({ key: "clear", principalId: w.ids.michael!, command: { type: "entity.update", entityId: w.ids.uk!, changes: { unrealizedFxAccountId: undefined } } });
      expect(clear.status).toBe("done");
      expect(await entity()).toBeNull();
    });

    it("revalues, keeps the run with what it read, replays a retry, and a rerun reverses the earlier run", async () => {
      const w = await world();
      const inv = await w.openItem("inv", 100000n);
      const first = done(await w.revalue("dec"));
      expect([first.runNumber, first.parts, first.journalIds.length]).toEqual([1, 1, 2]);
      expect(await w.itemBalance(inv, "2026-12-31")).toEqual({ tx: 100000n, functional: 84200n });
      expect(await w.itemBalance(inv)).toEqual({ tx: 100000n, functional: 83500n });
      const { rows: runs } = await direct.query("select run_number, parts, read_through, rates->'EUR'->>'rate' as rate from revaluation_run where org_id = $1", [w.o.orgId]);
      expect(runs).toEqual([{ run_number: 1, parts: 1, read_through: "1", rate: "0.842" }]);
      const { rows: positions } = await direct.query("select item_id, tx_amount, functional_amount, part from revaluation_position where org_id = $1", [w.o.orgId]);
      expect(positions).toEqual([{ item_id: inv, tx_amount: "100000", functional_amount: "83500", part: 1 }]);
      // The part sits under its natural key; a retry replays it all.
      expect((await w.o.store.loadPosting("natural", revaluationPartKey(JOB, w.ids.uk!, w.ids.dec!, 1, 1)))?.journalIds).toEqual(first.journalIds);
      const retry = done(await w.revalue("dec"));
      expect([retry.runId, retry.journalIds, retry.replay]).toEqual([first.runId, first.journalIds, true]);
      // A bill dated in December arrives; the rerun reverses run 1 and posts run 2.
      const bill = await w.openItem("bill", -120000n, w.ids.ap, "2026-12-10");
      const second = done(await w.revalue("dec-again"));
      expect(second.runNumber).toBe(2);
      expect(second.reversalJournalIds).toHaveLength(2);
      // Its two parts (receivables, payables), each a journal and its day-one journal.
      expect((await w.standing()).map((j) => j.source.id)).toEqual([second.runId, second.runId, second.runId, second.runId]);
      expect(await w.itemBalance(bill, "2026-12-31")).toEqual({ tx: -120000n, functional: -101040n });
      expect(await w.itemBalance(inv, "2026-12-31")).toEqual({ tx: 100000n, functional: 84200n });
      expect(await w.clean()).toEqual([]);
    });

    it("the same journals as the memory store's run: amounts, dates, modules and items", async () => {
      const w = await world();
      const inv = await w.openItem("inv", 100000n);
      const bill = await w.openItem("bill", -120000n, w.ids.ap);
      const r = done(await w.revalue("dec"));
      const journals = (await w.o.store.reader()).allJournals().filter((j) => r.journalIds.includes(j.id))
        .sort((x, y) => (x.module + x.effectiveDate < y.module + y.effectiveDate ? -1 : 1));
      expect(journals.map((j) => [j.module, j.effectiveDate, j.lines.map((l) => [l.subledgerRecordId ?? l.accountId, l.txAmount, l.functionalAmount, l.reportingAmount])])).toEqual([
        ["payables", "2026-12-31", [[bill, 0n, -840n, 0n], [w.ids.unrealized, 0n, 840n, 0n]]],
        ["payables", "2027-01-01", [[bill, 0n, 840n, 0n], [w.ids.unrealized, 0n, -840n, 0n]]],
        ["receivables", "2026-12-31", [[inv, 0n, 700n, 0n], [w.ids.unrealized, 0n, -700n, 0n]]],
        ["receivables", "2027-01-01", [[inv, 0n, -700n, 0n], [w.ids.unrealized, 0n, 700n, 0n]]],
      ]);
    });

    it("refuses when the next period is closed, and keeps nothing", async () => {
      const w = await world();
      await w.openItem("inv", 100000n);
      const close = await w.o.commands.execute({ key: "close-jan", principalId: w.ids.michael!, command: { type: "period.setStatus", entityId: w.ids.uk!, periodId: w.jan, module: "gl", status: "closed" } });
      expect(close.status).toBe("done");
      expect(codes(await w.revalue("dec"))).toEqual(["PERIOD_CLOSED"]);
      const count = async (table: string) => Number((await direct.query(`select count(*) as n from ${table} where org_id = $1`, [w.o.orgId])).rows[0]!.n);
      expect([await count("revaluation_run"), (await w.standing()).length]).toEqual([0, 0]);
    });

    it("two runs at once with different keys: one run's journals stand, once", async () => {
      const w = await world({ partSize: 1 });
      const a = await w.openItem("a", 100000n);
      const b = await w.openItem("b", 50000n);
      const results = await Promise.all([w.revalue("one"), w.revalue("two")]);
      // The later run always wins; the earlier one either finished first (and was reversed) or was refused.
      for (const r of results) if (r.status === "refused") expect(codes(r)).toEqual(["REVALUATION_SUPERSEDED"]);
      const winner = results.flatMap((r) => (r.status === "posted" ? [r] : [])).sort((x, y) => y.runNumber - x.runNumber)[0]!;
      expect(winner.runNumber).toBe(2);
      const stand = await w.standing();
      expect(stand).toHaveLength(4);
      expect(new Set(stand.map((j) => j.source.id))).toEqual(new Set([winner.runId]));
      expect(await w.itemBalance(a, "2026-12-31")).toEqual({ tx: 100000n, functional: 84200n });
      expect(await w.itemBalance(b, "2026-12-31")).toEqual({ tx: 50000n, functional: 42100n });
      expect(await w.clean()).toEqual([]);
    });

    it("two runs at once with the same key: one run, its journals posted once", async () => {
      const w = await world({ partSize: 1 });
      await w.openItem("a", 100000n);
      await w.openItem("b", 50000n);
      const [x, y] = await Promise.all([w.revalue("same"), w.revalue("same")]);
      expect(done(x!).runId).toBe(done(y!).runId);
      expect(done(x!).journalIds).toEqual(done(y!).journalIds);
      const count = Number((await direct.query("select count(*) as n from revaluation_run where org_id = $1", [w.o.orgId])).rows[0]!.n);
      expect([count, (await w.standing()).length]).toEqual([1, 4]);
    });

    it("a back-dated posting on an item the run read, landing before a part commits, refuses the part", async () => {
      const w = await world({ partSize: 1 });
      await w.openItem("a", 100000n);
      const b = await w.openItem("b", 50000n);
      const commit = w.o.store.commit.bind(w.o.store);
      let fired = false;
      w.o.store.commit = async (plan, work) => {
        if (!fired && plan.keys.some((k) => k.key === revaluationPartKey(JOB, w.ids.uk!, w.ids.dec!, 1, 2))) {
          fired = true;
          expect((await w.moveItem("late", b, -10000n, "2026-12-20")).status).toBe("posted");
        }
        return commit(plan, work);
      };
      expect(codes(await w.revalue("dec"))).toEqual(["REVALUATION_STALE"]);
      const again = done(await w.revalue("dec-again"));
      expect(again.runNumber).toBe(2);
      expect(await w.itemBalance(b, "2026-12-31")).toEqual({ tx: 40000n, functional: 33680n });
      expect(await w.clean()).toEqual([]);
    });

    it("the euro bill end to end: 8.40 at month end, undone on Jan 1, paid at 0.8500 with an 18.00 realized loss", async () => {
      const w = await world();
      const docs = new PgDocumentStore(db.pool, w.o.orgId);
      const service = new DocumentService(docs, w.o.engine, { now: () => "2026-12-03T20:00:00.000Z" });
      const payments = new PaymentService(docs, w.o.engine);
      const transit = randomUUID();
      const t = await w.o.commands.execute({ key: "transit", principalId: w.ids.michael!, command: { type: "account.create", account: { id: transit, code: "1050", name: "Payments in transit", type: "asset", controlSubledger: "payments_in_transit", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } } });
      expect(t.status).toBe("done");
      const d = await service.saveDraft({ kind: "invoice", direction: "purchase", principalId: w.ids.michael!, header: { entityId: w.ids.uk!, partyId: w.ids.party, documentDate: "2026-12-03", currency: "EUR" }, lines: [{ accountId: w.ids.supplies!, description: "Stock", quantity: "1", unitPrice: "1200.00" }] });
      if (d.status !== "saved") throw new Error(show(d));
      expect((await service.approve(d.documentId, 1, w.ids.michael!)).status).toBe("saved");
      const bill = (await docs.openItemsFor(d.documentId))[0]!.item.id;
      expect(await w.itemBalance(bill)).toEqual({ tx: -120000n, functional: -100200n });
      done(await w.revalue("dec"));
      expect(await w.itemBalance(bill, "2026-12-31")).toEqual({ tx: -120000n, functional: -101040n });
      expect(await w.itemBalance(bill, "2027-01-01")).toEqual({ tx: -120000n, functional: -100200n });
      const paid = await payments.record({
        key: "pay", principalId: w.ids.michael!, entityId: w.ids.uk!, partyId: w.ids.party, role: "supplier", direction: "out", date: "2027-01-15",
        currency: "EUR", amount: "1200.00", via: { accountId: transit, amount: "1020.00" }, applications: [{ itemId: bill, amount: "1200.00" }],
      });
      if (paid.status !== "posted") throw new Error(show(paid));
      const fx = (await w.o.store.reader()).allJournals().filter((j) => j.type === "settlement").flatMap((j) => j.lines);
      expect(fx.map((l) => [l.subledgerRecordId ? "bill" : l.accountId, l.functionalAmount])).toEqual([[w.ids.fx, 1800n], ["bill", -1800n]]);
      expect((await docs.openItems({ ids: [bill] }))[0]).toMatchObject({ open: 0n, openFunctional: 0n });
      expect(await w.clean()).toEqual([]);
    });
  });
}
