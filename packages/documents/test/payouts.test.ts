// Worked example 4 (a card receipt, a payout and a chargeback) and netting
// (DOC-2). Done when example 4 posts exactly as shown and receipts in transit
// stands at zero after each payout.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, BOT, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, AP, BOTH, FEES, RECEIPTS_TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const codes = (r: MoneyResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : []);
function net(w: World, accountId: string): bigint {
  const r = trialBalance(w.store, { entityIds: [US] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
/** A journal as net debits and credits per account, the way the design writes it. */
function byAccount(w: World, journalId: string): Record<string, string> {
  const out: Record<string, bigint> = {};
  for (const l of w.store.journal(journalId)!.lines) out[l.accountId] = (out[l.accountId] ?? 0n) + l.functionalAmount;
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, (v < 0n ? "Cr " : "Dr ") + String(v < 0n ? -v : v)]));
}
function tiesOut(w: World): void {
  for (const accountId of [A.receivables, AP, RECEIPTS_TRANSIT]) {
    const open = w.store.allOpenItems().filter((i) => i.controlAccountId === accountId).reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
    expect([accountId, open]).toEqual([accountId, net(w, accountId)]);
  }
  expect(checkInvariants(w.store)).toEqual([]);
}
async function invoice(w: World, amount: string, partyId = ACME) {
  const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId, documentDate: "2026-12-01" }, lines: [{ accountId: A.software, description: "Order", quantity: "1", unitPrice: amount }] }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  return { id: d.documentId, item: (await w.docs.openItemsFor(d.documentId))[0]!.item.id };
}
const card = (w: World, key: string, date: string, amount: string, itemId?: string) => w.payments.record({
  key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date, currency: "USD", amount,
  via: { accountId: RECEIPTS_TRANSIT }, applications: itemId ? [{ itemId, amount }] : [],
});

describe("worked example 4: a card receipt, a payout and a chargeback", () => {
  it("posts each step as shown; the invoice reopens; receipts in transit is zero after each payout", async () => {
    const w = await world();
    const inv1061 = await invoice(w, "500.00");
    const others = [await invoice(w, "400.00"), await invoice(w, "500.00")];

    const captured = posted(await card(w, "c1", "2026-12-03", "500.00", inv1061.item));
    expect(byAccount(w, captured.journalIds[0]!)).toEqual({ [RECEIPTS_TRANSIT]: "Dr 50000", [A.receivables]: "Cr 50000" });
    const r2 = posted(await card(w, "c2", "2026-12-03", "400.00", others[0]!.item));
    const r3 = posted(await card(w, "c3", "2026-12-04", "500.00", others[1]!.item));
    const transit = (r: { itemIds: string[] }) => r.itemIds[1]!;

    const payout1 = posted(await w.payments.payout({
      key: "po1", principalId: MICHAEL, entityId: US, itemIds: [transit(captured), transit(r2), transit(r3)],
      bankAccountId: A.cash, bankAmount: "1358.10", fees: "41.90", feeAccountId: FEES, date: "2026-12-05",
    }));
    expect(byAccount(w, payout1.journalIds[0]!)).toEqual({ [A.cash]: "Dr 135810", [FEES]: "Dr 4190", [RECEIPTS_TRANSIT]: "Cr 140000" });
    expect(net(w, RECEIPTS_TRANSIT)).toBe(0n);
    expect((await w.service.settlementState(inv1061.id))!.state).toBe("paid");

    const cb = posted(await w.payments.chargeback({
      key: "cb", principalId: MICHAEL, receiptItemId: captured.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20", fee: "15.00", feeAccountId: FEES,
    }));
    expect(cb.journalIds.map((id) => byAccount(w, id))).toEqual([
      { [A.receivables]: "Dr 50000", [RECEIPTS_TRANSIT]: "Cr 50000" },
      { [FEES]: "Dr 1500", [RECEIPTS_TRANSIT]: "Cr 1500" },
    ]);
    // Invoice 1061 is open again, with its original due date.
    const st = (await w.service.settlementState(inv1061.id))!;
    expect([st.state, st.items[0]!.open, st.items[0]!.item.dueDate]).toEqual(["unpaid", 50000n, "2026-12-31"]);
    // A second chargeback of the same receipt, under another key, would bill the customer twice.
    expect(codes(await w.payments.chargeback({
      key: "cb-again", principalId: MICHAEL, receiptItemId: captured.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-21",
    }))).toEqual(["ITEM_SETTLED"]);
    expect([w.store.itemBalance(captured.itemIds[0]!).tx, w.store.itemBalance(inv1061.item).tx]).toEqual([0n, 50000n]);

    const later = [await invoice(w, "600.00"), await invoice(w, "300.00")];
    const n1 = posted(await card(w, "c4", "2026-12-21", "600.00", later[0]!.item));
    const n2 = posted(await card(w, "c5", "2026-12-21", "300.00", later[1]!.item));
    const wrong = await w.payments.payout({
      key: "po2-wrong", principalId: MICHAEL, entityId: US, itemIds: [transit(n1), transit(n2), cb.itemIds[0]!, cb.itemIds[1]!],
      bankAccountId: A.cash, bankAmount: "358.00", fees: "26.40", feeAccountId: FEES, date: "2026-12-21",
    });
    expect(wrong.status === "refused" && wrong.errors.map((e) => [e.code, e.message])).toEqual([
      ["PAYOUT_MISMATCH", "The items come to 385.00; the bank and fees come to 384.40, 0.60 short"],
    ]);
    const payout2 = posted(await w.payments.payout({
      key: "po2", principalId: MICHAEL, entityId: US, itemIds: [transit(n1), transit(n2), cb.itemIds[0]!, cb.itemIds[1]!],
      bankAccountId: A.cash, bankAmount: "358.60", fees: "26.40", feeAccountId: FEES, date: "2026-12-21",
    }));
    expect(byAccount(w, payout2.journalIds[0]!)).toEqual({ [A.cash]: "Dr 35860", [FEES]: "Dr 2640", [RECEIPTS_TRANSIT]: "Cr 38500" });
    expect([net(w, RECEIPTS_TRANSIT), net(w, FEES)]).toEqual([0n, 4190n + 1500n + 2640n]);
    expect(codes(await w.payments.payout({ key: "po3", principalId: MICHAEL, entityId: US, itemIds: [transit(n1)], bankAccountId: A.cash, bankAmount: "600.00", date: "2026-12-22" }))).toEqual(["ITEM_UNKNOWN"]);
    tiesOut(w);
  });
});

