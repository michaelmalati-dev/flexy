// A settlement's journals are reversed only by its release, and a release
// reverses them, on Postgres as in memory (#64; LED-2, CLS-11).

import { afterAll, describe, expect, it } from "vitest";
import { PostingEngine, checkInvariants, reversalDraft, type DraftJournal, type PostingResult, type SettlementDraft } from "@flexy/ledger";
import { PgLedgerStore, type SqlPool } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

/** A EUR invoice at 0.8350 settled by a EUR receipt at 0.8333: a 0.17 loss, and a tax journal the settlement owns. */
async function settled(o: Org) {
  const i = o.ids;
  const party = crypto.randomUUID();
  const pr = await o.commands.execute({ key: "party", principalId: i.michael!, command: { type: "party.create", party: { id: party, name: "Acme", roles: [{ role: "customer", controlAccountId: i.receivables!, termsDays: 30 }] } } });
  expect(pr.status).toBe("done");
  const item = (id: string) => ({ id, entityId: i.uk!, partyId: party, controlAccountId: i.receivables!, subledger: "receivables", currency: "EUR", openedOn: "2026-12-01" });
  const d = crypto.randomUUID(), c = crypto.randomUUID(), st1 = crypto.randomUUID();
  const ar = (amount: bigint, itemId: string, extra: object = {}) => ({ accountId: i.receivables!, amount, currency: "EUR", partyId: party, subledgerRecordId: itemId, ...extra });
  const r = await o.engine.submit({
    mode: "post", key: "settle", principalId: i.controller!, source: { type: "money.in" }, openItems: [item(d), item(c)],
    settlements: [{ id: st1, entityId: i.uk!, type: "cash", debitItemId: d, creditItemId: c, amount: 10000n, functionalAmount: 8333n, date: "2026-12-03", differenceJournal: 2, taxJournal: 3 }],
    journals: [
      { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [ar(10000n, d), { accountId: i.software!, amount: -10000n, currency: "EUR" }] },
      { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [{ accountId: i.eurBank!, amount: 10000n, currency: "EUR", rate: "0.8333" }, ar(-10000n, c, { rate: "0.8333" })] },
      { entityId: i.uk!, effectiveDate: "2026-12-03", type: "settlement", lines: [{ accountId: i.supplies!, amount: 0n, functionalAmount: 17n, partyId: party }, ar(0n, d, { functionalAmount: -17n })] },
      { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [{ accountId: i.supplies!, amount: 500n }, { accountId: i.software!, amount: -500n }] },
    ],
  });
  if (r.status !== "posted") throw new Error(JSON.stringify(r));
  const [, , difference, tax] = r.journalIds as [string, string, string, string];
  const reversal = async (id: string): Promise<DraftJournal> => reversalDraft((await o.store.loadJournal(id))!);
  const release: SettlementDraft = { id: crypto.randomUUID(), entityId: i.uk!, type: "cash", debitItemId: d, creditItemId: c, amount: -10000n, functionalAmount: -8333n, date: "2026-12-03", releasesSettlementId: st1 };
  const submit = (key: string, journals: DraftJournal[], settlements: SettlementDraft[] = []) =>
    o.engine.submit({ mode: "post", key, principalId: i.controller!, source: { type: "settlement.release" }, journals, settlements });
  return { difference, tax, reversal, release, submit };
}

