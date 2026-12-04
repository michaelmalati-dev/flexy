// Negative lines and negative totals (#36 L4; DOC-1, DOC-3; Michael's call,
// Dec 3, 2026). A line may have a negative quantity or price, such as a
// discount line. A document whose total is on the wrong side for its kind
// never posts: a negative invoice or bill is a credit note.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand } from "@flexy/ledger";
import { allocate, type DocumentResult, type MoneyResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, AP, CONSULT, DISCOUNTS, PAPERCO, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const TAX = "acct-2200";
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const errors = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => [e.code, e.field, e.message]) : [[r.status]]);
function net(w: World, accountId: string): bigint {
  const r = trialBalance(w.store, { entityIds: [US] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
function tiesOut(w: World): void {
  for (const accountId of [A.receivables, AP]) {
    const open = w.store.allOpenItems().filter((i) => i.controlAccountId === accountId).reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
    expect([accountId, open]).toEqual([accountId, net(w, accountId)]);
  }
  // The tax account equals its tax entries.
  const tax = w.store.allTaxEntries().filter((e) => e.journalId).reduce((t, e) => {
    const l = w.store.journal(e.journalId!)!.lines.find((x) => x.lineNo === e.lineNo)!;
    return l.accountId === TAX ? t + l.functionalAmount : t;
  }, 0n);
  expect(tax).toBe(net(w, TAX));
  expect(checkInvariants(w.store)).toEqual([]);
}
async function taxed() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(show(r)); };
  await run({ type: "account.create", account: { id: TAX, code: "2200", name: "Sales tax", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await run({ type: "taxCode.create", code: "SALES", name: "Sales tax 8.25%", kind: "taxable", components: [
    { id: "s", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0825" }] }] });
  return w;
}
const lineOf = (description: string, quantity: string, unitPrice: string, taxCode?: string) => ({ accountId: A.software, description, quantity, unitPrice, taxCode });
async function approved(w: World, lines: ReturnType<typeof lineOf>[], taxMode?: "exclusive" | "inclusive") {
  const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-03", taxMode }, lines }));
  const a = saved(await w.service.approve(d.documentId, 1, MICHAEL));
  const journal = w.store.journal(a.record.journalIds[0]!)!;
  return { id: d.documentId, version: d.current, item: (await w.docs.openItemsFor(d.documentId))[0]!.item.id, lines: journal.lines.map((l) => [l.accountId, l.functionalAmount]) };
}

describe("a negative line is allowed while the total stays on the document's side (#36 L4)", () => {
  it("a discount line by a negative quantity, and one by a negative price, come to the same invoice", async () => {
    for (const discount of [lineOf("Discount", "-1", "50.00"), lineOf("Discount", "1", "-50.00")]) {
      const w = await world();
      const inv = await approved(w, [lineOf("Work", "3", "125.00"), discount]);
      expect(inv.version.lines.map((l) => l.amount)).toEqual([37500n, -5000n]);
      expect(inv.version.subtotal).toBe(32500n);
      expect(inv.lines).toEqual([[A.receivables, 32500n], [A.software, -37500n], [A.software, 5000n]]);
      expect((await w.service.settlementState(inv.id))!.state).toBe("unpaid");
      tiesOut(w);
    }
  });

  it("tax on a negative line reduces the tax, to the cent", async () => {
    const w = await taxed();
    // 199.99 less a 33.33 discount, both taxed at 8.25%: base 166.66, tax 13.75 (13.74945 rounded).
    const inv = await approved(w, [lineOf("Work", "1", "199.99", "SALES"), lineOf("Discount", "-1", "33.33", "SALES")]);
    expect(inv.lines).toEqual([[A.receivables, 18041n], [A.software, -19999n], [A.software, 3333n], [TAX, -1375n]]);
    const entries = w.store.allTaxEntries().filter((e) => e.documentId === inv.id);
    expect([entries.reduce((t, e) => t + e.base, 0n), entries.reduce((t, e) => t + e.tax, 0n)]).toEqual([-16666n, -1375n]);
    tiesOut(w);
  });

  it("a taxed line with an untaxed discount line: the tax is on the taxed line alone", async () => {
    const w = await taxed();
    const inv = await approved(w, [lineOf("Work", "2", "100.00", "SALES"), lineOf("Discount", "-1", "40.00", "EXEMPT")]);
    expect(inv.lines).toEqual([[A.receivables, 17650n], [A.software, -20000n], [A.software, 4000n], [TAX, -1650n]]);
    tiesOut(w);
  });

  it("tax-inclusive prices with a negative line: the total is the sum of the prices, and the tax comes out of it", async () => {
    const w = await taxed();
    // 216.50 less 36.08 inclusive = 180.42 owed; 180.42 / 1.0825 = 166.67 before tax, 13.75 tax.
    const inv = await approved(w, [lineOf("Work", "1", "216.50", "SALES"), lineOf("Discount", "-1", "36.08", "SALES")], "inclusive");
    expect(inv.lines[0]).toEqual([A.receivables, 18042n]);
    expect(inv.lines.reduce((t, l) => t + (l[1] as bigint), 0n)).toBe(0n);
    expect(net(w, TAX)).toBe(-1375n);
    expect(net(w, A.software)).toBe(-16667n);
    tiesOut(w);
  });

  it("an invoice with a discount line is paid with an early-payment discount, and closes to the cent", async () => {
    const w = await taxed();
    const inv = await approved(w, [lineOf("Work", "1", "199.99", "SALES"), lineOf("Discount", "-1", "33.33", "SALES")]);
    posted(await w.payments.record({
      key: "pay", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "176.80",
      via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: "176.80", discount: "3.61" }], discountAccountId: DISCOUNTS,
    }));
    expect(w.store.itemBalance(inv.item)).toMatchObject({ tx: 0n, functional: 0n });
    expect((await w.service.settlementState(inv.id))!.state).toBe("paid");
    expect([net(w, A.receivables), net(w, A.cash), net(w, DISCOUNTS)]).toEqual([0n, 17680n, 361n]);
    tiesOut(w);
  });

  it("a bill and a credit note take a negative line too", async () => {
    const w = await world();
    const bill = saved(await w.draft("invoice", "purchase", { lines: [{ accountId: A.supplies, description: "Paper", quantity: "3", unitPrice: "125.00" }, { accountId: A.supplies, description: "Rebate", quantity: "-1", unitPrice: "25.00" }] }));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    const cn = saved(await w.draft("credit_note", "sales", { lines: [{ accountId: A.software, description: "Credit", quantity: "1", unitPrice: "100.00" }, { accountId: A.software, description: "Restocking", quantity: "1", unitPrice: "-15.00" }] }));
    saved(await w.service.approve(cn.documentId, 1, MICHAEL));
    expect([net(w, AP), net(w, A.receivables)]).toEqual([-35000n, -8500n]);
    tiesOut(w);
  });
});

describe("a document whose total has the wrong sign for its kind never posts (#36 L4)", () => {
  for (const [kind, direction, message] of [
    ["invoice", "sales", "A sales invoice can't have a negative total; issue a credit note instead"],
    ["invoice", "purchase", "A bill can't have a negative total; issue a supplier credit instead"],
    ["credit_note", "sales", "A credit note can't have a negative total; issue a sales invoice instead"],
    ["credit_note", "purchase", "A supplier credit can't have a negative total; issue a bill instead"],
    ["expense_claim", "purchase", "An expense claim can't have a negative total"],
    ["cash", "purchase", "Spend money can't have a negative total; enter it as receive money instead"],
    ["cash", "sales", "Receive money can't have a negative total; enter it as spend money instead"],
  ] as const) {
    it(`${direction} ${kind} of -375.00: approval is refused, and no number, journal or item is issued`, async () => {
      const w = await world();
      const d = saved(await w.draft(kind, direction, {
        header: { entityId: US, partyId: kind === "expense_claim" ? "party-ann" : direction === "sales" ? ACME : PAPERCO, documentDate: "2026-12-03", bankAccountId: kind === "cash" ? A.cash : undefined },
        lines: [{ accountId: A.supplies, description: "x", quantity: "-3", unitPrice: "125.00" }],
      }));
      expect(d.current.subtotal).toBe(-37500n);
      expect(errors(await w.service.approve(d.documentId, 1, MICHAEL))).toEqual([["TOTAL_WRONG_SIGN", "lines", message]]);
      expect([w.store.allJournals().length, w.store.allOpenItems().length]).toEqual([0, 0]);
      const record = (await w.docs.loadDocument(d.documentId))!;
      expect([record.status, record.eventCount, record.number]).toEqual(["draft", 0, undefined]);
    });
  }

  it("a discount line bigger than the rest is refused the same way; a total of exactly zero is an empty document", async () => {
    const w = await world();
    const over = saved(await w.draft("invoice", "sales", { lines: [{ itemId: CONSULT, quantity: "1" }, lineOf("Discount", "-1", "125.01")] }));
    expect(errors(await w.service.approve(over.documentId, 1, MICHAEL)).map((e) => e[0])).toEqual(["TOTAL_WRONG_SIGN"]);
    const nil = saved(await w.draft("invoice", "sales", { lines: [{ itemId: CONSULT, quantity: "1" }, lineOf("Discount", "-1", "125.00")] }));
    expect(errors(await w.service.approve(nil.documentId, 1, MICHAEL)).map((e) => e[0])).toEqual(["DOCUMENT_EMPTY"]);
  });

  it("a quote or purchase order with a negative total is refused too: it could never become an invoice or a bill", async () => {
    const w = await world();
    for (const [kind, direction, message] of [["quote", "sales", "A quote can't have a negative total"], ["order", "purchase", "A purchase order can't have a negative total"]] as const) {
      const d = saved(await w.draft(kind, direction, { lines: [lineOf("Work", "1", "100.00"), lineOf("Credit", "-1", "250.00")] }));
      expect(errors(await w.service.approve(d.documentId, 1, MICHAEL))).toEqual([["TOTAL_WRONG_SIGN", "lines", message]]);
      const record = (await w.docs.loadDocument(d.documentId))!;
      expect([record.status, record.number]).toEqual(["draft", undefined]);
    }
    // A negative line is still fine while the total stays positive.
    const ok = saved(await w.draft("quote", "sales", { lines: [lineOf("Work", "1", "100.00"), lineOf("Discount", "-1", "25.00")] }));
    expect(saved(await w.service.approve(ok.documentId, 1, MICHAEL)).record.number).toBe("QU-000001");
  });

  it("lines that net to zero before tax still owe the tax; a total of zero says so", async () => {
    const w = await taxed();
    const inv = await approved(w, [lineOf("Work", "1", "100.00", "SALES"), lineOf("Last month's refund", "-1", "100.00", "EXEMPT")]);
    expect(inv.version.subtotal).toBe(0n);
    expect(inv.lines[0]).toEqual([A.receivables, 825n]);
    const cash = saved(await w.draft("cash", "sales", {
      header: { entityId: US, documentDate: "2026-12-03", bankAccountId: A.cash },
      lines: [lineOf("Work", "1", "100.00", "SALES"), lineOf("Last month's refund", "-1", "100.00", "EXEMPT")],
    }));
    const received = saved(await w.service.approve(cash.documentId, 1, MICHAEL));
    expect(w.store.journal(received.record.journalIds[0]!)!.lines[0]).toMatchObject({ accountId: A.cash, functionalAmount: 825n });
    tiesOut(w);
    const zero = [["DOCUMENT_EMPTY", undefined, "The total comes to zero, so there is nothing to approve"]];
    const nil = saved(await w.draft("invoice", "sales", { lines: [lineOf("Work", "1", "100.00"), lineOf("Back", "-1", "100.00")] }));
    expect(errors(await w.service.approve(nil.documentId, 1, MICHAEL))).toEqual(zero);
    const nilCash = saved(await w.draft("cash", "purchase", { header: { entityId: US, documentDate: "2026-12-03", bankAccountId: A.cash }, lines: [lineOf("Paper", "1", "0.00")] }));
    expect(errors(await w.service.approve(nilCash.documentId, 1, MICHAEL))).toEqual(zero);
  });

  it("tax-inclusive prices over lines of both signs: each line's base is its exact share rounded to the nearest cent", async () => {
    const w = await taxed();
    // 10.01 - 3.33 + 7.77 = 14.45 with tax; 13.35 before it. The exact shares are 9.2479, -3.0765 and 7.1786.
    const inv = await approved(w, [lineOf("A", "1", "10.01", "SALES"), lineOf("B", "-1", "3.33", "SALES"), lineOf("C", "1", "7.77", "SALES")], "inclusive");
    expect(inv.lines.filter(([a]) => a === A.software).map(([, v]) => v)).toEqual([-925n, 308n, -718n]);
    expect(net(w, TAX)).toBe(-110n);
    tiesOut(w);
  });

  it("allocate: each part is its exact share rounded down or up, and the largest fractions are the ones rounded up, whatever the signs", () => {
    let seed = 42n;
    const next = (n: bigint) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n); return (seed >> 33n) % n; };
    const floorDiv = (a: bigint, b: bigint) => (a % b < 0n ? a / b - 1n : a / b);
    for (let round = 0; round < 400; round++) {
      const weights = Array.from({ length: Number(next(5n)) + 1 }, () => next(20001n) - 10000n);
      const total = next(200001n) - 100000n;
      const sum = weights.reduce((t, w) => t + w, 0n);
      if (sum === 0n) continue;
      const parts = allocate(total, weights);
      expect(parts.reduce((t, p) => t + p, 0n)).toBe(total);
      // Exact share i is num_i / den, with den > 0.
      const den = sum < 0n ? -sum : sum;
      const nums = weights.map((w) => (sum < 0n ? -total * w : total * w));
      const shares = nums.map((n, i) => ({ up: parts[i]! - floorDiv(n, den), frac: n - floorDiv(n, den) * den }));
      for (const a of shares) {
        expect([weights, total, a.up === 0n || (a.up === 1n && a.frac > 0n)]).toEqual([weights, total, true]);
        for (const b of shares) if (a.up === 1n && b.up === 0n) expect([weights, total, a.frac >= b.frac]).toEqual([weights, total, true]);
      }
    }
  });

  it("tax can't turn a total around: a taxed negative total is refused, not posted as a credit", async () => {
    const w = await taxed();
    const d = saved(await w.draft("invoice", "sales", { lines: [lineOf("Work", "1", "10.00", "EXEMPT"), lineOf("Discount", "-1", "10.01", "SALES")] }));
    expect(errors(await w.service.approve(d.documentId, 1, MICHAEL)).map((e) => e[0])).toEqual(["TOTAL_WRONG_SIGN"]);
    expect(w.store.allTaxEntries()).toHaveLength(0);
  });

  it("a correction that adds a discount line keeps the invoice; one that takes it below zero is refused as changing sides", async () => {
    const w = await world();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const inv = await approved(w, [lineOf("Work", "3", "125.00")]);
    const change = (discount: string) => w.service.correct({ documentId: inv.id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [lineOf("Work", "3", "125.00"), lineOf("Discount", "-1", discount)] });
    expect(errors(await change("400.00")).map((e) => e[0])).toEqual(["TOTAL_CHANGES_SIDE"]);
    expect(w.store.allJournals()).toHaveLength(1);
    const ok = saved(await change("75.00"));
    expect(ok.current.subtotal).toBe(30000n);
    expect(w.store.itemBalance(inv.item).tx).toBe(30000n);
    tiesOut(w);
  });
});