describe("netting (DOC-2)", () => {
  async function both(w: World) {
    const inv = await invoice(w, "800.00", BOTH);
    const bill = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId: BOTH, documentDate: "2026-12-02" }, lines: [{ accountId: A.supplies, description: "Parts", quantity: "1", unitPrice: "500.00" }] }));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    return { inv, bill: { id: bill.documentId, item: (await w.docs.openItemsFor(bill.documentId))[0]!.item.id } };
  }

  it("settles one party's receivables against its payables, debit payables and credit receivables", async () => {
    const w = await world();
    const { inv, bill } = await both(w);
    const r = posted(await w.payments.netting({
      key: "net", principalId: MICHAEL, entityId: US, partyId: BOTH, date: "2026-12-10",
      receivables: [{ itemId: inv.item, amount: "500.00" }], payables: [{ itemId: bill.item, amount: "500.00" }],
    }));
    expect(byAccount(w, r.journalIds[0]!)).toEqual({ [AP]: "Dr 50000", [A.receivables]: "Cr 50000" });
    expect([(await w.service.settlementState(bill.id))!.state, (await w.service.settlementState(inv.id))!.state]).toEqual(["paid", "part_paid"]);
    expect(w.store.itemBalance(inv.item).tx).toBe(30000n);
    expect(w.store.allSettlements().filter((x) => x.type === "netting")).toHaveLength(2);
    tiesOut(w);
  });

  it("refuses unequal sides, another party's items, a party with one role, and an AI agent posting alone", async () => {
    const w = await world();
    const { inv, bill } = await both(w);
    const req = { key: "n", principalId: MICHAEL, entityId: US, partyId: BOTH, date: "2026-12-10", receivables: [{ itemId: inv.item, amount: "500.00" }], payables: [{ itemId: bill.item, amount: "400.00" }] };
    expect(codes(await w.payments.netting(req))).toEqual(["NETTING_UNEQUAL"]);
    const acme = await invoice(w, "100.00");
    expect(codes(await w.payments.netting({ ...req, key: "n2", receivables: [{ itemId: acme.item, amount: "100.00" }], payables: [{ itemId: bill.item, amount: "100.00" }] }))).toEqual(["SETTLEMENT_INVALID"]);
    expect(codes(await w.payments.netting({ ...req, key: "n3", partyId: ACME }))).toEqual(["PARTY_ROLE_MISSING"]);
    expect(codes(await w.payments.netting({ ...req, key: "n4", payables: [{ itemId: bill.item, amount: "600.00" }], receivables: [{ itemId: inv.item, amount: "600.00" }] }))).toEqual(["SETTLEMENT_EXCEEDS_OPEN"]);
    const ai = await w.payments.netting({ ...req, key: "n5", principalId: BOT, payables: [{ itemId: bill.item, amount: "500.00" }] });
    expect(ai.status).toBe("proposed");
    tiesOut(w);
  });
});
