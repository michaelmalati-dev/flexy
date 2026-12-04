// Releasing a settlement undoes everything it posted (#36 M2; DOC-13, DOC-14).
// When the other side of the settlement is a discount, a write-off or a
// deposit application, the journal that opened that item is reversed too:
// the invoice goes back to its full amount, with no credit left floating on
// the control account and no expense left booked.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, ADVANCES, AP, BADDEBT, DEPOSITS, DISCOUNTS, FX, RECEIPTS_TRANSIT, REFUNDABLE, TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
function net(w: World, accountId: string, entity = US): bigint {
  const r = trialBalance(w.store, { entityIds: [entity] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
function tiesOut(w: World): void {
  for (const entity of [US, UK]) for (const accountId of [A.receivables, AP, DEPOSITS, REFUNDABLE, ADVANCES, TRANSIT, RECEIPTS_TRANSIT]) {
    const open = w.store.allOpenItems().filter((i) => i.controlAccountId === accountId && i.entityId === entity).reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
    expect([accountId, entity, open]).toEqual([accountId, entity, net(w, accountId, entity)]);
  }
  expect(checkInvariants(w.store)).toEqual([]);
}
/** The items that still hold anything, in either currency. */
function holding(w: World): string[] {
  return w.store.allOpenItems().filter((i) => { const b = w.store.itemBalance(i.id); return b.tx !== 0n || b.functional !== 0n; }).map((i) => i.id).sort();
}
async function invoice(w: World, amount: string, entityId = US, currency?: string, date = "2026-12-03") {
  const d = saved(await w.draft("invoice", "sales", { header: { entityId, partyId: ACME, documentDate: date, currency }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: amount }] }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  return { id: d.documentId, item: (await w.docs.openItemsFor(d.documentId))[0]!.item.id };
}

describe("releasing a discount, a write-off or a deposit application reverses its posting (#36 M2)", () => {
  it("a released discount leaves no expense and no credit item", async () => {
    const w = await world();
    const inv = await invoice(w, "375.00");
    const d = posted(await w.payments.adjust({ key: "disc", principalId: MICHAEL, itemId: inv.item, amount: "7.50", accountId: DISCOUNTS, type: "discount", date: "2026-12-05" }));
    expect([net(w, DISCOUNTS), w.store.itemBalance(inv.item).tx]).toEqual([750n, 36750n]);
    const r = posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: d.settlementIds[0]!, date: "2026-12-09" }));
    expect(r.journalIds).toHaveLength(1);
    expect(w.store.journal(r.journalIds[0]!)!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([[DISCOUNTS, -750n], [A.receivables, 750n]]);
    expect([net(w, DISCOUNTS), net(w, A.receivables)]).toEqual([0n, 37500n]);
    expect(holding(w)).toEqual([inv.item]);
    tiesOut(w);
  });

  it("a released write-off takes the bad debt back", async () => {
    const w = await world();
    const inv = await invoice(w, "375.00");
    const wo = posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: inv.item, amount: "375.00", accountId: BADDEBT, type: "write_off", date: "2026-12-07", reason: "Gone away" }));
    expect((await w.service.settlementState(inv.id))!.state).toBe("paid");
    posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: wo.settlementIds[0]!, date: "2026-12-09" }));
    expect([net(w, BADDEBT), net(w, A.receivables)]).toEqual([0n, 37500n]);
    expect((await w.service.settlementState(inv.id))!.state).toBe("unpaid");
    expect(holding(w)).toEqual([inv.item]);
    tiesOut(w);
  });

  it("a released deposit application puts the money back in customer deposits", async () => {
    const w = await world();
    const dep = posted(await w.payments.record({
      key: "d1", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-02", currency: "USD", amount: "500.00",
      via: { accountId: A.cash }, depositAccountId: DEPOSITS,
    }));
    const inv = await invoice(w, "2000.00", US, undefined, "2026-12-05");
    const a = posted(await w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "500.00", date: "2026-12-05" }));
    expect([net(w, DEPOSITS), net(w, A.receivables)]).toEqual([0n, 150000n]);
    posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: a.settlementIds[0]!, date: "2026-12-09" }));
    expect([net(w, DEPOSITS), net(w, A.receivables)]).toEqual([-50000n, 200000n]);
    expect(w.store.itemBalance(dep.itemIds[0]!)).toEqual({ tx: -50000n, functional: -50000n });
    expect(holding(w)).toEqual([dep.itemIds[0]!, inv.item].sort());
    // The deposit can be applied again.
    posted(await w.payments.applyDeposit({ key: "a2", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "200.00", date: "2026-12-10" }));
    expect([net(w, DEPOSITS), net(w, A.receivables)]).toEqual([-30000n, 180000n]);
    tiesOut(w);
  });

  it("a released foreign deposit application takes back the rate it applied to the invoice", async () => {
    const w = await world();
    // EUR 1,000 deposit at 0.8350, then the Dec 15 invoice at 0.8333: the deposit's rate adjusts the invoice's income.
    const dep = posted(await w.payments.record({
      key: "d1", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-02", currency: "EUR", amount: "1000.00",
      via: { accountId: A.eurBank }, depositAccountId: DEPOSITS,
    }));
    const inv = await invoice(w, "1000.00", UK, "EUR", "2026-12-15");
    const income = net(w, A.software, UK);
    const a = posted(await w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "1000.00", date: "2026-12-15" }));
    expect(net(w, A.software, UK)).not.toBe(income);
    posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: a.settlementIds[0]!, date: "2026-12-16" }));
    expect([net(w, A.software, UK), net(w, DEPOSITS, UK), net(w, FX, UK)]).toEqual([income, -83500n, 0n]);
    expect(w.store.itemBalance(inv.item)).toEqual({ tx: 100000n, functional: 83330n });
    expect(holding(w)).toEqual([dep.itemIds[0]!, inv.item].sort());
    tiesOut(w);
  });

  it("a chargeback also takes back the early-payment discount its receipt earned", async () => {
    const w = await world();
    const inv = await invoice(w, "375.00");
    const r = posted(await w.payments.record({
      key: "card", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "367.50",
      via: { accountId: RECEIPTS_TRANSIT }, applications: [{ itemId: inv.item, amount: "367.50", discount: "7.50" }], discountAccountId: DISCOUNTS,
    }));
    posted(await w.payments.chargeback({ key: "cb", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20" }));
    expect([w.store.itemBalance(inv.item).tx, net(w, DISCOUNTS), net(w, A.receivables)]).toEqual([37500n, 0n, 37500n]);
    tiesOut(w);
  });

  it("releasing only the discount leaves the payment applied", async () => {
    const w = await world();
    const inv = await invoice(w, "375.00");
    const r = posted(await w.payments.record({
      key: "r", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "367.50",
      via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: "367.50", discount: "7.50" }], discountAccountId: DISCOUNTS,
    }));
    posted(await w.payments.release({ key: "undo-discount", principalId: MICHAEL, settlementId: r.settlementIds[1]!, date: "2026-12-09" }));
    expect([w.store.itemBalance(inv.item).tx, net(w, DISCOUNTS), w.store.itemBalance(r.itemIds[0]!).tx]).toEqual([750n, 0n, 0n]);
    expect(holding(w)).toEqual([inv.item]);
    tiesOut(w);
  });

  it("a correction that releases a discount reverses it too", async () => {
    const w = await world();
    const inv = await invoice(w, "375.00");
    const r = posted(await w.payments.record({
      key: "r", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "367.50",
      via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: "367.50", discount: "7.50" }], discountAccountId: DISCOUNTS,
    }));
    // Corrected down to 367.50: the newest settlement, the discount, gives way in full.
    saved(await w.service.correct({
      documentId: inv.id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "367.50" }],
    }));
    expect([w.store.itemBalance(inv.item).tx, net(w, DISCOUNTS), net(w, A.receivables), w.store.itemBalance(r.itemIds[0]!).tx]).toEqual([0n, 0n, 0n, 0n]);
    expect(holding(w)).toEqual([]);
    tiesOut(w);
  });
});
