// Period-end revaluation on Postgres (LED-9): the monetary flag, whether it
// was chosen, and the entity's unrealized currency account are stored
// (migrations 0030 and 0031); a run is stored with what it read, numbered
// under the entity's lock; its parts post under natural keys; a retry replays
// and a rerun reverses the earlier run as it starts, whole or not at all; two
// runs at once leave one run standing; the read takes the base layer only and
// settlements up to the period end; and the recheck under the locks sees a
// back-dated posting, as in memory.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  RevaluationService, checkInvariants, isMonetary, revaluationPartKey,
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
    const openItem = async (key: string, amount: bigint, account: Id = ids.receivables!, date = "2026-12-03", subledger?: string) => {
      const id = randomUUID();
      const r = await o.engine.submit({
        mode: "post", key, principalId: o.ids.michael!, source: { type: "test.document", id: key },
        openItems: [{ id, entityId: ids.uk!, partyId: ids.party, controlAccountId: account, subledger: subledger ?? (account === ids.ap ? "payables" : "receivables"), currency: "EUR", openedOn: date }],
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
    /** Settles a credit item against a debit item, at the debit's own rate. */
    const settle = (key: string, debitItemId: Id, creditItemId: Id, amount: bigint, functionalAmount: bigint, date: string) => o.engine.submit({
      mode: "post", key, principalId: o.ids.michael!, source: { type: "test.settlement", id: key }, journals: [],
      settlements: [{ id: randomUUID(), entityId: ids.uk!, type: "credit_note", debitItemId, creditItemId, amount, functionalAmount, date }],
    });
    const command = (key: string, c: SetupCommand) => o.commands.execute({ key, principalId: o.ids.michael!, command: c });
    return { o, ids, jan, service, revalue, openItem, moveItem, settle, command, itemBalance, standing, clean };
  }

  describe("Postgres revaluation (LED-9)", () => {
    it("stores the monetary flag and whether someone chose it, and the entity's unrealized account, and reads them back", async () => {
      const w = await world();
      const row = async (id: Id) => {
        const r = (await direct.query("select monetary, monetary_chosen from account where id = $1", [id])).rows[0]!;
        return [r.monetary, r.monetary_chosen];
      };
      // Unset: the column holds the kind's default, for readers of the table, and isn't chosen.
      expect([await row(w.ids.deposits), await row(w.ids.ap), await row(w.ids.unrealized)]).toEqual([[false, false], [true, false], [false, false]]);
      const setup = await w.o.store.setup();
      const accounts = [w.ids.deposits, w.ids.ap, w.ids.unrealized].map((id) => setup.account(id)!);
      expect(accounts.map((a) => [a.monetary, isMonetary(a)])).toEqual([[undefined, false], [undefined, true], [undefined, false]]);
      const r = await w.command("flip", { type: "account.update", accountId: w.ids.ap, changes: { monetary: false } });
      expect(r.status).toBe("done");
      expect(await row(w.ids.ap)).toEqual([false, true]);
      expect((await w.o.store.setup()).account(w.ids.ap)!.monetary).toBe(false);
      // Chosen against the kind: equipment someone marked monetary stays so.
      const kit = randomUUID();
      expect((await w.command("kit", { type: "account.create", account: {
        id: kit, code: "1600", name: "Equipment", type: "asset", detailType: "fixed_asset", monetary: true, statistical: false, activeFrom: "2020-01-01", dimensionRules: {},
      } })).status).toBe("done");
      expect([await row(kit), (await w.o.store.setup()).account(kit)!.monetary]).toEqual([[true, true], true]);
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

    it("reads settlements up to the period end: one on Dec 5 counts, one on Jan 10 doesn't (review S5)", async () => {
      const w = await world();
      const inv = await w.openItem("inv", 100000n);
      const early = await w.openItem("early", -25000n);
      const late = await w.openItem("late", -10000n);
      expect((await w.settle("dec-5", inv, early, 25000n, 20875n, "2026-12-05")).status).toBe("posted");
      expect((await w.settle("jan-10", inv, late, 10000n, 8350n, "2027-01-10")).status).toBe("posted");
      const r = done(await w.revalue("dec"));
      // EUR 750.00 open on Dec 31: 631.50 against 626.25, +5.25. The credit settled on Jan 10 is still open then: EUR 100.00, -0.70.
      const lines = (await w.o.store.reader()).allJournals().find((j) => j.id === r.journalIds[0])!.lines;
      // Items opened on one day come in ID order.
      const byId = <T extends { item_id: unknown }>(xs: T[]) => xs.sort((x, y) => (String(x.item_id) < String(y.item_id) ? -1 : 1));
      expect(byId(lines.filter((l) => l.subledgerRecordId).map((l) => ({ item_id: l.subledgerRecordId, fn: l.functionalAmount }))))
        .toEqual(byId([{ item_id: inv, fn: 525n }, { item_id: late, fn: -70n }]));
      const { rows } = await direct.query("select item_id, tx_amount, functional_amount from revaluation_position where org_id = $1", [w.o.orgId]);
      expect(byId(rows as { item_id: unknown }[])).toEqual(byId([
        { item_id: inv, tx_amount: "75000", functional_amount: "62625" },
        { item_id: late, tx_amount: "-10000", functional_amount: "-8350" },
      ]));
      expect(await w.clean()).toEqual([]);
    });

    it("revalues the base layer only, and reports other layers' balances and accounts nobody has classified, as in memory (review S3)", async () => {
      const w = await world();
      const inv = await w.openItem("inv", 100000n);
      const tax = randomUUID(), loans = randomUUID();
      expect((await w.command("layer", { type: "layer.create", layer: { id: tax, code: "TAX", kind: "adjustment" } })).status).toBe("done");
      expect((await w.command("tax-dec", { type: "period.setStatus", entityId: w.ids.uk!, periodId: w.ids.dec!, module: "gl", status: "open", layerId: tax })).status).toBe("done");
      expect((await w.command("loans", { type: "account.create", account: {
        id: loans, code: "1500", name: "Staff loans", type: "asset", controlSubledger: "staff_loans", statistical: false, activeFrom: "2020-01-01", dimensionRules: {},
      } })).status).toBe("done");
      await w.openItem("loan", 30000n, loans, "2026-12-03", "staff_loans");
      const adj = await w.o.engine.submit({
        mode: "post", key: "tax-adj", principalId: w.ids.michael!, source: { type: "test.adjustment" },
        journals: [{ entityId: w.ids.uk!, layerId: tax, effectiveDate: "2026-12-15", lines: [
          { accountId: w.ids.receivables!, amount: 50000n, currency: "EUR", partyId: w.ids.party, subledgerRecordId: inv, rate: "0.8350" },
          { accountId: w.ids.software!, amount: -50000n, currency: "EUR", rate: "0.8350" },
        ] }],
      });
      expect(adj.status).toBe("posted");
      const r = done(await w.revalue("dec"));
      const lines = (await w.o.store.reader()).allJournals().find((j) => j.id === r.journalIds[0])!.lines;
      expect(lines.map((l) => [l.subledgerRecordId ?? l.accountId, l.functionalAmount])).toEqual([[inv, 700n], [w.ids.unrealized, -700n]]);
      expect(r.leftAlone.map((x) => [x.reason, x.accountId, x.layerId, x.currency, x.tx, x.functional])).toEqual([
        ["unclassified", loans, w.ids.base, "EUR", 30000n, 25050n],
        ["layer", w.ids.receivables, tax, "EUR", 50000n, 41750n],
      ]);
    });

    it("a rerun that can't reverse the earlier run is refused whole: no run is kept, and the earlier run's journals stand (review S4)", async () => {
      const w = await world();
      const inv = await w.openItem("inv", 100000n);
      const first = done(await w.revalue("dec"));
      // A credit at the invoice's rate, settled against it in December: a rerun has nothing to revalue.
      const credit = await w.openItem("credit", -100000n);
      expect((await w.settle("settle", inv, credit, 100000n, 83500n, "2026-12-20")).status).toBe("posted");
      const close = await w.command("close-jan", { type: "period.setStatus", entityId: w.ids.uk!, periodId: w.jan, module: "gl", status: "closed" });
      expect(close.status).toBe("done");
      expect(codes(await w.revalue("dec-again"))).toEqual(["PERIOD_CLOSED"]);
      const count = Number((await direct.query("select count(*) as n from revaluation_run where org_id = $1", [w.o.orgId])).rows[0]!.n);
      expect([count, (await w.standing()).map((j) => j.id)]).toEqual([1, first.journalIds]);
    });

    // Two reruns at once, forced in each order that matters rather than hoped for (#124). A rerun
    // reverses whatever stands when its start commits, so both succeed and one run's journals stand.
    async function rerunsRacing(gate: "read" | "commit") {
      const w = await world();
      const a = await w.openItem("a", 100000n);
      const first = done(await w.revalue("one"));
      let second: RevaluationResult | undefined;
      let fired = false;
      let armed = false;
      const race = async () => { fired = true; second = await w.revalue("two"); };
      if (gate === "read") {
        // The engine has read what stands for run "three" (run 1's journals); run "three" checks its start after.
        const load = w.o.store.loadStandingRevaluationJournals.bind(w.o.store);
        w.o.store.loadStandingRevaluationJournals = async (job, entityId, periodId) => {
          const found = await load(job, entityId, periodId);
          if (!fired && armed) await race();
          return found;
        };
      } else {
        // Run "three" has built its start from what stood (run 1's journals) and is about to commit it.
        const commit = w.o.store.commit.bind(w.o.store);
        w.o.store.commit = async (plan, work) => {
          if (!fired && plan.keys.some((k) => k.key === "three")) await race();
          return commit(plan, work);
        };
      }
      armed = true;
      const third = done(await w.revalue("three"));
      const two = done(second!);
      expect([two.runNumber, third.runNumber]).toEqual([2, 3]);
      const journals = (await w.o.store.reader()).allJournals();
      const reverses = (ids: readonly string[]) => ids.map((id) => journals.find((j) => j.id === id)!.reversesJournalId);
      expect([reverses(two.reversalJournalIds), reverses(third.reversalJournalIds)]).toEqual([first.journalIds, two.journalIds]);
      expect((await w.standing()).map((j) => j.id)).toEqual(third.journalIds);
      expect(await w.itemBalance(a, "2026-12-31")).toEqual({ tx: 100000n, functional: 84200n });
      expect(await w.clean()).toEqual([]);
    }

    it("two reruns at once: the second read what stands before the first finished, then checks its start: it is built again and reverses the first's journals (#124)", async () => {
      await rerunsRacing("read");
    });

    it("two reruns at once: the second built its start before the first finished, then commits it: it reverses the first's journals (#124)", async () => {
      await rerunsRacing("commit");
    });

    it("a rerun that finds, each time it commits, that another rerun changed what stands is refused with one clear reason, as in memory (#124)", async () => {
      const w = await world();
      await w.openItem("a", 100000n);
      done(await w.revalue("one"));
      let others = 0;
      const commit = w.o.store.commit.bind(w.o.store);
      w.o.store.commit = async (plan, work) => {
        if (others < 10 && plan.keys.some((k) => k.key === "late")) { others++; done(await w.revalue(`other-${others}`)); }
        return commit(plan, work);
      };
      const r = await w.revalue("late");
      expect(codes(r)).toEqual(["REVALUATION_BUSY"]);
      expect(r.status === "refused" && r.errors[0]!.message).toMatch(/changed what stands each time .* may still be posting\. Run this one again when it has finished/);
      const runs = Number((await direct.query("select count(*) as n from revaluation_run where org_id = $1", [w.o.orgId])).rows[0]!.n);
      expect([runs, (await w.standing()).length]).toEqual([others + 1, 2]);
      expect(await w.clean()).toEqual([]);
    });

    /**
     * Run "two" is a rerun of five parts, one item each, that posts a part only when given a turn. Run
     * "three" then reruns. Each time its start reaches its commit, run "two" posts one more part first,
     * `turns` times in all; then run "two" posts the rest freely. As in memory (review of #128, P1, P3).
     */
    async function rerunWhileAnotherPosts(turns: number) {
      const w = await world({ partSize: 1 });
      const items: Id[] = [];
      for (let i = 0; i < 5; i++) items.push(await w.openItem(`inv${i}`, 10000n * BigInt(i + 1)));
      done(await w.revalue("one"));
      const queue: { go: () => void; posted: Promise<unknown> }[] = [];
      let queued: () => void = () => {};
      let free = false;
      const prefix = `${JOB}:${w.ids.uk}:${w.ids.dec}:run:2:part:`;
      const submit = w.o.engine.submit.bind(w.o.engine);
      w.o.engine.submit = async (req) => {
        if (free || req.mode !== "post" || !req.key.startsWith(prefix)) return submit(req);
        let go!: () => void;
        let posted!: (r: PostingResult) => void;
        const turn = new Promise<void>((r) => { go = r; });
        queue.push({ go, posted: new Promise<PostingResult>((r) => { posted = r; }) });
        queued();
        await turn;
        const r = await submit(req);
        posted(r);
        return r;
      };
      const waitQueued = async () => { while (!queue.length) await new Promise<void>((r) => { queued = r; }); };
      const two = w.revalue("two");
      await waitQueued();
      let given = 0;
      const commit = w.o.store.commit.bind(w.o.store);
      w.o.store.commit = async (plan, work) => {
        if (given < turns && plan.keys.some((k) => k.key === "three")) {
          given++;
          await waitQueued();
          const t = queue.shift()!;
          t.go();
          await t.posted;
        }
        return commit(plan, work);
      };
      const three = await w.revalue("three");
      free = true;
      while (queue.length) queue.shift()!.go();
      return { w, items, two: await two, three, given };
    }
    const closing = [8420n, 16840n, 25260n, 33680n, 42100n];

    it("a rerun that starts while another posts its parts, one part landing each time it reaches its commit, is told the other may still be posting; the other finishes and stands (review of #128, P1)", async () => {
      const { w, items, two, three, given } = await rerunWhileAnotherPosts(3);
      expect(given).toBe(3);
      expect(codes(three)).toEqual(["REVALUATION_BUSY"]);
      expect(three.status === "refused" && three.errors[0]!.message).toContain("may still be posting");
      const run2 = done(two);
      expect([run2.runNumber, run2.parts, run2.journalIds.length]).toEqual([2, 5, 10]);
      const runs = Number((await direct.query("select count(*) as n from revaluation_run where org_id = $1", [w.o.orgId])).rows[0]!.n);
      expect(runs).toBe(2);
      expect((await w.standing()).map((j) => j.id).sort()).toEqual([...run2.journalIds].sort());
      expect(await Promise.all(items.map(async (id) => (await w.itemBalance(id, "2026-12-31")).functional))).toEqual(closing);
      expect(await w.clean()).toEqual([]);
    });

    it("a rerun whose commit finds that one more part of another run has landed checks again under the locks, reverses that part too and wins; the other's next part is refused (review of #128, P3)", async () => {
      const { w, items, two, three, given } = await rerunWhileAnotherPosts(1);
      expect(given).toBe(1);
      const run3 = done(three);
      expect(run3.runNumber).toBe(3);
      const part1 = (await w.o.store.loadPosting("natural", revaluationPartKey(JOB, w.ids.uk!, w.ids.dec!, 2, 1)))!;
      const journals = (await w.o.store.reader()).allJournals();
      expect(run3.reversalJournalIds.map((id) => journals.find((j) => j.id === id)!.reversesJournalId).sort()).toEqual([...part1.journalIds].sort());
      expect(codes(two)).toEqual(["REVALUATION_SUPERSEDED"]);
      expect(await w.o.store.loadPosting("natural", revaluationPartKey(JOB, w.ids.uk!, w.ids.dec!, 2, 2))).toBeUndefined();
      expect((await w.standing()).map((j) => j.id).sort()).toEqual([...run3.journalIds].sort());
      expect(await Promise.all(items.map(async (id) => (await w.itemBalance(id, "2026-12-31")).functional))).toEqual(closing);
      expect(await w.clean()).toEqual([]);
    });

    it("two reruns of three parts at once, unforced, again and again: one run's journals stand, and a refusal says why (#124, review of #128)", async () => {
      for (let round = 0; round < 4; round++) {
        const w = await world({ partSize: 1 });
        const items: Id[] = [];
        for (let i = 0; i < 3; i++) items.push(await w.openItem(`inv${i}`, 10000n * BigInt(i + 1)));
        done(await w.revalue("one"));
        const results = await Promise.all([w.revalue("two"), w.revalue("three")]);
        // Both succeed; or the later start won and the earlier was superseded; or the earlier kept posting and the later was told to run again.
        for (const r of results) if (r.status === "refused") expect(["REVALUATION_SUPERSEDED", "REVALUATION_BUSY"]).toContain(codes(r).join());
        const winner = results.flatMap((r) => (r.status === "posted" ? [r] : [])).sort((x, y) => y.runNumber - x.runNumber)[0]!;
        expect((await w.standing()).map((j) => j.id).sort()).toEqual([...winner.journalIds].sort());
        expect(await Promise.all(items.map(async (id) => (await w.itemBalance(id, "2026-12-31")).functional))).toEqual(closing.slice(0, 3));
        expect(await w.clean()).toEqual([]);
      }
    }, 90_000);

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
