// The rounding and fund rules on Postgres, as in memory (#28 M1, #60, and
// the review of #68; LED-9, ENT-4). Rates come back from numeric columns and
// journals from rows, so the same scenarios are run against the real store.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, type DraftJournal, type DraftLine, type PostingResult, type SetupCommand } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [r.status];
}
const UNBALANCED = ["UNBALANCED_FUNCTIONAL", "UNBALANCED_REPORTING"];

if (!DATABASE_URL) {
  describe("Postgres rounding and funds", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  let n = 0;
  async function run(o: Org, lines: DraftLine[], extra: Partial<DraftJournal> = {}) {
    const r = await o.engine.submit({ mode: "post", key: `k-${n++}`, principalId: o.ids.michael!, source: { type: "manual_journal" },
      journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines, ...extra }] });
    const j = r.status === "posted" ? await o.store.loadJournal(r.journalIds[0]!) : undefined;
    const rounding = j?.lines.find((l) => l.engineLine === "rounding");
    return { codes: codes(r), rounding: rounding ? [rounding.functionalAmount, rounding.reportingAmount] : undefined, id: j?.id };
  }

  async function withFunds(o: Org, balancingFrom: string) {
    const fund = randomUUID(), operating = randomUUID(), grant = randomUUID(), dueFrom = randomUUID(), dueTo = randomUUID();
    const cmd = async (command: SetupCommand) => {
      const r = await o.commands.execute({ key: `f-${randomUUID()}`, principalId: o.ids.michael!, command });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    };
    await cmd({ type: "account.create", account: { id: dueFrom, code: "1900", name: "Due from other funds", type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    await cmd({ type: "account.create", account: { id: dueTo, code: "2900", name: "Due to other funds", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    await cmd({ type: "dimension.create", dimension: { id: fund, code: "FUND", name: "Fund", balancing: true, balancingFrom, dueFromAccountId: dueFrom, dueToAccountId: dueTo } });
    for (const [id, code] of [[operating, "OPERATING"], [grant, "GRANT"]] as const) {
      await cmd({ type: "dimensionValue.create", value: { id, dimensionId: fund, code, name: code, activeFrom: "1900-01-01", acceptsPostings: true } });
    }
    return { fund, op: { dimensions: { [fund]: operating } }, grant: { dimensions: { [fund]: grant } }, dueFrom, dueTo };
  }
  const clean = async (o: Org) => checkInvariants(await o.store.reader(), (await o.store.setup()).dimensions());

  describe("Postgres: the rounding line holds only rounding (LED-9)", () => {
    it("posts real rounding and refuses a real cent, in a USD entity", async () => {
      const o = await newOrg(db.pool);
      const eur = (amount: bigint): DraftLine => ({ accountId: o.ids.software!, amount, currency: "EUR" });
      const cash = (amount: bigint): DraftLine => ({ accountId: o.ids.cash!, amount });
      expect((await run(o, [{ accountId: o.ids.supplies!, amount: 1n }, eur(0n), eur(0n)])).codes).toEqual(UNBALANCED);
      // EUR 50.00 + 50.00 at 1.0599: 106.00 line by line, 105.99 as a whole.
      expect(await run(o, [eur(5000n), eur(5000n), cash(-10600n)])).toMatchObject({ codes: ["posted"], rounding: undefined });
      expect(await run(o, [eur(5000n), eur(5000n), cash(-10599n)])).toMatchObject({ codes: ["posted"], rounding: [-1n, -1n] });
      expect((await run(o, [eur(5000n), eur(5000n), cash(-10601n)])).codes).toEqual(UNBALANCED);
      // Two foreign currencies, no home line: only the nearest pound amount posts.
      const gbp = (amount: bigint): DraftLine => ({ accountId: o.ids.cash!, amount, currency: "GBP" });
      expect((await run(o, [{ accountId: o.ids.eurBank!, amount: 588n, currency: "EUR" }, gbp(-490n)])).codes).toEqual(UNBALANCED);
      expect(await run(o, [{ accountId: o.ids.eurBank!, amount: 588n, currency: "EUR" }, gbp(-491n)])).toMatchObject({ codes: ["posted"], rounding: [1n, 1n] });
      expect((await o.store.reader()).allJournals()).toHaveLength(3);
      expect(await clean(o)).toEqual([]);
    });

    it("rounds reporting currency alone where home currency balances, in a GBP entity", async () => {
      const o = await newOrg(db.pool);
      const uk = { entityId: o.ids.uk! };
      const eur = (amount: bigint): DraftLine => ({ accountId: o.ids.software!, amount, currency: "EUR" });
      // EUR 1.00 at 0.8350 is GBP 0.84 (0.835 rounds up): USD 1.06 against 1.07.
      expect(await run(o, [eur(100n), { accountId: o.ids.cash!, amount: -84n }], uk)).toMatchObject({ codes: ["posted"], rounding: [0n, 1n] });
      // The stored rates don't agree exactly; on EUR 1,000.00 that is 55 cents, which isn't rounding.
      expect((await run(o, [eur(100000n), { accountId: o.ids.cash!, amount: -83500n }], uk)).codes).toEqual(["UNBALANCED_REPORTING"]);
      // Zero lines allow nothing: EUR 40.00 is GBP 33.40, but two cents out in USD.
      const zero = (currency: string): DraftLine => ({ accountId: o.ids.supplies!, amount: 0n, currency });
      for (const pad of [[], [zero("EUR"), zero("EUR")], [zero("GBP"), zero("GBP")]]) {
        expect((await run(o, [eur(4000n), { accountId: o.ids.cash!, amount: -3340n }, ...pad], uk)).codes).toEqual(["UNBALANCED_REPORTING"]);
      }
      expect(await clean(o)).toEqual([]);
    });

    it("never rounds away a difference that other lines' rounding hides, in a GBP entity", async () => {
      const o = await newOrg(db.pool);
      const uk = { entityId: o.ids.uk! };
      const eur = (amount: bigint): DraftLine => ({ accountId: o.ids.software!, amount, currency: "EUR" });
      const gbp = (accountId: string, amount: bigint): DraftLine => ({ accountId, amount });
      // Euros that net to zero but convert to +1p, beside pounds a penny out: refused. Pounds even: the penny is rounding.
      const worthless = [eur(3n), eur(3n), eur(-6n)];
      expect((await run(o, [...worthless, gbp(o.ids.supplies!, 1000n), gbp(o.ids.cash!, -1001n)], uk)).codes).toEqual(["UNBALANCED_REPORTING"]);
      expect(await run(o, [...worthless, gbp(o.ids.supplies!, 1000n), gbp(o.ids.cash!, -1000n)], uk)).toMatchObject({ codes: ["posted"], rounding: [-1n, 0n] });
      // Euros two cents out that convert to 0p, beside a zero pound line: refused. Euros that balance: rounded.
      expect((await run(o, [eur(4n), eur(4n), eur(-3n), eur(-3n), gbp(o.ids.cash!, 0n)], uk)).codes).toEqual(["UNBALANCED_REPORTING"]);
      expect(await run(o, [eur(3333n), eur(3333n), eur(3334n), eur(-10000n), gbp(o.ids.cash!, 0n)], uk)).toMatchObject({ codes: ["posted"], rounding: [0n, -1n] });
      expect((await o.store.reader()).allJournals()).toHaveLength(2);
      expect(await clean(o)).toEqual([]);
    });
  });

  describe("Postgres: funds (ENT-4)", () => {
    it("refuses a journal out by 10.00 inside one fund, and still balances one that crosses funds", async () => {
      const o = await newOrg(db.pool);
      const f = await withFunds(o, "2026-01-01");
      const out = await run(o, [{ accountId: o.ids.supplies!, amount: 10000n, ...f.op }, { accountId: o.ids.cash!, amount: -9000n, ...f.op }]);
      expect(out.codes).toContain("UNBALANCED_FUNCTIONAL");
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
      const crossing = await run(o, [{ accountId: o.ids.supplies!, amount: 10000n, ...f.op }, { accountId: o.ids.cash!, amount: -10000n, ...f.grant }]);
      expect(crossing.codes).toEqual(["posted"]);
      const lines = (await o.store.loadJournal(crossing.id!))!.lines.filter((l) => l.engineLine === "balancing");
      expect(lines.map((l) => [l.accountId, l.functionalAmount]).sort()).toEqual([[f.dueFrom, 10000n], [f.dueTo, -10000n]].sort());
      expect(await clean(o)).toEqual([]);
    });

    it("before the start date the fund is an ordinary dimension, in every step; a mirror reversal posts after it", async () => {
      const o = await newOrg(db.pool);
      const f = await withFunds(o, "2026-12-10");
      const eur = (accountId: string, amount: bigint, dims = f.op): DraftLine => ({ accountId, amount, currency: "EUR", ...dims });
      const fx = [eur(o.ids.software!, 3333n), eur(o.ids.software!, 3333n), eur(o.ids.software!, 3334n), eur(o.ids.eurBank!, -10000n)];
      const roundingDims = async (id: string) => (await o.store.loadJournal(id))!.lines.find((l) => l.engineLine === "rounding")!.dimensions;
      const before = await run(o, fx);
      expect(before).toMatchObject({ codes: ["posted"], rounding: [-1n, -1n] });
      expect(await roundingDims(before.id!)).toEqual({});
      // From the start date the rounding line takes the journal's one fund.
      const after = await run(o, fx, { effectiveDate: "2026-12-10" });
      expect(after).toMatchObject({ codes: ["posted"], rounding: [-1n, -1n] });
      expect(await roundingDims(after.id!)).toEqual(f.op.dimensions);
      // Across two funds a rounding line per fund is needed, which isn't built (#95): refused by name.
      const crossing = [eur(o.ids.software!, 3333n), eur(o.ids.software!, 3333n), eur(o.ids.software!, 3334n, f.grant),
        eur(o.ids.eurBank!, -6666n), eur(o.ids.eurBank!, -3334n, f.grant)];
      expect((await run(o, crossing, { effectiveDate: "2026-12-10" })).codes).toContain("ROUNDING_WITH_BALANCING_DIMENSION");
      const uneven = await run(o, [{ accountId: o.ids.supplies!, amount: 10000n, ...f.op }, { accountId: o.ids.cash!, amount: -10000n }]);
      expect(uneven.codes).toEqual(["posted"]);
      const rev = await o.engine.reverse({ journalId: uneven.id!, key: "rev", principalId: o.ids.michael!, effectiveDate: "2026-12-15" });
      expect(codes(rev)).toEqual(["posted"]);
      expect(await clean(o)).toEqual([]);
    });
  });
}