if (!DATABASE_URL) {
  describe("Postgres settlement integrity", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres settlement integrity (#64)", () => {
    it("refuses a lone reversal of a settlement's difference or tax journal", async () => {
      const o = await newOrg(db.pool);
      const w = await settled(o);
      expect(codes(await o.engine.reverse({ journalId: w.difference, key: "d", principalId: o.ids.michael! }))).toEqual(["JOURNAL_OWNED_BY_SETTLEMENT", "SETTLEMENT_UNBALANCED"]);
      expect(codes(await o.engine.reverse({ journalId: w.tax, key: "t", principalId: o.ids.michael! }))).toEqual(["JOURNAL_OWNED_BY_SETTLEMENT"]);
      const reader = await o.store.reader();
      expect(reader.allJournals()).toHaveLength(4);
      expect(checkInvariants(reader)).toEqual([]);
    });

    it("refuses a release without the original's reversals, then releases with them", async () => {
      const o = await newOrg(db.pool);
      const w = await settled(o);
      expect(codes(await w.submit("bare", [], [w.release]))).toEqual(["SETTLEMENT_RELEASE_INVALID", "SETTLEMENT_RELEASE_INVALID"]);
      expect(codes(await w.submit("no-tax", [await w.reversal(w.difference)], [w.release]))).toEqual(["SETTLEMENT_RELEASE_INVALID"]);
      const r = await w.submit("release", [await w.reversal(w.difference), await w.reversal(w.tax)], [w.release]);
      expect(codes(r)).toEqual([]);
      if (r.status !== "posted") throw new Error(r.status);
      // The reversals stand: reversing one would post the difference again with nothing settled.
      expect(codes(await o.engine.reverse({ journalId: r.journalIds[0]!, key: "again", principalId: o.ids.michael! }))).toEqual(["JOURNAL_OWNED_BY_SETTLEMENT"]);
      const reader = await o.store.reader();
      expect(reader.allJournals()).toHaveLength(6);
      expect(checkInvariants(reader)).toEqual([]);
    });

    it("releases a settlement whose difference was reversed on its own before this rule, without reversing it twice", async () => {
      const o = await newOrg(db.pool);
      const i = o.ids;
      const party = crypto.randomUUID();
      await o.commands.execute({ key: "party", principalId: i.michael!, command: { type: "party.create", party: { id: party, name: "Acme", roles: [{ role: "customer", controlAccountId: i.receivables!, termsDays: 30 }] } } });
      const item = (id: string) => ({ id, entityId: i.uk!, partyId: party, controlAccountId: i.receivables!, subledger: "receivables", currency: "EUR", openedOn: "2026-12-01" });
      const ar = (amount: bigint, itemId: string, extra: object = {}) => ({ accountId: i.receivables!, amount, currency: "EUR", partyId: party, subledgerRecordId: itemId, ...extra });
      // EUR 100.00 at 0.8350 part-settled by EUR 40.00 at 0.8333, with a 0.07 difference.
      const d = crypto.randomUUID(), c = crypto.randomUUID(), st = crypto.randomUUID();
      const part = await o.engine.submit({
        mode: "post", key: "part", principalId: i.controller!, source: { type: "money.in" }, openItems: [item(d), item(c)],
        settlements: [{ id: st, entityId: i.uk!, type: "cash", debitItemId: d, creditItemId: c, amount: 4000n, functionalAmount: 3333n, date: "2026-12-03", differenceJournal: 2 }],
        journals: [
          { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [ar(10000n, d), { accountId: i.software!, amount: -10000n, currency: "EUR" }] },
          { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [{ accountId: i.eurBank!, amount: 4000n, currency: "EUR", rate: "0.8333" }, ar(-4000n, c, { rate: "0.8333" })] },
          { entityId: i.uk!, effectiveDate: "2026-12-03", type: "settlement", lines: [{ accountId: i.supplies!, amount: 0n, functionalAmount: 7n, partyId: party }, ar(0n, d, { functionalAmount: -7n })] },
        ],
      });
      if (part.status !== "posted") throw new Error(JSON.stringify(part));
      // Data from before #64: a store that doesn't look up a journal's owners lets the difference be reversed on its own.
      const legacy: SqlPool = {
        query: (t, v) => db.pool.query(t, v),
        connect: async () => {
          const client = await db.pool.connect();
          return {
            release: (e?: unknown) => client.release(e as never),
            query: async (text: string, values?: unknown[]) => (/difference_journal_id = any\(/.test(text) ? { rows: [], rowCount: 0 } : client.query(text, values)),
          };
        },
      };
      const before = await new PostingEngine(new PgLedgerStore(legacy, o.orgId)).reverse({ journalId: part.journalIds[2]!, key: "legacy", principalId: i.michael! });
      expect(codes(before)).toEqual([]);
      // Reversing it again is refused, so the release goes without it: nothing is left to reverse.
      const release: SettlementDraft = { id: crypto.randomUUID(), entityId: i.uk!, type: "cash", debitItemId: d, creditItemId: c, amount: -4000n, functionalAmount: -3333n, date: "2026-12-03", releasesSettlementId: st };
      const submit = (key: string, journals: DraftJournal[]) => o.engine.submit({ mode: "post", key, principalId: i.controller!, source: { type: "settlement.release" }, journals, settlements: [release] });
      expect(codes(await submit("twice", [reversalDraft((await o.store.loadJournal(part.journalIds[2]!))!)]))).toContain("JOURNAL_ALREADY_REVERSED");
      expect(codes(await submit("legacy-release", []))).toEqual([]);
      const { rows } = await db.pool.query(
        "select subledger_record_id as id, sum(tx_amount)::text as tx, sum(functional_amount)::text as f from journal_line where org_id = $1 and subledger_record_id = any($2::uuid[]) group by 1",
        [o.orgId, [d, c]]);
      // Lines only: the invoice's item carries its own 83.50 again once the settlement (33.33) is gone.
      expect(Object.fromEntries(rows.map((r) => [r.id, [r.tx, r.f]]))).toEqual({ [d]: ["10000", "8350"], [c]: ["-4000", "-3333"] });
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("reads journals and settlements in one snapshot: a settlement that commits mid-read doesn't look like a broken item", async () => {
      const o = await newOrg(db.pool);
      const i = o.ids;
      const party = crypto.randomUUID();
      await o.commands.execute({ key: "party", principalId: i.michael!, command: { type: "party.create", party: { id: party, name: "Acme", roles: [{ role: "customer", controlAccountId: i.receivables!, termsDays: 30 }] } } });
      const item = (id: string) => ({ id, entityId: i.uk!, partyId: party, controlAccountId: i.receivables!, subledger: "receivables", currency: "EUR", openedOn: "2026-12-01" });
      const d = crypto.randomUUID(), c = crypto.randomUUID();
      const ar = (amount: bigint, itemId: string, extra: object = {}) => ({ accountId: i.receivables!, amount, currency: "EUR", partyId: party, subledgerRecordId: itemId, ...extra });
      const open = await o.engine.submit({
        mode: "post", key: "open", principalId: i.controller!, source: { type: "money.in" }, openItems: [item(d), item(c)],
        journals: [
          { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [ar(10000n, d), { accountId: i.software!, amount: -10000n, currency: "EUR" }] },
          { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [{ accountId: i.eurBank!, amount: 10000n, currency: "EUR", rate: "0.8333" }, ar(-10000n, c, { rate: "0.8333" })] },
        ],
      });
      expect(open.status).toBe("posted");
      const settle = () => o.engine.submit({
        mode: "post", key: "settle", principalId: i.controller!, source: { type: "settlement" },
        settlements: [{ id: crypto.randomUUID(), entityId: i.uk!, type: "cash", debitItemId: d, creditItemId: c, amount: 10000n, functionalAmount: 8333n, date: "2026-12-03", differenceJournal: 0 }],
        journals: [{ entityId: i.uk!, effectiveDate: "2026-12-03", type: "settlement", lines: [{ accountId: i.supplies!, amount: 0n, functionalAmount: 17n, partyId: party }, ar(0n, d, { functionalAmount: -17n })] }],
      });
      // A pool whose clients post the settlement just before the reader's read of the settlement table.
      let fired = false;
      const racy: SqlPool = {
        query: (t, v) => db.pool.query(t, v),
        connect: async () => {
          const client = await db.pool.connect();
          return {
            release: (e?: unknown) => client.release(e as never),
            query: async (text: string, values?: unknown[]) => {
              if (!fired && /from settlement where org_id = \$1\s+order by/.test(text)) {
                fired = true;
                expect((await settle()).status).toBe("posted");
              }
              return client.query(text, values);
            },
          };
        },
      };
      const reader = await new PgLedgerStore(racy, o.orgId).reader();
      expect(fired).toBe(true);
      // The reader saw the ledger as it was when it began: two journals, no settlement, nothing wrong.
      expect([reader.allJournals().length, reader.allSettlements?.().length]).toEqual([2, 0]);
      expect(checkInvariants(reader)).toEqual([]);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("the checker reads settlements: an item at zero that still carries value is reported", async () => {
      const o = await newOrg(db.pool);
      await settled(o);
      const reader = await o.store.reader();
      expect(reader.allSettlements?.()).toHaveLength(1);
      // Without its settlement, the invoice's item would be open; with none of the journals' difference, it would carry 17.
      const without = { ...reader, allJournals: () => reader.allJournals().filter((j) => j.type !== "settlement"), balanceRows: () => [], dimensionSet: reader.dimensionSet };
      expect(checkInvariants(without).some((f) => f.includes("is at zero in its own currency but still carries 17"))).toBe(true);
    });
  });
}
