// M2 slice 3: settling what is owed. Done when worked examples 1 to 3 of the
// documents design post exactly as shown, and random receipts, payments,
// applications and releases leave every control account equal to its items.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, BOT, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, AP, BADDEBT, CONSULT, DISCOUNTS, FX, PAPERCO, TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;

function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(`expected saved, got ${show(r)}`);
  return r;
}
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
}
function codes(r: MoneyResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function show(x: unknown): string {
  return JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
}
/** Net debit (positive) or credit (negative) on an account, in home currency. */
function net(w: World, accountId: string, entity = US): bigint {
  const r = trialBalance(w.store, { entityIds: [entity] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
/** Each journal of a posting as [account, functional amount] pairs. */
function entries(w: World, journalIds: readonly string[]): [string, bigint][][] {
  return journalIds.map((id) => w.store.journal(id)!.lines.map((l): [string, bigint] => [l.accountId, l.functionalAmount]));
}
async function invoiceItem(w: World, documentId: string): Promise<string> {
  return (await w.docs.openItemsFor(documentId))[0]!.item.id;
}
/** Control accounts equal the open home-currency value of their items (CLS-11). */
function tiesOut(w: World): void {
  for (const entity of [US, UK]) {
    for (const accountId of [A.receivables, AP, TRANSIT]) {
      const items = w.store.allOpenItems().filter((i) => i.controlAccountId === accountId && i.entityId === entity);
      const open = items.reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
      expect([accountId, entity, open]).toEqual([accountId, entity, net(w, accountId, entity)]);
    }
  }
  expect(checkInvariants(w.store)).toEqual([]);
}

describe("worked example 1: part payment with an early-payment discount", () => {
  it("posts the receipt and discount, and works out part paid then paid", async () => {
    const w = await world();
    const inv = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-01" }, lines: [{ itemId: CONSULT, quantity: "16" }] }));
    saved(await w.service.approve(inv.documentId, 1, MICHAEL));
    const item = await invoiceItem(w, inv.documentId);

    const first = posted(await w.payments.record({
      key: "rcpt-1", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in",
      date: "2026-12-08", currency: "USD", amount: "980.00", via: { accountId: A.cash },
      applications: [{ itemId: item, amount: "980.00", discount: "20.00" }], discountAccountId: DISCOUNTS,
    }));
    expect(entries(w, first.journalIds)).toEqual([
      [[A.receivables, -98000n], [A.cash, 98000n]],
      [[DISCOUNTS, 2000n], [A.receivables, -2000n]],
    ]);
    const mid = (await w.service.settlementState(inv.documentId))!;
    expect([mid.state, mid.items[0]!.open]).toEqual(["part_paid", 100000n]);

    posted(await w.payments.record({
      key: "rcpt-2", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in",
      date: "2026-12-28", currency: "USD", amount: "1000.00", via: { accountId: A.cash },
      applications: [{ itemId: item, amount: "1000.00" }],
    }));
    const end = (await w.service.settlementState(inv.documentId))!;
    expect([end.state, end.items[0]!.open]).toEqual(["paid", 0n]);
    expect([net(w, A.receivables), net(w, A.cash), net(w, DISCOUNTS)]).toEqual([0n, 198000n, 2000n]);
    tiesOut(w);
  });
});

describe("worked example 2: an overpayment, then a refund", () => {
  it("leaves 50.00 on account, refunds it through payments in transit, and never touches income", async () => {
    const w = await world();
    const inv = saved(await w.draft("invoice", "sales", { lines: [{ itemId: CONSULT, quantity: "6" }] }));
    saved(await w.service.approve(inv.documentId, 1, MICHAEL));
    const receipt = posted(await w.payments.record({
      key: "wire", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in",
      date: "2026-12-04", currency: "USD", amount: "800.00", via: { accountId: A.cash },
      applications: [{ itemId: await invoiceItem(w, inv.documentId), amount: "750.00" }],
    }));
    expect(entries(w, receipt.journalIds)).toEqual([[[A.receivables, -80000n], [A.cash, 80000n]]]);
    expect((await w.service.settlementState(inv.documentId))!.state).toBe("paid");
    const credit = receipt.itemIds[0]!;
    expect(w.store.itemBalance(credit)).toEqual({ tx: -5000n, functional: -5000n });

    const refund = posted(await w.payments.record({
      key: "refund", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "out",
      date: "2026-12-10", currency: "USD", amount: "50.00", via: { accountId: TRANSIT },
      applications: [{ itemId: credit, amount: "50.00" }],
    }));
    expect(entries(w, refund.journalIds)).toEqual([[[A.receivables, 5000n], [TRANSIT, -5000n]]]);
    expect(w.store.itemBalance(credit).tx).toBe(0n);

    const transit = refund.itemIds.find((id) => w.store.openItemById(id)!.kind === "in_transit")!;
    const bank = posted(await w.payments.clear({ key: "bank-refund", principalId: MICHAEL, itemId: transit, bankAccountId: A.cash, bankAmount: "50.00", date: "2026-12-11" }));
    expect(entries(w, bank.journalIds)).toEqual([[[TRANSIT, 5000n], [A.cash, -5000n]]]);
    expect([net(w, A.receivables), net(w, TRANSIT), net(w, A.cash), net(w, A.software)]).toEqual([0n, 0n, 75000n, -75000n]);
    // The same bank line matched again, under another key: nothing is left in transit to clear (BNK-8).
    const again = await w.payments.clear({ key: "bank-refund-again", principalId: MICHAEL, itemId: transit, bankAccountId: A.cash, bankAmount: "50.00", date: "2026-12-11" });
    expect(again.status === "refused" ? again.errors.map((e) => e.code) : again).toEqual(["ITEM_SETTLED"]);
    expect([net(w, TRANSIT), net(w, A.cash)]).toEqual([0n, 75000n]);
    tiesOut(w);
  });
});

describe("worked example 3: a euro bill paid from a sterling account", () => {
  it("posts the payment at its own rate, the 18.00 loss on the bill's item, and the bank's 1.50", async () => {
    const w = await world();
    const bill = saved(await w.draft("invoice", "purchase", {
      header: { entityId: UK, partyId: PAPERCO, documentDate: "2026-12-03", currency: "EUR" },
      lines: [{ accountId: A.supplies, description: "Paper", quantity: "1", unitPrice: "1200.00" }],
    }));
    const approved = saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    expect(entries(w, approved.record.journalIds)).toEqual([[[AP, -100200n], [A.supplies, 100200n]]]);

    const pay = posted(await w.payments.record({
      key: "eur-pay", principalId: MICHAEL, entityId: UK, partyId: PAPERCO, role: "supplier", direction: "out",
      date: "2026-12-10", currency: "EUR", amount: "1200.00", via: { accountId: TRANSIT, amount: "1020.00" },
      applications: [{ itemId: await invoiceItem(w, bill.documentId), amount: "1200.00" }],
    }));
    expect(entries(w, pay.journalIds)).toEqual([
      [[AP, 102000n], [TRANSIT, -102000n]],
      [[FX, 1800n], [AP, -1800n]],
    ]);
    const payLine = w.store.journal(pay.journalIds[0]!)!.lines[0]!;
    expect([payLine.txCurrency, payLine.txAmount, payLine.functionalRate?.rate]).toEqual(["EUR", 120000n, "0.85"]);
    expect((await w.service.settlementState(bill.documentId))!.state).toBe("paid");

    const transit = pay.itemIds.find((id) => w.store.openItemById(id)!.kind === "in_transit")!;
    const bank = posted(await w.payments.clear({ key: "bank-eur", principalId: MICHAEL, itemId: transit, bankAccountId: A.cash, bankAmount: "1021.50", date: "2026-12-12" }));
    expect(entries(w, bank.journalIds)).toEqual([[[TRANSIT, 102000n], [FX, 150n], [A.cash, -102150n]]]);

    // Payables ends at zero in euros and in pounds; the loss is 19.50.
    const euros = w.store.allJournals().flatMap((j) => j.lines).filter((l) => l.accountId === AP).reduce((t, l) => t + l.txAmount, 0n);
    expect([euros, net(w, AP, UK), net(w, FX, UK), net(w, TRANSIT, UK)]).toEqual([0n, 0n, 1950n, 0n]);
    tiesOut(w);
  });

  it("clears at a gap only to an entity account that can take it: made a parent after setup, the clear says so (round 2 of #83)", async () => {
    const w = await world();
    const bill = saved(await w.draft("invoice", "purchase", { header: { entityId: UK, partyId: PAPERCO, documentDate: "2026-12-03", currency: "EUR" }, lines: [{ accountId: A.supplies, description: "Paper", quantity: "1", unitPrice: "1200.00" }] }));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    const pay = posted(await w.payments.record({
      key: "eur-pay", principalId: MICHAEL, entityId: UK, partyId: PAPERCO, role: "supplier", direction: "out",
      date: "2026-12-10", currency: "EUR", amount: "1200.00", via: { accountId: TRANSIT, amount: "1020.00" },
      applications: [{ itemId: await invoiceItem(w, bill.documentId), amount: "1200.00" }],
    }));
    expect((await w.cmd({ type: "account.create", account: { id: "acct-7901", code: "7901", name: "Gains", type: "expense", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, parentId: FX } })).status).toBe("done");
    const transit = pay.itemIds.find((id) => w.store.openItemById(id)!.kind === "in_transit")!;
    const refused = await w.payments.clear({ key: "bank-eur", principalId: MICHAEL, itemId: transit, bankAccountId: A.cash, bankAmount: "1021.50", date: "2026-12-12" });
    expect(refused.status === "refused" && refused.errors.map((e) => [e.code, e.field])).toEqual([["REALIZED_FX_ACCOUNT_INVALID", "differenceAccountId"]]);
    posted(await w.payments.clear({ key: "bank-eur-2", principalId: MICHAEL, itemId: transit, bankAccountId: A.cash, bankAmount: "1021.50", date: "2026-12-12", differenceAccountId: "acct-7901" }));
  });
});

describe("settling later, releasing and refusing", () => {
  async function invoiceAndReceipt(w: World, apply = false) {
    const inv = saved(await w.draft("invoice", "sales"));
    saved(await w.service.approve(inv.documentId, 1, MICHAEL));
    const item = await invoiceItem(w, inv.documentId);
    const r = posted(await w.payments.record({
      key: `r-${inv.documentId}`, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in",
      date: "2026-12-05", currency: "USD", amount: "375.00", via: { accountId: A.cash },
      applications: apply ? [{ itemId: item, amount: "375.00" }] : [],
    }));
    return { inv, item, money: r.itemIds[0]!, settlement: r.settlementIds[0] };
  }

  it("applies money on account later, and moving it touches no cash entry", async () => {
    const w = await world();
    const { inv, item, money } = await invoiceAndReceipt(w);
    expect((await w.service.settlementState(inv.documentId))!.state).toBe("unpaid");
    const journalsBefore = w.store.allJournals().length;
    const a = posted(await w.payments.apply({ key: "apply-1", principalId: MICHAEL, targetItemId: item, sourceItemId: money, amount: "375.00", date: "2026-12-06" }));
    expect(a.journalIds).toEqual([]);
    expect(w.store.allJournals().length).toBe(journalsBefore);
    expect((await w.service.settlementState(inv.documentId))!.state).toBe("paid");
    tiesOut(w);
  });

  it("pays a future-dated invoice in one call: the settlement takes the later date, as apply() does (#36 L3, DOC-13)", async () => {
    const w = await world();
    const inv = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-10" } }));
    saved(await w.service.approve(inv.documentId, 1, MICHAEL));
    const item = await invoiceItem(w, inv.documentId);
    // Paid on Dec 5, before the invoice's own date, with its early-payment discount.
    const r = posted(await w.payments.record({
      key: "early", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "367.50",
      via: { accountId: A.cash }, applications: [{ itemId: item, amount: "367.50", discount: "7.50" }], discountAccountId: DISCOUNTS,
    }));
    expect(r.settlementIds.map((id) => w.store.settlement(id)!.date)).toEqual(["2026-12-10", "2026-12-10"]);
    // The money moved on Dec 5; the discount posts with its settlement.
    expect(r.journalIds.map((id) => w.store.journal(id)!.effectiveDate)).toEqual(["2026-12-05", "2026-12-10"]);
    expect((await w.service.settlementState(inv.documentId))!.state).toBe("paid");
    tiesOut(w);
  });

  it("refuses more than is open, items of another party, and unapproving a paid invoice", async () => {
    const w = await world();
    const { inv, item, money } = await invoiceAndReceipt(w);
    expect(codes(await w.payments.apply({ key: "x1", principalId: MICHAEL, targetItemId: item, sourceItemId: money, amount: "400.00", date: "2026-12-06" }))).toEqual(["SETTLEMENT_EXCEEDS_OPEN"]);
    const bill = saved(await w.draft("invoice", "purchase"));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    expect(codes(await w.payments.apply({ key: "x2", principalId: MICHAEL, targetItemId: await invoiceItem(w, bill.documentId), sourceItemId: money, amount: "1.00", date: "2026-12-06" }))).toEqual(["SETTLEMENT_INVALID"]);
    posted(await w.payments.apply({ key: "x3", principalId: MICHAEL, targetItemId: item, sourceItemId: money, amount: "100.00", date: "2026-12-06" }));
    expect((await w.service.unapprove(inv.documentId, 1, MICHAEL)).status).toBe("refused");
  });

  it("refuses a settlement that went stale under the lock", async () => {
    const w = await world();
    const { item, money } = await invoiceAndReceipt(w);
    const [a, b] = await Promise.all([
      w.payments.apply({ key: "race-a", principalId: MICHAEL, targetItemId: item, sourceItemId: money, amount: "300.00", date: "2026-12-06" }),
      w.payments.apply({ key: "race-b", principalId: MICHAEL, targetItemId: item, sourceItemId: money, amount: "300.00", date: "2026-12-06" }),
    ]);
    expect([a.status, b.status].sort()).toEqual(["posted", "refused"]);
    expect(w.store.itemBalance(item).tx).toBe(7500n);
    tiesOut(w);
  });

  it("releases a settlement: the invoice reopens and its discount reverses", async () => {
    const w = await world();
    const inv = saved(await w.draft("invoice", "sales"));
    saved(await w.service.approve(inv.documentId, 1, MICHAEL));
    const item = await invoiceItem(w, inv.documentId);
    const r = posted(await w.payments.record({
      key: "r", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in",
      date: "2026-12-05", currency: "USD", amount: "367.50", via: { accountId: A.cash },
      applications: [{ itemId: item, amount: "367.50", discount: "7.50" }], discountAccountId: DISCOUNTS,
    }));
    expect((await w.service.settlementState(inv.documentId))!.state).toBe("paid");
    expect(net(w, DISCOUNTS)).toBe(750n);
    const [cash, discount] = r.settlementIds;
    const bounce = posted(await w.payments.release({ key: "bounce", principalId: MICHAEL, settlementId: cash!, date: "2026-12-09" }));
    // The bounced payment's invoice is back at its full amount: the discount was conditional on that payment (#36 M2).
    expect(w.store.itemBalance(item)).toEqual({ tx: 37500n, functional: 37500n });
    expect(w.store.itemBalance(r.itemIds[0]!).tx).toBe(-36750n);
    expect(net(w, DISCOUNTS)).toBe(0n);
    // No stray credit on receivables: only the invoice and the unapplied receipt hold anything.
    const holding = w.store.allOpenItems().filter((i) => w.store.itemBalance(i.id).tx !== 0n || w.store.itemBalance(i.id).functional !== 0n).map((i) => i.id).sort();
    expect(holding).toEqual([item, r.itemIds[0]!].sort());
    expect(bounce.settlementIds).toHaveLength(2);
    expect([w.store.isReleased(cash!), w.store.isReleased(discount!)]).toEqual([true, true]);
    expect(codes(await w.payments.release({ key: "bounce-again", principalId: MICHAEL, settlementId: cash!, date: "2026-12-09" }))).toEqual(["SETTLEMENT_RELEASE_INVALID"]);
    tiesOut(w);
  });

  it("releases a foreign-currency settlement together with its currency difference", async () => {
    const w = await world();
    const bill = saved(await w.draft("invoice", "purchase", {
      header: { entityId: UK, partyId: PAPERCO, documentDate: "2026-12-03", currency: "EUR" },
      lines: [{ accountId: A.supplies, description: "Paper", quantity: "1", unitPrice: "1200.00" }],
    }));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    const pay = posted(await w.payments.record({
      key: "p", principalId: MICHAEL, entityId: UK, partyId: PAPERCO, role: "supplier", direction: "out",
      date: "2026-12-10", currency: "EUR", amount: "1200.00", via: { accountId: TRANSIT, amount: "1020.00" },
      applications: [{ itemId: await invoiceItem(w, bill.documentId), amount: "1200.00" }],
    }));
    posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: pay.settlementIds[0]!, date: "2026-12-11" }));
    expect(net(w, FX, UK)).toBe(0n);
    expect((await w.service.settlementState(bill.documentId))!.state).toBe("unpaid");
    tiesOut(w);
  });

  it("writes off a short payment with a reason, and refuses one without", async () => {
    const w = await world();
    const { inv, item, money } = await invoiceAndReceipt(w);
    posted(await w.payments.apply({ key: "a", principalId: MICHAEL, targetItemId: item, sourceItemId: money, amount: "374.00", date: "2026-12-06" }));
    expect(codes(await w.payments.adjust({ key: "wo0", principalId: MICHAEL, itemId: item, amount: "1.00", accountId: BADDEBT, type: "write_off", date: "2026-12-07" }))).toEqual(["REASON_REQUIRED"]);
    const wo = posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: item, amount: "1.00", accountId: BADDEBT, type: "write_off", date: "2026-12-07", reason: "Bank charge on their side" }));
    expect(entries(w, wo.journalIds)).toEqual([[[BADDEBT, 100n], [A.receivables, -100n]]]);
    expect((await w.service.settlementState(inv.documentId))!.state).toBe("paid");
    tiesOut(w);
  });

  it("turns an AI agent's payment into a proposal", async () => {
    const w = await world();
    const r = await w.payments.record({
      key: "bot-pay", principalId: BOT, entityId: US, partyId: PAPERCO, role: "supplier", direction: "out",
      date: "2026-12-05", currency: "USD", amount: "10.00", via: { accountId: A.cash },
    });
    expect(r.status).toBe("proposed");
    expect(w.store.allJournals()).toHaveLength(0);
  });

  it("posts a retried receipt once", async () => {
    const w = await world();
    const req = { key: "dup", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer" as const, direction: "in" as const, date: "2026-12-05", currency: "USD", amount: "10.00", via: { accountId: A.cash } };
    const [a, b] = await Promise.all([w.payments.record(req), w.payments.record(req)]);
    expect([a.status, b.status]).toEqual(["posted", "posted"]);
    expect(w.store.allJournals()).toHaveLength(1);
  });
});

