// Revaluation of balances with no open items on Postgres (LED-9): a euro bank
// account in a US entity moves to its closing-rate value with no reversal,
// under banking; a euro loan under the general ledger; a rerun reverses the
// earlier run; tax accounts are left out. As in memory.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { RevaluationService, checkInvariants, type Id, type RevaluationResult, type SetupCommand } from "@flexy/ledger";
import type { SqlPool } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase } from "./support";

const JOB = "revaluation.balances";
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function done(r: RevaluationResult): Extract<RevaluationResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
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

  async function world() {
    const o = await newOrg(db.pool);
    const ids: Record<string, string> & { loan: Id; vat: Id; unrealized: Id } = { ...o.ids, loan: randomUUID(), vat: randomUUID(), unrealized: randomUUID() };
    let n = 0;
    const run = async (command: SetupCommand) => {
      const r = await o.commands.execute({ key: `bal-${n++}`, principalId: o.ids.michael!, command });
      if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`);
    };
    const acct = (id: string, code: string, type: "liability" | "expense", extra: object = {}) =>
      run({ type: "account.create", account: { id, code, name: `Account ${code}`, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } });
    await acct(ids.loan, "2500", "liability", { fixedCurrency: "EUR" });
    await acct(ids.vat, "2200", "liability");
    await acct(ids.unrealized, "7910", "expense");
    await run({ type: "account.update", accountId: ids.eurBank!, changes: { detailType: "bank" } });
    await run({ type: "entity.update", entityId: ids.us!, changes: { unrealizedFxAccountId: ids.unrealized } });
    await run({ type: "taxCode.create", code: "VAT20", name: "VAT 20%", kind: "taxable", components: [{ id: "vat", name: "VAT", authority: "HMRC", accountId: ids.vat, rates: [{ from: "2020-01-01", rate: "0.2" }] }] });
    await run({ type: "rate.add", rate: { from: "EUR", to: "USD", date: "2026-12-31", type: "daily", rate: "1.0700", source: "test" } });
    const service = new RevaluationService(o.store, o.engine);
    const revalue = (key: string) => service.revalueBalances({ key, principalId: o.ids.michael!, entityId: ids.us!, periodId: ids.dec! });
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
    return { o, ids, revalue, euros, balance, clean };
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
  });
}
