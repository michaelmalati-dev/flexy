// Currencies with no decimals (JPY) and three decimals (BHD) through
// documents and payments (#36 M9; engine invariant 6, DOC-1, DOC-13).
// Amounts are whole minor units of the currency's own scale at every step.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const codes = (r: DocumentResult | MoneyResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]);
function net(w: World, accountId: string): bigint {
  const r = trialBalance(w.store, { entityIds: [US] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
function tiesOut(w: World): void {
  const open = w.store.allOpenItems().filter((i) => i.controlAccountId === A.receivables).reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
  expect(open).toBe(net(w, A.receivables));
  expect(checkInvariants(w.store)).toEqual([]);
}

async function invoice(w: World, currency: string, quantity: string, unitPrice: string) {
  const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03", currency };
  const lines = [{ accountId: A.software, description: "Work", quantity, unitPrice }];
  const d = saved(await w.draft("invoice", "sales", { header, lines }));
  const a = saved(await w.service.approve(d.documentId, 1, MICHAEL));
  const [item] = await w.docs.openItemsFor(d.documentId);
  return { id: d.documentId, item: item!.item.id, subtotal: d.current.subtotal, journal: w.store.journal(a.record.journalIds[0]!)!, header, lines };
}
const receive = (w: World, key: string, currency: string, item: string, amount: string, usd: string) => w.payments.record({
  key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency, amount,
  via: { accountId: A.cash, amount: usd }, applications: [{ itemId: item, amount }],
});

describe("a currency with no decimals: JPY", () => {
  it("invoices, part pays, pays off and corrects in whole yen", async () => {
    const w = await world();
    // 3 x ¥1,250 = ¥3,750, at 0.0066 = 24.75 USD.
    const inv = await invoice(w, "JPY", "3", "1250");
    expect(inv.subtotal).toBe(3750n);
    expect(inv.journal.lines.map((l) => [l.accountId, l.txCurrency, l.txAmount, l.functionalAmount])).toEqual([
      [A.receivables, "JPY", 3750n, 2475n], [A.software, "JPY", -3750n, -2475n],
    ]);

    // A yen has no smaller unit: 12.5 yen is refused on a payment and on a line.
    expect(codes(await receive(w, "bad", "JPY", inv.item, "12.5", "0.08"))).toEqual(["AMOUNT_INVALID"]);
    const half = await w.draft("invoice", "sales", { header: inv.header, lines: [{ ...inv.lines[0]!, quantity: "1", unitPrice: "0.4" }] });
    expect(half.status === "saved" && half.current.subtotal).toBe(0n);

    posted(await receive(w, "p1", "JPY", inv.item, "1250", "8.25"));
    expect([w.store.itemBalance(inv.item).tx, (await w.service.settlementState(inv.id))!.state]).toEqual([2500n, "part_paid"]);
    posted(await receive(w, "p2", "JPY", inv.item, "2500", "16.50"));
    expect(w.store.itemBalance(inv.item)).toMatchObject({ tx: 0n, functional: 0n });
    expect((await w.service.settlementState(inv.id))!.state).toBe("paid");
    expect([net(w, A.receivables), net(w, A.cash)]).toEqual([0n, 2475n]);
    tiesOut(w);

    // Corrected down to 2 x ¥1,250: ¥1,250 of the last payment becomes a credit.
    const preview = await w.service.previewCorrection({ documentId: inv.id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: inv.header, lines: [{ ...inv.lines[0]!, quantity: "2" }] });
    expect(preview.status === "preview" && preview.sentences.at(-1)).toBe("Nothing will be left open on INV-000001.");
    const c = saved(await w.service.correct({ documentId: inv.id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: inv.header, lines: [{ ...inv.lines[0]!, quantity: "2" }] }));
    expect(c.current.subtotal).toBe(2500n);
    expect(w.store.itemBalance(inv.item).tx).toBe(0n);
    const credits = (await w.docs.openItems({ partyId: ACME })).filter((i) => i.open !== 0n).map((i) => [i.item.currency, i.open]);
    expect(credits).toEqual([["JPY", -1250n]]);
    tiesOut(w);
  });
});

describe("a currency with three decimals: BHD", () => {
  it("invoices, part pays and pays off in fils", async () => {
    const w = await world();
    w.store.addCurrency({ code: "BHD", minorScale: 3 });
    w.store.addRate({ from: "BHD", to: "USD", date: "2026-12-01", type: "daily", rate: "2.65", source: "test" });
    // 2 x 100.125 = 200.250 BHD, at 2.65 = 530.6625, rounded to 530.66 USD.
    const inv = await invoice(w, "BHD", "2", "100.125");
    expect(inv.subtotal).toBe(200250n);
    expect(inv.journal.lines.map((l) => [l.accountId, l.txCurrency, l.txAmount, l.functionalAmount])).toEqual([
      [A.receivables, "BHD", 200250n, 53066n], [A.software, "BHD", -200250n, -53066n],
    ]);
    // A fourth decimal is refused; three are exact.
    expect(codes(await receive(w, "bad", "BHD", inv.item, "1.0005", "2.65"))).toEqual(["AMOUNT_INVALID"]);

    posted(await receive(w, "p1", "BHD", inv.item, "100.125", "265.33"));
    expect([w.store.itemBalance(inv.item).tx, (await w.service.settlementState(inv.id))!.state]).toEqual([100125n, "part_paid"]);
    posted(await receive(w, "p2", "BHD", inv.item, "100.125", "265.33"));
    expect(w.store.itemBalance(inv.item)).toMatchObject({ tx: 0n, functional: 0n });
    expect((await w.service.settlementState(inv.id))!.state).toBe("paid");
    expect([net(w, A.receivables), net(w, A.cash)]).toEqual([0n, 53066n]);
    tiesOut(w);
  });

  it("a line of 0.0005 BHD rounds half away from zero to one fils", async () => {
    const w = await world();
    w.store.addCurrency({ code: "BHD", minorScale: 3 });
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-03", currency: "BHD" }, lines: [{ accountId: A.software, description: "x", quantity: "1", unitPrice: "0.0005" }, { accountId: A.software, description: "y", quantity: "3", unitPrice: "1.250" }] }));
    expect(d.current.lines.map((l) => l.amount)).toEqual([1n, 3750n]);
  });
});
