// Worked example 4 (a card receipt, a payout and a chargeback) and netting
// (DOC-2). Done when example 4 posts exactly as shown and receipts in transit
// stands at zero after each payout.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, BOT, DEC, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, AP, BOTH, FEES, FX, RECEIPTS_TRANSIT, world } from "./world";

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

  it("needs both receivables and payables open: it posts to both control accounts (#36 L2, CLS-1)", async () => {
    const net = (w: World, inv: { item: string }, bill: { item: string }, key: string, principalId = MICHAEL) => w.payments.netting({
      key, principalId, entityId: US, partyId: BOTH, date: "2026-12-10",
      receivables: [{ itemId: inv.item, amount: "500.00" }], payables: [{ itemId: bill.item, amount: "500.00" }],
    });
    for (const module of ["payables", "receivables"]) {
      const w = await world();
      const { inv, bill } = await both(w);
      const count = w.store.allJournals().length;
      // Soft-closed: only someone with the soft-close role may post, never an AI agent.
      expect((await w.cmd({ type: "period.setStatus", entityId: US, periodId: DEC, module, status: "soft_closed" })).status).toBe("done");
      expect([module, codes(await net(w, inv, bill, "bot", BOT))]).toEqual([module, ["PERIOD_SOFT_CLOSED"]]);
      expect((await w.cmd({ type: "period.setStatus", entityId: US, periodId: DEC, module, status: "closed" })).status).toBe("done");
      expect([module, codes(await net(w, inv, bill, "closed"))]).toEqual([module, ["PERIOD_CLOSED"]]);
      expect(w.store.allJournals()).toHaveLength(count);
      expect(w.store.allSettlements()).toHaveLength(0);
    }
  });

  it("can't be undone into a closed payables period: reversing its journal needs both modules open too (review of #85)", async () => {
    const w = await world();
    const { inv, bill } = await both(w);
    const r = posted(await w.payments.netting({
      key: "net", principalId: MICHAEL, entityId: US, partyId: BOTH, date: "2026-12-10",
      receivables: [{ itemId: inv.item, amount: "500.00" }], payables: [{ itemId: bill.item, amount: "500.00" }],
    }));
    expect((await w.cmd({ type: "period.setStatus", entityId: US, periodId: DEC, module: "payables", status: "closed" })).status).toBe("done");
    // A plain release posts nothing, so it is dated and kept; the netting's own items stay standing.
    for (const [i, id] of r.settlementIds.entries()) posted(await w.payments.release({ key: `rel-${i}`, principalId: MICHAEL, settlementId: id, date: "2026-12-11" }));
    const count = w.store.allJournals().length;
    const undo = await w.engine.reverse({ journalId: r.journalIds[0]!, key: "undo", principalId: MICHAEL, effectiveDate: "2026-12-11" });
    expect(undo.status === "refused" ? undo.errors.map((e) => e.code) : [undo.status]).toEqual(["PERIOD_CLOSED"]);
    expect(w.store.allJournals()).toHaveLength(count);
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

describe("a chargeback on a foreign-currency receipt (#36 L5; LED-9, BNK-8)", () => {
  const netUk = (w: World, accountId: string): bigint => {
    const r = trialBalance(w.store, { entityIds: [UK] }).find((x) => x.accountId === accountId);
    return r ? r.debit - r.credit : 0n;
  };
  /** A EUR 1,000.00 invoice in the UK entity, dated Dec 3 (0.8350): GBP 835.00. */
  async function eurInvoice(w: World) {
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: "2026-12-03", currency: "EUR" }, lines: [{ accountId: A.software, description: "Order", quantity: "1", unitPrice: "1000.00" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    return (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
  }
  /** The EUR 1,000.00 card receipt on Dec 5; the processor holds GBP 833.30 for it. */
  const eurCard = (w: World, item: string, via: { accountId: string; amount?: string }) => w.payments.record({
    key: "card", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "EUR", amount: "1000.00",
    via, applications: [{ itemId: item, amount: "1000.00" }],
  });
  const ukTiesOut = (w: World) => {
    for (const accountId of [A.receivables, RECEIPTS_TRANSIT, "acct-1061"]) {
      const open = w.store.allOpenItems().filter((i) => i.controlAccountId === accountId && i.entityId === UK).reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
      expect([accountId, open]).toEqual([accountId, netUk(w, accountId)]);
    }
    expect(checkInvariants(w.store)).toEqual([]);
  };

  it("takes back what the processor held, at the receipt's own rate: the receipt ends at nil in both currencies and the payout nets to nil", async () => {
    const w = await world();
    const item = await eurInvoice(w);
    const r = posted(await eurCard(w, item, { accountId: RECEIPTS_TRANSIT, amount: "833.30" }));
    expect(netUk(w, FX)).toBe(170n);
    const cb = posted(await w.payments.chargeback({ key: "cb", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20" }));
    expect(w.store.itemBalance(r.itemIds[0]!)).toEqual({ tx: 0n, functional: 0n });
    expect(w.store.itemBalance(item)).toEqual({ tx: 100000n, functional: 83500n });
    // The chargeback sits in transit in the processor's currency, like the receipt it cancels.
    expect(w.store.allOpenItems().find((i) => i.id === cb.itemIds[0])!.currency).toBe("GBP");
    expect(w.store.itemBalance(cb.itemIds[0]!)).toEqual({ tx: -83330n, functional: -83330n });
    expect([netUk(w, FX), netUk(w, RECEIPTS_TRANSIT), netUk(w, A.receivables)]).toEqual([0n, 0n, 83500n]);
    posted(await w.payments.payout({ key: "po", principalId: MICHAEL, entityId: UK, itemIds: [r.itemIds[1]!, cb.itemIds[0]!], bankAccountId: A.cash, bankAmount: "0.00", date: "2026-12-21" }));
    ukTiesOut(w);
  });

  it("posts the gap as a realized difference when the processor takes back another amount", async () => {
    const w = await world();
    const item = await eurInvoice(w);
    const r = posted(await eurCard(w, item, { accountId: RECEIPTS_TRANSIT, amount: "833.30" }));
    const cb = posted(await w.payments.chargeback({ key: "cb", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, transitAmount: "840.00", date: "2026-12-20", fee: "15.00", feeAccountId: FEES }));
    expect(w.store.itemBalance(r.itemIds[0]!)).toEqual({ tx: 0n, functional: 0n });
    expect(w.store.itemBalance(cb.itemIds[0]!)).toEqual({ tx: -84000n, functional: -84000n });
    // The fee is the processor's too, in its currency.
    expect([w.store.allOpenItems().find((i) => i.id === cb.itemIds[1])!.currency, w.store.itemBalance(cb.itemIds[1]!).tx]).toEqual(["GBP", -1500n]);
    // 840.00 taken back for a receipt worth 833.30: a 6.70 loss.
    expect([netUk(w, FX), netUk(w, RECEIPTS_TRANSIT)]).toEqual([670n, -2170n]);
    ukTiesOut(w);
  });

  it("in a euro in-transit account, posts the receipt's line at the receipt's rate and the rate gap to the entity's account (the review's case)", async () => {
    const w = await world();
    expect((await w.cmd({ type: "account.create", account: { id: "acct-1061", code: "1061", name: "Euro receipts in transit", type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "receipts_in_transit", fixedCurrency: "EUR" } })).status).toBe("done");
    const item = await eurInvoice(w);
    // Received Dec 5 at the day's 0.8350 (GBP 835.00); charged back Dec 20 at 0.8333 (GBP 833.30).
    const r = posted(await eurCard(w, item, { accountId: "acct-1061" }));
    // A stated amount makes no sense when the account is in the receipt's currency.
    expect(codes(await w.payments.chargeback({ key: "cb2", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: "acct-1061", transitAmount: "1.00", date: "2026-12-20" }))).toEqual(["AMOUNT_INVALID"]);
    const cb = posted(await w.payments.chargeback({ key: "cb", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: "acct-1061", date: "2026-12-20" }));
    expect(w.store.itemBalance(r.itemIds[0]!)).toEqual({ tx: 0n, functional: 0n });
    expect(w.store.itemBalance(cb.itemIds[0]!)).toEqual({ tx: -100000n, functional: -83330n });
    expect(byAccount(w, cb.journalIds.at(-1)!)).toEqual({ [A.receivables]: "Dr 83500", "acct-1061": "Cr 83330", [FX]: "Cr 170" });
    ukTiesOut(w);
  });

  it("charges back a receipt that was its settlement's target: the difference on the receipt's own item comes back first (review of #83)", async () => {
    const w = await world();
    const item = await eurInvoice(w);
    const r = posted(await w.payments.record({
      key: "card", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-16", currency: "EUR", amount: "1000.00",
      via: { accountId: RECEIPTS_TRANSIT, amount: "833.30" },
    }));
    // Applied the other way round: the receipt is the target, so the 1.70 loss sits on its item.
    posted(await w.payments.apply({ key: "a", principalId: MICHAEL, targetItemId: r.itemIds[0]!, sourceItemId: item, amount: "1000.00", date: "2026-12-16" }));
    expect(netUk(w, FX)).toBe(170n);
    const cb = posted(await w.payments.chargeback({ key: "cb", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20" }));
    expect([w.store.itemBalance(r.itemIds[0]!), w.store.itemBalance(item), w.store.itemBalance(cb.itemIds[0]!)])
      .toEqual([{ tx: 0n, functional: 0n }, { tx: 100000n, functional: 83500n }, { tx: -83330n, functional: -83330n }]);
    expect(netUk(w, FX)).toBe(0n);
    ukTiesOut(w);
  });

  it("reads the fee in the in-transit account's decimals, and refuses an in-transit account in a third currency (review of #83)", async () => {
    const w = await world();
    const transit = async (id: string, fixedCurrency: string) => expect((await w.cmd({ type: "account.create", account: { id, code: id.slice(-4), name: `Receipts in transit ${fixedCurrency}`, type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "receipts_in_transit", fixedCurrency } })).status).toBe("done");
    await transit("acct-1063", "JPY");
    await transit("acct-1064", "EUR");
    const yen = (key: string, via: { accountId: string; amount?: string }) => w.payments.record({
      key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "JPY", amount: "100000", via,
    });
    // A yen account takes a yen fee: no decimals.
    const r1 = posted(await yen("y1", { accountId: "acct-1063" }));
    expect(codes(await w.payments.chargeback({ key: "cb-dec", principalId: MICHAEL, receiptItemId: r1.itemIds[0]!, transitAccountId: "acct-1063", date: "2026-12-20", fee: "1.50", feeAccountId: FEES }))).toEqual(["AMOUNT_INVALID"]);
    const cb1 = posted(await w.payments.chargeback({ key: "cb-yen", principalId: MICHAEL, receiptItemId: r1.itemIds[0]!, transitAccountId: "acct-1063", date: "2026-12-20", fee: "150", feeAccountId: FEES }));
    expect(w.store.itemBalance(cb1.itemIds[1]!).tx).toBe(-150n);
    // A yen receipt held in dollars takes a dollar fee, with cents.
    const r2 = posted(await yen("y2", { accountId: RECEIPTS_TRANSIT, amount: "660.00" }));
    const cb2 = posted(await w.payments.chargeback({ key: "cb-usd", principalId: MICHAEL, receiptItemId: r2.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20", fee: "1.50", feeAccountId: FEES }));
    expect([w.store.itemBalance(r2.itemIds[0]!), w.store.itemBalance(cb2.itemIds[1]!).tx]).toEqual([{ tx: 0n, functional: 0n }, -150n]);
    // A euro in-transit account for a yen receipt in a dollar entity: a third currency.
    const r3 = posted(await yen("y3", { accountId: RECEIPTS_TRANSIT, amount: "660.00" }));
    expect(codes(await w.payments.chargeback({ key: "cb-eur", principalId: MICHAEL, receiptItemId: r3.itemIds[0]!, transitAccountId: "acct-1064", date: "2026-12-20" }))).toEqual(["CURRENCY_NOT_ALLOWED"]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("checks the entity's account when the chargeback's gap needs it: locked after setup, it says so (round 2 of #83)", async () => {
    const w = await world();
    const item = await eurInvoice(w);
    // Paid at the invoice's own rate, so only the chargeback needs the account.
    const r = posted(await eurCard(w, item, { accountId: RECEIPTS_TRANSIT, amount: "835.00" }));
    expect((await w.cmd({ type: "account.update", accountId: FX, changes: { lockedFrom: "2026-12-18" } })).status).toBe("done");
    expect(codes(await w.payments.chargeback({ key: "cb", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, transitAmount: "840.00", date: "2026-12-20" }))).toEqual(["REALIZED_FX_ACCOUNT_INVALID"]);
    posted(await w.payments.chargeback({ key: "cb-same", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20" }));
  });

  it("refuses with a code when a gap arises and the entity has no realized currency account", async () => {
    const w = await world();
    const item = await eurInvoice(w);
    // Paid at the invoice's own rate, so only the chargeback needs the account.
    const r = posted(await eurCard(w, item, { accountId: RECEIPTS_TRANSIT, amount: "835.00" }));
    expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { realizedFxAccountId: undefined } })).status).toBe("done");
    expect(codes(await w.payments.chargeback({ key: "cb", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, transitAmount: "840.00", date: "2026-12-20" }))).toEqual(["REALIZED_FX_ACCOUNT_MISSING"]);
    posted(await w.payments.chargeback({ key: "cb-same", principalId: MICHAEL, receiptItemId: r.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20" }));
    expect(w.store.itemBalance(r.itemIds[0]!)).toEqual({ tx: 0n, functional: 0n });
  });
});