describe("random money: control accounts always equal their items (CLS-11)", () => {
  const COUNT = Number(process.env.TIE_OUT_COUNT ?? 1000);
  it(`holds over ${COUNT} random invoices, bills, receipts, payments, applications, discounts and releases`, async () => {
    const w = await world();
    let seed = 11;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const money = (max: number) => `${1 + rnd(max)}.${String(rnd(100)).padStart(2, "0")}`;
    const settled: string[] = [];
    for (let i = 0; i < COUNT; i++) {
      const roll = rnd(10);
      const uk = rnd(3) === 0;
      const entityId = uk ? UK : US;
      const sales = rnd(2) === 0;
      const currency = uk && rnd(2) === 0 ? "EUR" : uk ? "GBP" : "USD";
      if (roll < 4) {
        const d = await w.draft("invoice", sales ? "sales" : "purchase", {
          header: { entityId, partyId: sales ? ACME : PAPERCO, documentDate: "2026-12-03", currency },
          lines: [{ accountId: A.supplies, description: "x", quantity: "1", unitPrice: money(3000) }],
        });
        if (d.status === "saved") await w.service.approve(d.documentId, 1, MICHAEL);
      } else if (roll < 8) {
        const open = w.store.allOpenItems().filter((it) => it.entityId === entityId && it.currency === currency && it.documentId
          && it.partyId === (sales ? ACME : PAPERCO) && w.store.itemBalance(it.id).tx !== 0n);
        const target = open[rnd(Math.max(open.length, 1))];
        const owed = target ? w.store.itemBalance(target.id).tx : 0n;
        const amt = target ? (abs(owed) * BigInt(1 + rnd(100))) / 100n : 0n;
        const r = await w.payments.record({
          key: `m${i}`, principalId: MICHAEL, entityId, partyId: sales ? ACME : PAPERCO, role: sales ? "customer" : "supplier",
          direction: sales ? "in" : "out", date: `2026-12-${String(4 + rnd(20)).padStart(2, "0")}`, currency,
          amount: target && amt > 0n ? minorText(amt) : money(500),
          via: currency === "EUR" ? { accountId: TRANSIT, amount: money(2000) } : { accountId: rnd(2) ? A.cash : TRANSIT },
          applications: target && amt > 0n ? [{ itemId: target.id, amount: minorText(amt), ...(rnd(4) === 0 && amt > 100n ? { discount: "0.01" } : {}) }] : [],
          discountAccountId: DISCOUNTS,
        });
        if (r.status === "posted") settled.push(...r.settlementIds);
      } else if (roll === 8 && settled.length) {
        const pick = settled.splice(rnd(settled.length), 1)[0]!;
        await w.payments.release({ key: `rel${i}`, principalId: MICHAEL, settlementId: pick, date: "2026-12-27" });
      } else {
        const transit = w.store.allOpenItems().filter((it) => it.kind === "in_transit" && it.currency === w.store.entity(it.entityId)!.functionalCurrency && w.store.itemBalance(it.id).tx !== 0n);
        const t = transit[rnd(Math.max(transit.length, 1))];
        if (t) {
          const left = abs(w.store.itemBalance(t.id).tx);
          await w.payments.clear({ key: `c${i}`, principalId: MICHAEL, itemId: t.id, bankAccountId: A.cash, bankAmount: minorText(left + BigInt(rnd(3))), date: "2026-12-28" });
        }
      }
    }
    expect(w.store.allSettlements().length).toBeGreaterThan(COUNT / 10);
    tiesOut(w);
  });
});

function abs(x: bigint): bigint { return x < 0n ? -x : x; }
function minorText(x: bigint): string {
  const s = x.toString().padStart(3, "0");
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}
