// Settlement after a revaluation (LED-9): the month-end revaluation of open
// items is undone on the first day of the next period, so a payment's
// realized difference is the payment rate against the item's original rate.
// Worked example from SPEC_REVALUATION.md: a euro bill in a sterling entity.

import { describe, expect, it } from "vitest";
import { RevaluationService, checkInvariants, trialBalance } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, DEC, MICHAEL, UK } from "../../ledger/test/fixtures";
import { ACME, AP, FX, PAPERCO, TRANSIT, world } from "./world";

const JAN = "cal:2027:1", UNREALIZED = "acct-7910";
type World = Awaited<ReturnType<typeof setup>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }

/** The documents world with an unrealized currency account on the UK entity, January open, and rates for Dec 31 and Jan 15. */
async function setup() {
  const w = await world();
  const must = async (r: Promise<{ status: string }>) => { const x = await r; if (x.status !== "done") throw new Error(show(x)); };
  await must(w.cmd({ type: "account.create", account: { id: UNREALIZED, code: "7910", name: "Unrealized currency gains and losses", type: "expense", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } }));
  await must(w.cmd({ type: "entity.update", entityId: UK, changes: { unrealizedFxAccountId: UNREALIZED } }));
  await must(w.cmd({ type: "rate.add", rate: { from: "EUR", to: "GBP", date: "2026-12-31", type: "daily", rate: "0.8420", source: "test" } }));
  await must(w.cmd({ type: "rate.add", rate: { from: "EUR", to: "GBP", date: "2027-01-15", type: "daily", rate: "0.8500", source: "test" } }));
  w.store.setPeriodStatus(UK, JAN, "open");
  const revaluation = new RevaluationService(w.store, w.engine);
  return { ...w, revaluation };
}
/** An item's lines, through a date if given: its own currency and sterling. */
function lines(w: World, itemId: string, through?: string) {
  let tx = 0n, functional = 0n;
  for (const j of w.store.allJournals()) {
    if (through && j.effectiveDate > through) continue;
    for (const l of j.lines) if (l.subledgerRecordId === itemId) { tx += l.txAmount; functional += l.functionalAmount; }
  }
  return { tx, functional };
}
function net(w: World, accountId: string, periodId?: string): bigint {
  const r = trialBalance(w.store, { entityIds: [UK], periodIds: periodId ? [periodId] : undefined }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
async function document(w: World, direction: "sales" | "purchase", amount: string) {
  const d = saved(await w.draft("invoice", direction, {
    header: { entityId: UK, partyId: direction === "sales" ? ACME : PAPERCO, documentDate: "2026-12-03", currency: "EUR" },
    lines: [{ accountId: direction === "sales" ? A.software : A.supplies, description: "Goods", quantity: "1", unitPrice: amount }],
  }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  return (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
}

describe("settlement after a revaluation (LED-9, worked example)", () => {
  it("the euro bill: 8.40 at month end, reversed on day one, paid at 0.8500 with a realized loss of 18.00", async () => {
    const w = await setup();
    // Bill approved: EUR 1,200.00 at 0.8350 is GBP 1,002.00.
    const bill = await document(w, "purchase", "1200.00");
    expect(lines(w, bill)).toEqual({ tx: -120000n, functional: -100200n });

    // Month end at 0.8420: an unrealized loss of 8.40 on the bill's item, undone on Jan 1.
    const run = await w.revaluation.revalueOpenItems({ key: "dec", principalId: MICHAEL, entityId: UK, periodId: DEC });
    if (run.status !== "posted") throw new Error(show(run));
    const [monthEnd, dayOne] = run.journalIds.map((id) => w.store.journal(id)!);
    expect(monthEnd!.lines.map((l) => [l.accountId, l.txAmount, l.functionalAmount, l.subledgerRecordId])).toEqual([[AP, 0n, -840n, bill], [UNREALIZED, 0n, 840n, undefined]]);
    expect([monthEnd!.effectiveDate, dayOne!.effectiveDate]).toEqual(["2026-12-31", "2027-01-01"]);
    expect(dayOne!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([[AP, 840n], [UNREALIZED, -840n]]);
    expect(lines(w, bill, "2026-12-31")).toEqual({ tx: -120000n, functional: -101040n });
    expect([net(w, UNREALIZED, DEC), net(w, UNREALIZED, JAN)]).toEqual([840n, -840n]);

    // Paid at 0.8500 from payments in transit: GBP 1,020.00 for EUR 1,200.00.
    posted(await w.payments.record({
      key: "pay", principalId: MICHAEL, entityId: UK, partyId: PAPERCO, role: "supplier", direction: "out", date: "2027-01-15",
      currency: "EUR", amount: "1200.00", via: { accountId: TRANSIT, amount: "1020.00" }, applications: [{ itemId: bill, amount: "1200.00" }],
    }));
    // Settled against the bill: the realized loss is against the bill's own rate, 18.00, not against the month-end 0.8420.
    const fx = w.store.allJournals().filter((j) => j.type === "settlement").flatMap((j) => j.lines);
    expect(fx.map((l) => [l.accountId, l.functionalAmount, l.subledgerRecordId])).toEqual([[FX, 1800n, undefined], [AP, -1800n, bill]]);
    // The bill's lines carry 1,020.00: its own 1,002.00 and the 18.00 loss; the month end and day one net to nil.
    expect(lines(w, bill)).toEqual({ tx: -120000n, functional: -102000n });
    expect((await w.docs.openItems({ ids: [bill] }))[0]).toMatchObject({ open: 0n, openFunctional: 0n });
    expect([net(w, FX), net(w, TRANSIT), net(w, UNREALIZED)]).toEqual([1800n, -102000n, 0n]);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("December run after January's payment: the payment is dated after the period end, so the bill revalues in full, and January shows the 18.00 loss (review S5)", async () => {
    const w = await setup();
    const bill = await document(w, "purchase", "1200.00");
    // Paid on Jan 15 at 0.8500, before December's run.
    posted(await w.payments.record({
      key: "pay", principalId: MICHAEL, entityId: UK, partyId: PAPERCO, role: "supplier", direction: "out", date: "2027-01-15",
      currency: "EUR", amount: "1200.00", via: { accountId: TRANSIT, amount: "1020.00" }, applications: [{ itemId: bill, amount: "1200.00" }],
    }));
    expect((await w.docs.openItems({ ids: [bill] }))[0]).toMatchObject({ open: 0n, openFunctional: 0n });
    // On Dec 31 the bill was open in full: 8.40 at month end, undone on Jan 1.
    const run = await w.revaluation.revalueOpenItems({ key: "dec", principalId: MICHAEL, entityId: UK, periodId: DEC });
    if (run.status !== "posted") throw new Error(show(run));
    const [monthEnd, dayOne] = run.journalIds.map((id) => w.store.journal(id)!);
    expect(monthEnd!.lines.map((l) => [l.accountId, l.functionalAmount, l.subledgerRecordId])).toEqual([[AP, -840n, bill], [UNREALIZED, 840n, undefined]]);
    expect(dayOne!.lines.map((l) => [l.accountId, l.functionalAmount, l.subledgerRecordId])).toEqual([[AP, 840n, bill], [UNREALIZED, -840n, undefined]]);
    expect([monthEnd!.effectiveDate, dayOne!.effectiveDate]).toEqual(["2026-12-31", "2027-01-01"]);
    expect([net(w, UNREALIZED, DEC), net(w, UNREALIZED, JAN), net(w, FX, JAN)]).toEqual([840n, -840n, 1800n]);
    // The bill ends at nil, in euros and in sterling.
    expect(lines(w, bill, "2026-12-31")).toEqual({ tx: -120000n, functional: -101040n });
    expect((await w.docs.openItems({ ids: [bill] }))[0]).toMatchObject({ open: 0n, openFunctional: 0n });
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });

  it("a euro invoice part-paid before month end revalues what is open, and its final payment's difference is against its own rate", async () => {
    const w = await setup();
    // EUR 1,000.00 at 0.8350: 835.00.
    const invoice = await document(w, "sales", "1000.00");
    // EUR 400.00 received on Dec 16 at 0.8333 (333.32), for 334.00 of the invoice: a 0.68 loss.
    posted(await w.payments.record({
      key: "part", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-16",
      currency: "EUR", amount: "400.00", via: { accountId: A.eurBank }, applications: [{ itemId: invoice, amount: "400.00" }],
    }));
    expect((await w.docs.openItems({ ids: [invoice] }))[0]).toMatchObject({ open: 60000n, openFunctional: 50100n });
    // Month end: EUR 600.00 at 0.8420 is 505.20, a gain of 4.20 on what is open.
    const run = await w.revaluation.revalueOpenItems({ key: "dec", principalId: MICHAEL, entityId: UK, periodId: DEC });
    if (run.status !== "posted") throw new Error(show(run));
    expect(w.store.journal(run.journalIds[0]!)!.lines.map((l) => l.functionalAmount)).toEqual([420n, -420n]);
    expect([net(w, UNREALIZED, DEC), net(w, UNREALIZED, JAN)]).toEqual([-420n, 420n]);
    // The rest at 0.8500 on Jan 15: 510.00 for 501.00 of the invoice, a 9.00 gain.
    posted(await w.payments.record({
      key: "rest", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2027-01-15",
      currency: "EUR", amount: "600.00", via: { accountId: A.eurBank }, applications: [{ itemId: invoice, amount: "600.00" }],
    }));
    const differences = w.store.allJournals().filter((j) => j.type === "settlement").map((j) => j.lines.find((l) => l.subledgerRecordId)!.functionalAmount);
    expect(differences).toEqual([-68n, 900n]);
    expect((await w.docs.openItems({ ids: [invoice] }))[0]).toMatchObject({ open: 0n, openFunctional: 0n });
    expect(net(w, FX)).toBe(68n - 900n);
    expect(checkInvariants(w.store, w.store.dimensions())).toEqual([]);
  });
});
