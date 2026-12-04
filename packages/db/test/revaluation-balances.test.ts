// Revaluation of balances with no open items on Postgres (LED-9): a euro bank
// account in a US entity moves to its closing-rate value with no reversal,
// under banking; a euro loan under the general ledger; a rerun reverses the
// earlier run; tax accounts and non-monetary accounts are left out, and an
// account nobody classified is reported; the base layer only; and runs go in
// period order. As in memory.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { RevaluationService, checkInvariants, revaluationPartKey, type Id, type RevaluationResult, type SetupCommand } from "@flexy/ledger";
import type { SqlPool } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, taxSetup } from "./support";

const JOB = "revaluation.balances";
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function done(r: RevaluationResult): Extract<RevaluationResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
}
function codes(r: RevaluationResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

if (!DATABASE_URL) {
  describe("Postgres revaluation of balances", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());
  // Direct reads go through the owner's pool where the harness has one (#86); the stores use db.pool.
  const direct: SqlPool = (db as unknown as { owner?: SqlPool }).owner ?? db.pool;

  async function world(options: { partSize?: number } = {}) {
    const o = await newOrg(db.pool);
    const ids: Record<string, string> & { loan: Id; vat: Id; unrealized: Id } = { ...o.ids, loan: randomUUID(), vat: randomUUID(), unrealized: randomUUID() };
    let n = 0;
    const run = async (command: SetupCommand) => {
      const r = await o.commands.execute({ key: `bal-${n++}`, principalId: o.ids.michael!, command });
      if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`);
    };
    const acct = (id: string, code: string, type: "liability" | "expense", extra: object = {}) =>
      run({ type: "account.create", account: { id, code, name: `Account ${code}`, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } });
    await acct(ids.loan, "2500", "liability", { fixedCurrency: "EUR", detailType: "loan" });
    await acct(ids.vat, "2200", "liability");
    await acct(ids.unrealized, "7910", "expense");
    await run({ type: "account.update", accountId: ids.eurBank!, changes: { detailType: "bank" } });
    await run({ type: "entity.update", entityId: ids.us!, changes: { unrealizedFxAccountId: ids.unrealized } });
    await taxSetup(o);
    await run({ type: "taxCode.create", code: "VAT20", name: "VAT 20%", kind: "taxable", components: [{ id: "vat", name: "VAT", authority: "HMRC", accountId: ids.vat, rates: [{ from: "2020-01-01", rate: "0.2" }] }] });
    await run({ type: "rate.add", rate: { from: "EUR", to: "USD", date: "2026-12-31", type: "daily", rate: "1.0700", source: "test" } });
    await run({ type: "rate.add", rate: { from: "EUR", to: "USD", date: "2027-01-31", type: "daily", rate: "1.0800", source: "test" } });
    await run({ type: "calendar.addYear", calendarId: ids.cal!, fiscalYear: 2027 });
    const jan = (await o.store.setup()).periods(ids.cal!).find((p) => p.fiscalYear === 2027 && p.number === 1)!.id;
    await run({ type: "period.setStatus", entityId: ids.us!, periodId: jan, module: "gl", status: "open" });
    const service = new RevaluationService(o.store, o.engine, { partSize: options.partSize });
    const revalue = (key: string, periodId: Id = ids.dec!) => service.revalueBalances({ key, principalId: o.ids.michael!, entityId: ids.us!, periodId });
    /** Euros onto an account against software, at the day's rate (1.0599). */
    const euros = async (key: string, accountId: Id, amount: bigint, date = "2026-12-03", taxCode?: string) => {
      const r = await o.engine.submit({
        mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" },
        journals: [{ entityId: ids.us!, effectiveDate: date, lines: [
          { accountId, amount, currency: "EUR", taxCode }, { accountId: ids.software!, amount: -amount, currency: "EUR" },
        ] }],
      });
      if (r.status !== "posted") throw new Error(show(r));
    };
    const balance = async (accountId: Id) => {
      const { rows } = await direct.query(
        "select coalesce(sum(tx_amount), 0)::text as tx, coalesce(sum(functional_amount), 0)::text as fn from journal_line where org_id = $1 and account_id = $2",
        [o.orgId, accountId]);
      return { tx: BigInt(String(rows[0]!.tx)), functional: BigInt(String(rows[0]!.fn)) };
    };
    const clean = async () => {
      const setup = await o.store.setup();
      return checkInvariants(Object.assign(await o.store.reader(), { account: (id: string) => setup.account(id) }), setup.dimensions());
    };
    return { o, ids, jan, run, revalue, euros, balance, clean };
  }

  describe("Postgres revaluation of balances (LED-9)", () => {
    it("a euro bank account in a US entity moves to 1,070.00 under banking, a euro loan under the general ledger, with no reversal; tax accounts stay", async () => {
      const w = await world();
      await w.euros("bank", w.ids.eurBank!, 100000n);
      await w.euros("loan", w.ids.loan, -500000n);
      await w.euros("vat", w.ids.vat, -1000n, "2026-12-03", "VAT20");
      const r = done(await w.revalue("dec"));
      expect([r.runNumber, r.parts, r.journalIds.length]).toEqual([1, 2, 2]);
      const journals = (await w.o.store.reader()).allJournals().filter((j) => r.journalIds.includes(j.id));
      expect(journals.map((j) => [j.module, j.effectiveDate, j.lines.map((l) => [l.accountId, l.txAmount, l.functionalAmount, l.reportingAmount, l.subledgerRecordId])]).sort())
        .toEqual([
          ["bank", "2026-12-31", [[w.ids.eurBank, 0n, 1010n, 1010n, undefined], [w.ids.unrealized, 0n, -1010n, -1010n, undefined]]],
          ["gl", "2026-12-31", [[w.ids.loan, 0n, -5050n, -5050n, undefined], [w.ids.unrealized, 0n, 5050n, 5050n, undefined]]],
        ].sort());
      expect(await w.balance(w.ids.eurBank!)).toEqual({ tx: 100000n, functional: 107000n });
      expect(await w.balance(w.ids.vat)).toEqual({ tx: -1000n, functional: -1060n });
      const { rows } = await direct.query(
        `select r.job, r.run_number, p.item_id, p.account_id, p.currency, p.tx_amount, p.part
           from revaluation_run r join revaluation_position p on p.run_id = r.id where r.org_id = $1 order by p.position_no`, [w.o.orgId]);
      expect(rows.map((x) => [x.job, x.run_number, x.item_id, x.currency, x.tx_amount])).toEqual(
        [w.ids.eurBank, w.ids.loan].sort().map((id) => [JOB, 1, null, "EUR", id === w.ids.eurBank ? "100000" : "-500000"]));
      expect(await w.clean()).toEqual([]);
    });

    it("a rerun reverses the earlier run on its own date and posts again", async () => {
      const w = await world();
      await w.euros("bank", w.ids.eurBank!, 100000n);
      const first = done(await w.revalue("dec"));
      await w.euros("late", w.ids.eurBank!, 50000n, "2026-12-28");
      const second = done(await w.revalue("dec-again"));
      expect(second.runNumber).toBe(2);
      const reversals = (await w.o.store.reader()).allJournals().filter((j) => second.reversalJournalIds.includes(j.id));
      expect(reversals.map((j) => [j.type, j.effectiveDate, j.reversesJournalId])).toEqual([["reversal", "2026-12-31", first.journalIds[0]]]);
      // EUR 1,500.00 at 1.0700.
      expect(await w.balance(w.ids.eurBank!)).toEqual({ tx: 150000n, functional: 160500n });
      expect(await w.clean()).toEqual([]);
    });

    it("keeps equipment at its historical rate, reports an account nobody classified, and revalues the base layer only, reporting another layer (review B1, S2)", async () => {
      const w = await world();
      const kit = randomUUID(), misc = randomUUID(), tax = randomUUID();
      await w.run({ type: "account.create", account: { id: kit, code: "1600", name: "Equipment", type: "asset", detailType: "fixed_asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await w.run({ type: "account.create", account: { id: misc, code: "1700", name: "Sundry", type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await w.run({ type: "layer.create", layer: { id: tax, code: "TAX", kind: "adjustment" } });
      await w.run({ type: "period.setStatus", entityId: w.ids.us!, periodId: w.ids.dec!, module: "gl", status: "open", layerId: tax });
      await w.euros("bank", w.ids.eurBank!, 100000n);
      await w.euros("kit", kit, 1000000n);
      await w.euros("misc", misc, 50000n);
      const adj = await w.o.engine.submit({
        mode: "post", key: "tax-adj", principalId: w.ids.michael!, source: { type: "manual_journal" },
        journals: [{ entityId: w.ids.us!, layerId: tax, effectiveDate: "2026-12-03", lines: [
          { accountId: w.ids.eurBank!, amount: 50000n, currency: "EUR" }, { accountId: w.ids.software!, amount: -50000n, currency: "EUR" },
        ] }],
      });
      expect(adj.status).toBe("posted");
      const r = done(await w.revalue("dec"));
      const lines = (await w.o.store.reader()).allJournals().filter((j) => r.journalIds.includes(j.id)).flatMap((j) => j.lines);
      // The bank's base-layer EUR 1,000.00 only: +10.10.
      expect(lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([[w.ids.eurBank, 1010n], [w.ids.unrealized, -1010n]]);
      expect(r.leftAlone.map((x) => [x.reason, x.accountId, x.layerId, x.tx, x.functional])).toEqual([
        ["unclassified", misc, w.ids.base, 50000n, 52995n],
        ["layer", w.ids.eurBank, tax, 50000n, 52995n],
      ]);
      expect(await w.balance(kit)).toEqual({ tx: 1000000n, functional: 1059900n });
    });

    it("runs go in period order: none starts on an earlier period's unfinished run, and none runs once a later period has (review S1)", async () => {
      const w = await world({ partSize: 1 });
      await w.euros("bank", w.ids.eurBank!, 100000n);
      await w.euros("loan", w.ids.loan, -500000n);
      // December's part 2 meets a back-dated posting and is refused: December is half done.
      const commit = w.o.store.commit.bind(w.o.store);
      let fired = false;
      w.o.store.commit = async (plan, work) => {
        if (!fired && plan.keys.some((k) => k.key === revaluationPartKey(JOB, w.ids.us!, w.ids.dec!, 1, 2))) { fired = true; await w.euros("late", w.ids.loan, -10000n, "2026-12-20"); }
        return commit(plan, work);
      };
      expect(codes(await w.revalue("dec"))).toEqual(["REVALUATION_STALE"]);
      expect(codes(await w.revalue("jan", w.jan))).toEqual(["REVALUATION_OUT_OF_ORDER"]);
      done(await w.revalue("dec-again"));
      done(await w.revalue("jan", w.jan));
      // December can't run again now: January carries its closing values forward.
      expect(codes(await w.revalue("dec-third"))).toEqual(["REVALUATION_OUT_OF_ORDER"]);
      const runs = (await direct.query("select r.run_number, p.period_number from revaluation_run r join fiscal_period p on p.id = r.period_id where r.org_id = $1 order by p.end_date, r.run_number", [w.o.orgId])).rows;
      expect(runs.map((x) => [x.period_number, x.run_number])).toEqual([[12, 1], [12, 2], [1, 1]]);
      // EUR 1,000.00 at 1.0800.
      expect(await w.balance(w.ids.eurBank!)).toEqual({ tx: 100000n, functional: 108000n });
      expect(await w.clean()).toEqual([]);
    });
  });
}
