// A settlement owns the journals it posted (its currency difference and the
// tax it made due). They are reversed only by releasing that settlement, and
// a release always reverses them (#64; LED-2, CLS-11).

import { describe, expect, it } from "vitest";
import { checkInvariants, reversalDraft, type DraftJournal, type OpenItem, type PostingResult, type SettlementDraft } from "../src";
import { A, CLERK, MICHAEL, UK, journal, line, post, setup } from "./fixtures";

const FX = "acct-7900";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${JSON.stringify(codes(r))}`);
  return r;
}

const eur = (id: string): OpenItem => ({ id, entityId: UK, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "EUR", openedOn: "2026-12-01" });
const eurLine = (amount: bigint, extra: object = {}) => line(A.receivables, amount, { currency: "EUR", partyId: "party-1", ...extra });
const st = (o: Partial<SettlementDraft> = {}): SettlementDraft => ({ id: "st1", entityId: UK, type: "cash", debitItemId: "d", creditItemId: "c", amount: 10000n, functionalAmount: 8333n, date: "2026-12-03", ...o });
const release = (o: Partial<SettlementDraft> = {}): SettlementDraft => st({ id: "rel", amount: -10000n, functionalAmount: -8333n, releasesSettlementId: "st1", ...o });

/**
 * A EUR invoice at 0.8350 (GBP 83.50) settled by a EUR receipt at 0.8333
 * (GBP 83.33): a 0.17 loss on the invoice's item, and a tax journal the
 * settlement owns. Journals: 0 invoice, 1 receipt, 2 difference, 3 tax.
 */
async function settled() {
  const s = setup();
  s.store.addAccount({ id: FX, code: "7900", name: "Realized currency gains and losses", type: "expense", statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1 });
  const r = posted(await s.engine.submit(post("settle", [
    journal([eurLine(10000n, { subledgerRecordId: "d" }), line(A.sales, -10000n, { currency: "EUR" })], { entityId: UK }),
    journal([line(A.eurBank, 10000n, { currency: "EUR", rate: "0.8333" }), eurLine(-10000n, { subledgerRecordId: "c", rate: "0.8333" })], { entityId: UK }),
    journal([line(FX, 0n, { functionalAmount: 17n, partyId: "party-1" }), eurLine(0n, { functionalAmount: -17n, subledgerRecordId: "d" })], { type: "settlement", entityId: UK }),
    journal([line(A.supplies, 500n), line(A.rent, -500n, { dimensions: { "dim-dept": "dept-sales" } })], { entityId: UK }),
  ], { principalId: CLERK, source: { type: "money.in" }, openItems: [eur("d"), eur("c")], settlements: [st({ differenceJournal: 2, taxJournal: 3 })] })));
  const [, , difference, tax] = r.journalIds as [string, string, string, string];
  const reversal = (id: string): DraftJournal => reversalDraft(s.store.journal(id)!);
  const submit = (key: string, journals: DraftJournal[], settlements: SettlementDraft[] = []) =>
    s.engine.submit(post(key, journals, { principalId: CLERK, source: { type: "settlement.release" }, settlements }));
  return { ...s, difference, tax, reversal, submit };
}

describe("a settlement's journals are reversed only by its release (#64)", () => {
  it("refuses a reversal of a settlement's difference journal on its own (the review's scenario)", async () => {
    const w = await settled();
    const count = w.store.allJournals().length;
    const alone = await w.engine.reverse({ journalId: w.difference, key: "alone", principalId: MICHAEL });
    // Both rules say no: the journal is the settlement's, and the item would keep 0.17 with nothing open.
    expect(codes(alone)).toEqual(["JOURNAL_OWNED_BY_SETTLEMENT", "SETTLEMENT_UNBALANCED"]);
    expect(w.store.allJournals()).toHaveLength(count);
    expect(w.store.itemBalance("d")).toEqual({ tx: 0n, functional: 0n });
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("refuses a reversal of a settlement's tax journal on its own", async () => {
    const w = await settled();
    expect(codes(await w.engine.reverse({ journalId: w.tax, key: "alone", principalId: MICHAEL }))).toEqual(["JOURNAL_OWNED_BY_SETTLEMENT"]);
  });

  it("refuses a reversal that rides along with the release of another settlement", async () => {
    const w = await settled();
    // A second, plain settlement of two new items, released together with a reversal of the first one's difference.
    posted(await w.engine.submit(post("other", [
      journal([eurLine(100n, { subledgerRecordId: "d2", rate: "0.8333" }), eurLine(-100n, { subledgerRecordId: "c2", rate: "0.8333" })], { entityId: UK }),
    ], { principalId: CLERK, source: { type: "money.in" }, openItems: [eur("d2"), eur("c2")],
      settlements: [st({ id: "st2", debitItemId: "d2", creditItemId: "c2", amount: 100n, functionalAmount: 83n })] })));
    const r = await w.submit("ride", [w.reversal(w.difference)], [release({ id: "rel2", debitItemId: "d2", creditItemId: "c2", amount: -100n, functionalAmount: -83n, releasesSettlementId: "st2" })]);
    expect(codes(r)).toEqual(["JOURNAL_OWNED_BY_SETTLEMENT", "SETTLEMENT_UNBALANCED"]);
  });

  it("refuses a release without the reversal of the original's difference journal, or of its tax journal", async () => {
    const w = await settled();
    const count = w.store.allJournals().length;
    expect(codes(await w.submit("bare", [], [release()]))).toEqual(["SETTLEMENT_RELEASE_INVALID", "SETTLEMENT_RELEASE_INVALID"]);
    expect(codes(await w.submit("no-tax", [w.reversal(w.difference)], [release()]))).toEqual(["SETTLEMENT_RELEASE_INVALID"]);
    expect(codes(await w.submit("no-diff", [w.reversal(w.tax)], [release()]))).toEqual(["SETTLEMENT_RELEASE_INVALID"]);
    expect(w.store.allJournals()).toHaveLength(count);
    expect(w.store.isReleased("st1")).toBe(false);
  });

  it("releases a settlement whose difference was reversed on its own before this rule, without reversing it twice", async () => {
    const w = await settled();
    // EUR 100.00 at 0.8350 part-settled by EUR 40.00 at 0.8333, with a 0.07 difference.
    const part = posted(await w.engine.submit(post("part", [
      journal([eurLine(10000n, { subledgerRecordId: "d3" }), line(A.sales, -10000n, { currency: "EUR" })], { entityId: UK }),
      journal([line(A.eurBank, 4000n, { currency: "EUR", rate: "0.8333" }), eurLine(-4000n, { subledgerRecordId: "c3", rate: "0.8333" })], { entityId: UK }),
      journal([line(FX, 0n, { functionalAmount: 7n, partyId: "party-1" }), eurLine(0n, { functionalAmount: -7n, subledgerRecordId: "d3" })], { type: "settlement", entityId: UK }),
    ], { principalId: CLERK, source: { type: "money.in" }, openItems: [eur("d3"), eur("c3")],
      settlements: [st({ id: "st3", debitItemId: "d3", creditItemId: "c3", amount: 4000n, functionalAmount: 3333n, differenceJournal: 2 })] })));
    // Data from before #64: the difference reversed on its own, with the settlement still standing.
    const owning = w.store.settlementsOwning;
    w.store.settlementsOwning = () => [];
    posted(await w.engine.reverse({ journalId: part.journalIds[2]!, key: "legacy", principalId: MICHAEL }));
    w.store.settlementsOwning = owning;
    // Reversing it again is refused, so the release goes without it: nothing is left to reverse.
    const rel3 = release({ id: "rel3", debitItemId: "d3", creditItemId: "c3", amount: -4000n, functionalAmount: -3333n, releasesSettlementId: "st3" });
    expect(codes(await w.submit("twice", [w.reversal(part.journalIds[2]!)], [rel3]))).toContain("JOURNAL_ALREADY_REVERSED");
    posted(await w.submit("legacy-release", [], [rel3]));
    expect([w.store.itemBalance("d3"), w.store.itemBalance("c3")]).toEqual([{ tx: 10000n, functional: 8350n }, { tx: -4000n, functional: -3333n }]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("releases with both reversals, and then refuses to reverse those reversals", async () => {
    const w = await settled();
    const r = posted(await w.submit("release", [w.reversal(w.difference), w.reversal(w.tax)], [release()]));
    expect([w.store.itemBalance("d"), w.store.itemBalance("c")]).toEqual([{ tx: 10000n, functional: 8350n }, { tx: -10000n, functional: -8333n }]);
    expect(checkInvariants(w.store)).toEqual([]);
    // Posting the difference again by reversing its reversal would put it on an item that is no longer settled.
    for (const id of r.journalIds) {
      expect(codes(await w.engine.reverse({ journalId: id, key: `again-${id}`, principalId: MICHAEL }))).toEqual(["JOURNAL_OWNED_BY_SETTLEMENT"]);
    }
  });
});

describe("the checker: an item at zero in its own currency holds no home-currency value (#64, CLS-11)", () => {
  it("reports an item at tx 0 that still carries functional value", async () => {
    const w = await settled();
    expect(checkInvariants(w.store)).toEqual([]);
    // The state the lone reversal used to leave: the difference undone, the settlement still standing.
    w.store.tamperForTest(w.difference, (j) => ({ ...j, lines: j.lines.map((l) => ({ ...l, functionalAmount: 0n, reportingAmount: 0n })) }));
    const failures = checkInvariants(w.store);
    expect(failures.some((f) => f.includes("item d") && f.includes("17"))).toBe(true);
  });

  it("stays quiet on part-settled foreign items and on items open at their own rates", async () => {
    const w = await settled();
    posted(await w.engine.submit(post("part", [
      journal([eurLine(10000n, { subledgerRecordId: "d3" }), line(A.sales, -10000n, { currency: "EUR" })], { entityId: UK }),
      journal([line(A.eurBank, 4000n, { currency: "EUR", rate: "0.8333" }), eurLine(-4000n, { subledgerRecordId: "c3", rate: "0.8333" })], { entityId: UK }),
      journal([line(FX, 0n, { functionalAmount: 7n, partyId: "party-1" }), eurLine(0n, { functionalAmount: -7n, subledgerRecordId: "d3" })], { type: "settlement", entityId: UK }),
    ], { principalId: CLERK, source: { type: "money.in" }, openItems: [eur("d3"), eur("c3")],
      settlements: [st({ id: "st3", debitItemId: "d3", creditItemId: "c3", amount: 4000n, functionalAmount: 3333n, differenceJournal: 2 })] })));
    expect(w.store.itemBalance("d3")).toEqual({ tx: 6000n, functional: 5010n });
    expect(checkInvariants(w.store)).toEqual([]);
  });
});
