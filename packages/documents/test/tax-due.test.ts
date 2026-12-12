// Tax due on payment (LED-15; review finding 12). Where the registration
// says so, approval posts the tax to tax-not-yet-due; each payment, netting
// or deposit moves its share to tax payable, dated on the payment; a
// write-off reverses the unpaid share, so it never falls due; releasing a
// payment moves the tax back. Every tax account equals its tax entries after
// each step.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand } from "@flexy/ledger";
import { TaxReturnService, type DocumentResult, type MoneyResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, BADDEBT, dueOnPayment, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const VAT = "acct-2200", PENDING = "acct-2201";

async function setup() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  for (const [id, code, name] of [[VAT, "2200", "VAT payable"], [PENDING, "2201", "VAT not yet due"]] as const) {
    await run({ type: "account.create", account: { id, code, name, type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  }
  await run({ type: "taxCode.create", code: "VAT_CASH", name: "VAT 20%, cash accounting", kind: "taxable", components: [
    { id: "vat", name: "VAT", authority: "HMRC", accountId: VAT, rates: [{ from: "2026-01-01", rate: "0.2" }] }] });
  // Cash accounting: the registration says tax falls due on payment, and waits in VAT not yet due till then.
  await dueOnPayment(w, "HMRC", PENDING);
  const inv = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-02" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "1000.00", taxCode: "VAT_CASH" }] }));
  saved(await w.service.approve(inv.documentId, 1, MICHAEL));
  const item = (await w.docs.openItemsFor(inv.documentId))[0]!.item.id;
  return { ...w, run, inv, item, returns: new TaxReturnService(w.docs, w.engine) };
}
type W = Awaited<ReturnType<typeof setup>>;

function net(w: World, accountId: string): bigint {
  const r = trialBalance(w.store, { entityIds: [US] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
function tiesOut(w: World): void {
  for (const accountId of [VAT, PENDING]) {
    const sum = w.store.allTaxEntries().filter((e) => e.journalId).reduce((t, e) => {
      const l = w.store.journal(e.journalId!)!.lines.find((x) => x.lineNo === e.lineNo)!;
      return l.accountId === accountId ? t + l.functionalAmount : t;
    }, 0n);
    expect([accountId, sum]).toEqual([accountId, net(w, accountId)]);
  }
  expect(checkInvariants(w.store)).toEqual([]);
}
const pay = (w: W, key: string, date: string, amount: string) => w.payments.record({
  key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date, currency: "USD", amount,
  via: { accountId: A.cash }, applications: [{ itemId: w.item, amount }],
});

describe("tax due on payment", () => {
  it("waits in not-yet-due at approval, and each payment makes its share due on its own date", async () => {
    const w = await setup();
    expect([net(w, PENDING), net(w, VAT), net(w, A.receivables)]).toEqual([-20000n, 0n, 120000n]);
    // Nothing is due yet, so a return for the invoice's month has nothing in it.
    const early = await w.returns.prepare({ entityId: US, authorities: ["HMRC"], from: "2026-12-01", to: "2026-12-31" });
    expect(early.status === "prepared" && early.amountDue).toBe(0n);

    // A third paid on Dec 10: 400.00 of the 1,200.00 makes 66.67 of the 200.00 due.
    const first = posted(await pay(w, "p1", "2026-12-10", "400.00"));
    expect(w.store.journal(first.journalIds[1]!)!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([[PENDING, 6667n], [VAT, -6667n]]);
    expect(w.store.allTaxEntries().filter((e) => !e.notYetDue && e.taxDate === "2026-12-10").map((e) => e.tax)).toEqual([-6667n]);
    // The rest on Dec 20: exactly what was left.
    posted(await pay(w, "p2", "2026-12-20", "800.00"));
    expect([net(w, PENDING), net(w, VAT)]).toEqual([0n, -20000n]);

    // The return for Dec 1–15 takes only the first payment's share.
    const mid = await w.returns.prepare({ entityId: US, authorities: ["HMRC"], from: "2026-12-01", to: "2026-12-15" });
    expect(mid.status === "prepared" && mid.amountDue).toBe(6667n);
    tiesOut(w);
  });

  it("moves the tax back when a payment is released, as when a check bounces", async () => {
    const w = await setup();
    const r = posted(await pay(w, "p1", "2026-12-10", "1200.00"));
    expect(net(w, VAT)).toBe(-20000n);
    posted(await w.payments.release({ key: "bounce", principalId: MICHAEL, settlementId: r.settlementIds[0]!, date: "2026-12-12" }));
    expect([net(w, PENDING), net(w, VAT)]).toEqual([-20000n, 0n]);
    tiesOut(w);
  });

  it("a write-off reverses the unpaid share of tax not yet due: it never falls due (review finding 12)", async () => {
    const w = await setup();
    // 1,000 plus 200 tax; 600 paid, 600 written off. Only 100 of tax becomes due.
    posted(await pay(w, "p1", "2026-12-10", "600.00"));
    const wo = posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: w.item, amount: "600.00", accountId: BADDEBT, type: "write_off", date: "2026-12-15", reason: "Customer closed" }));
    expect([net(w, PENDING), net(w, VAT), net(w, BADDEBT), net(w, A.receivables)]).toEqual([0n, -10000n, 50000n, 0n]);
    expect(wo.journalIds).toHaveLength(2);
    tiesOut(w);
  });

  it("releasing that write-off puts the tax back as not yet due, with the bad debt and the item (#36 M2)", async () => {
    const w = await setup();
    posted(await pay(w, "p1", "2026-12-10", "600.00"));
    const wo = posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: w.item, amount: "600.00", accountId: BADDEBT, type: "write_off", date: "2026-12-15", reason: "Customer closed" }));
    posted(await w.payments.release({ key: "undo-wo", principalId: MICHAEL, settlementId: wo.settlementIds[0]!, date: "2026-12-18" }));
    expect([net(w, PENDING), net(w, VAT), net(w, BADDEBT), net(w, A.receivables)]).toEqual([-10000n, -10000n, 0n, 60000n]);
    expect(w.store.itemBalance(w.item).tx).toBe(60000n);
    expect(w.store.itemBalance(wo.itemIds[0]!)).toEqual({ tx: 0n, functional: 0n });
    // The rest can still be paid, and its tax falls due then.
    posted(await pay(w, "p2", "2026-12-20", "600.00"));
    expect([net(w, PENDING), net(w, VAT), net(w, A.receivables)]).toEqual([0n, -20000n, 0n]);
    tiesOut(w);
  });

  it("a correction re-applies the payments, so the tax due follows the corrected document", async () => {
    const w = await setup();
    posted(await pay(w, "p1", "2026-12-10", "600.00"));
    saved(await w.service.correct({
      documentId: w.inv.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: US, partyId: ACME, documentDate: "2026-12-02" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "500.00", taxCode: "VAT_CASH" }],
    }));
    // Now 500 plus 100 tax, fully paid by the 600: all 100 of tax is due, none pending.
    expect([net(w, PENDING), net(w, VAT), net(w, A.receivables)]).toEqual([0n, -10000n, 0n]);
    tiesOut(w);
  });

  it("refuses a component whose tax would wait in the account it falls due to", async () => {
    const w = await setup();
    const r = await w.cmd({ type: "taxCode.create", code: "BAD", name: "Bad", kind: "taxable", components: [
      { id: "v", name: "VAT", authority: "HMRC", accountId: VAT, notYetDueAccountId: VAT, rates: [{ from: "2026-01-01", rate: "0.2" }] }] });
    expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["TAX_CODE_INVALID"]);
    // Nor may its tax post to where the registration keeps tax not yet due.
    const r2 = await w.cmd({ type: "taxCode.create", code: "BAD2", name: "Bad", kind: "taxable", components: [
      { id: "v", name: "VAT", authority: "HMRC", accountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.2" }] }] });
    expect(r2.status === "refused" && r2.errors.map((e) => e.code)).toEqual(["TAX_CODE_INVALID"]);
  });
});
