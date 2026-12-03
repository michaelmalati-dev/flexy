// Deposits and advances (DOC-14, decision 5, design review findings 16 and
// 17). Deposits sit on their own control accounts and keep the rate of the
// day they were paid. Dated on or before the invoice, that rate applies to
// the covered share; dated after, the gap is a currency difference.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, ADVANCES, AP, DEPOSITS, FX, PAPERCO, REFUNDABLE, TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const codes = (r: MoneyResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : []);
function net(w: World, accountId: string, entity = US): bigint {
  const r = trialBalance(w.store, { entityIds: [entity] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
function tiesOut(w: World): void {
  for (const entity of [US, UK]) for (const accountId of [A.receivables, AP, DEPOSITS, REFUNDABLE, ADVANCES, TRANSIT]) {
    const open = w.store.allOpenItems().filter((i) => i.controlAccountId === accountId && i.entityId === entity).reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
    expect([accountId, entity, open]).toEqual([accountId, entity, net(w, accountId, entity)]);
  }
  expect(checkInvariants(w.store)).toEqual([]);
}
async function invoice(w: World, entityId: string, date: string, currency: string | undefined, amount: string, account = A.software) {
  const d = saved(await w.draft("invoice", "sales", { header: { entityId, partyId: ACME, documentDate: date, currency }, lines: [{ accountId: account, description: "Work", quantity: "1", unitPrice: amount }] }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  return { id: d.documentId, item: (await w.docs.openItemsFor(d.documentId))[0]!.item.id };
}
const deposit = (w: World, key: string, entityId: string, date: string, currency: string, amount: string, account = DEPOSITS) => w.payments.record({
  key, principalId: MICHAEL, entityId, partyId: ACME, role: "customer", direction: "in", date, currency, amount,
  via: { accountId: currency === "EUR" ? A.eurBank : A.cash }, depositAccountId: account,
});

describe("customer deposits", () => {
  it("sits on its own account, not receivables, and applies to an invoice later", async () => {
    const w = await world();
    const dep = posted(await deposit(w, "d1", US, "2026-12-02", "USD", "500.00"));
    expect([net(w, DEPOSITS), net(w, A.receivables), w.store.openItemById(dep.itemIds[0]!)!.kind]).toEqual([-50000n, 0n, "deposit"]);
    const inv = await invoice(w, US, "2026-12-05", undefined, "2000.00");
    const r = posted(await w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "500.00", date: "2026-12-05" }));
    expect(w.store.journal(r.journalIds[0]!)!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([[DEPOSITS, 50000n], [A.receivables, -50000n]]);
    expect([net(w, DEPOSITS), net(w, A.receivables)]).toEqual([0n, 150000n]);
    expect((await w.service.settlementState(inv.id))!.state).toBe("part_paid");
    expect(w.store.allSettlements().at(-1)!.type).toBe("deposit");
    tiesOut(w);
  });

  it("refuses more than the deposit, another party's invoice, and an account that isn't a deposit account", async () => {
    const w = await world();
    const dep = posted(await deposit(w, "d1", US, "2026-12-02", "USD", "100.00"));
    const inv = await invoice(w, US, "2026-12-05", undefined, "500.00");
    expect(codes(await w.payments.applyDeposit({ key: "x", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "150.00", date: "2026-12-05" }))).toEqual(["SETTLEMENT_EXCEEDS_OPEN"]);
    const bill = saved(await w.draft("invoice", "purchase"));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    const billItem = (await w.docs.openItemsFor(bill.documentId))[0]!.item.id;
    expect(codes(await w.payments.applyDeposit({ key: "y", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: billItem, amount: "10.00", date: "2026-12-05" }))).toEqual(["SETTLEMENT_INVALID"]);
    expect(codes(await deposit(w, "z", US, "2026-12-02", "USD", "1.00", A.receivables))).toEqual(["ACCOUNT_REQUIRED"]);
  });

  it("refunds a refundable deposit from its own account", async () => {
    const w = await world();
    const dep = posted(await deposit(w, "d1", US, "2026-12-02", "USD", "250.00", REFUNDABLE));
    expect(net(w, REFUNDABLE)).toBe(-25000n);
    const refund = posted(await w.payments.record({
      key: "rf", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "out", date: "2026-12-09", currency: "USD", amount: "250.00",
      via: { accountId: A.cash }, depositAccountId: REFUNDABLE, applications: [{ itemId: dep.itemIds[0]!, amount: "250.00" }],
    }));
    expect(w.store.openItemById(refund.itemIds[0]!)!.kind).toBe("deposit_refund");
    expect([net(w, REFUNDABLE), net(w, A.cash)]).toEqual([0n, 0n]);
    tiesOut(w);
  });
});

describe("foreign-currency deposits: which rate applies (review finding 16)", () => {
  it("dated before the invoice: the covered share takes the deposit's rate, and the gap adjusts income", async () => {
    const w = await world();
    // EUR 300 received Dec 1 at 0.8350 = GBP 250.50; EUR 1,000 invoiced Dec 16 at 0.8333 = GBP 833.30.
    const dep = posted(await deposit(w, "d", UK, "2026-12-01", "EUR", "300.00"));
    const inv = await invoice(w, UK, "2026-12-16", "EUR", "1000.00");
    expect(net(w, A.software, UK)).toBe(-83330n);
    const r = posted(await w.payments.applyDeposit({ key: "a", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "300.00", date: "2026-12-16" }));
    // Income: 700 × 0.8333 + 300 × 0.8350 = 583.31 + 250.50 = 833.81. No currency gain or loss.
    expect([net(w, A.software, UK), net(w, FX, UK), net(w, DEPOSITS, UK)]).toEqual([-83381n, 0n, 0n]);
    expect(w.store.journal(r.journalIds[1]!)!.type).toBe("settlement");
    tiesOut(w);
  });

  it("dated after the invoice: income stays at the invoice's rate, and the gap is a currency difference", async () => {
    const w = await world();
    // EUR 1,000 invoiced Dec 3 at 0.8350 = GBP 835.00; EUR 300 received Dec 16 at 0.8333 = GBP 249.99.
    const inv = await invoice(w, UK, "2026-12-03", "EUR", "1000.00");
    const dep = posted(await deposit(w, "d", UK, "2026-12-16", "EUR", "300.00"));
    posted(await w.payments.applyDeposit({ key: "a", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "300.00", date: "2026-12-16" }));
    // Receivables carried the 300 at 250.50; the money was worth 249.99: a 0.51 loss.
    expect([net(w, A.software, UK), net(w, FX, UK), net(w, DEPOSITS, UK)]).toEqual([-83500n, 51n, 0n]);
    tiesOut(w);
  });
});

describe("supplier advances", () => {
  it("pays an advance onto its own account, then applies it to the bill", async () => {
    const w = await world();
    const adv = posted(await w.payments.record({
      key: "adv", principalId: MICHAEL, entityId: US, partyId: PAPERCO, role: "supplier", direction: "out", date: "2026-12-02", currency: "USD", amount: "200.00",
      via: { accountId: A.cash }, depositAccountId: ADVANCES,
    }));
    expect([net(w, ADVANCES), w.store.openItemById(adv.itemIds[0]!)!.kind]).toEqual([20000n, "advance"]);
    const bill = saved(await w.draft("invoice", "purchase"));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(bill.documentId))[0]!.item.id;
    posted(await w.payments.applyDeposit({ key: "ap", principalId: MICHAEL, depositItemId: adv.itemIds[0]!, targetItemId: item, amount: "200.00", date: "2026-12-04" }));
    expect([net(w, ADVANCES), net(w, AP)]).toEqual([0n, -17500n]);
    expect((await w.service.settlementState(bill.documentId))!.state).toBe("part_paid");
    tiesOut(w);
  });
});
