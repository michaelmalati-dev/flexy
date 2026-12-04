// Spend money, receive money and transfers (DOC-13, BNK-4). They post
// straight to the bank, with line coding and tax, take a number, open no
// item, and are corrected and voided like any document.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand } from "@flexy/ledger";
import type { DocumentResult, SaveDraftRequest } from "../src";
import { A, DEPT, MICHAEL, OPS_DEPT, UK, US } from "../../ledger/test/fixtures";
import { PAPERCO, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
const codes = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : []);
const TAX = "acct-2200";

async function setup() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  await run({ type: "account.create", account: { id: TAX, code: "2200", name: "Sales tax", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await run({ type: "taxCode.create", code: "SALES", name: "Sales tax", kind: "taxable", components: [
    { id: "s", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0825" }] }] });
  return w;
}
const doc = (kind: "cash" | "transfer", direction: "sales" | "purchase", header: Partial<SaveDraftRequest["header"]>, lines: SaveDraftRequest["lines"] = []): SaveDraftRequest => ({
  kind, direction, principalId: MICHAEL, header: { entityId: US, documentDate: "2026-12-03", ...header }, lines,
});
function journalOf(w: World, r: DocumentResult): [string, string, bigint][] {
  return saved(r).record.journalIds.flatMap((id) => w.store.journal(id)!.lines.map((l): [string, string, bigint] => [l.accountId, l.txCurrency, l.functionalAmount]));
}
function net(w: World, accountId: string, entity = US): bigint {
  const r = trialBalance(w.store, { entityIds: [entity] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}

describe("spend money and receive money", () => {
  it("spends straight from the bank, with coding, dimensions and tax", async () => {
    const w = await setup();
    const d = saved(await w.service.saveDraft(doc("cash", "purchase", { partyId: PAPERCO, bankAccountId: A.cash, reference: "Card 4417" }, [
      { accountId: A.supplies, description: "Paper", quantity: "1", unitPrice: "100.00", taxCode: "SALES", dimensions: { [DEPT]: OPS_DEPT } },
    ])));
    const a = saved(await w.service.approve(d.documentId, 1, MICHAEL));
    expect(a.record.number).toBe("SPD-000001");
    // Purchase tax with nothing recoverable configured posts to the tax account, as on a bill.
    expect(journalOf(w, a)).toEqual([[A.cash, "USD", -10825n], [A.supplies, "USD", 10000n], [TAX, "USD", 825n]]);
    expect(w.store.allOpenItems()).toHaveLength(0);
    expect(await w.service.settlementState(d.documentId)).toBeUndefined();
    expect(w.store.journal(a.record.journalIds[0]!)!.lines[1]!.dimensions).toEqual({ [DEPT]: OPS_DEPT });
  });

  it("receives money straight into the bank, and voids like any document", async () => {
    const w = await setup();
    const d = saved(await w.service.saveDraft(doc("cash", "sales", { bankAccountId: A.cash }, [{ accountId: A.software, description: "Walk-in sale", quantity: "2", unitPrice: "50.00", taxCode: "SALES" }])));
    const a = saved(await w.service.approve(d.documentId, 1, MICHAEL));
    expect([a.record.number, ...journalOf(w, a)]).toEqual(["RCV-000001", [A.cash, "USD", 10825n], [A.software, "USD", -10000n], [TAX, "USD", -825n]]);
    saved(await w.service.void(d.documentId, 1, MICHAEL));
    expect([net(w, A.cash), net(w, TAX), w.store.allTaxEntries().reduce((t, e) => t + e.tax, 0n)]).toEqual([0n, 0n, 0n]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("corrects a spend: a reversal and a replacement, nothing to settle", async () => {
    const w = await setup();
    const req = doc("cash", "purchase", { bankAccountId: A.cash }, [{ accountId: A.supplies, description: "Lunch", quantity: "1", unitPrice: "40.00" }]);
    const d = saved(await w.service.saveDraft(req));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const c = saved(await w.service.correct({ ...req, documentId: d.documentId, expectedVersion: 1, lines: [{ accountId: A.software, description: "Lunch", quantity: "1", unitPrice: "40.00" }] }));
    expect([c.record.number, c.record.currentVersion, net(w, A.supplies), net(w, A.software), net(w, A.cash)]).toEqual(["SPD-000001", 2, 0n, 4000n, -4000n]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("refuses a control account or a missing bank, and money in a currency the bank doesn't hold", async () => {
    const w = await setup();
    expect(codes(await w.service.saveDraft(doc("cash", "purchase", { bankAccountId: A.receivables }, [{ accountId: A.supplies, description: "x", quantity: "1", unitPrice: "1" }])))).toEqual(["BANK_ACCOUNT_REQUIRED"]);
    expect(codes(await w.service.saveDraft(doc("cash", "purchase", {}, [{ accountId: A.supplies, description: "x", quantity: "1", unitPrice: "1" }])))).toEqual(["BANK_ACCOUNT_REQUIRED"]);
    expect(codes(await w.service.saveDraft(doc("cash", "purchase", { bankAccountId: A.eurBank }, [{ accountId: A.supplies, description: "x", quantity: "1", unitPrice: "1" }])))).toEqual(["CURRENCY_NOT_ALLOWED"]);
  });
});

describe("transfers", () => {
  const SAVINGS = "acct-1002", USD_BANK = "acct-1003";
  async function banks() {
    const w = await setup();
    await w.cmd({ type: "account.create", account: { id: SAVINGS, code: "1002", name: "Savings", type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    await w.cmd({ type: "account.create", account: { id: USD_BANK, code: "1003", name: "Dollar account", type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, fixedCurrency: "USD" } });
    return w;
  }

  it("moves money between two accounts in one currency", async () => {
    const w = await banks();
    const d = saved(await w.service.saveDraft(doc("transfer", "purchase", { bankAccountId: A.cash, toBankAccountId: SAVINGS, amount: "500.00" })));
    const a = saved(await w.service.approve(d.documentId, 1, MICHAEL));
    expect([a.record.number, ...journalOf(w, a)]).toEqual(["TRF-000001", [SAVINGS, "USD", 50000n], [A.cash, "USD", -50000n]]);
  });

  it("posts a corrected amount or account: a transfer has no lines, so its header is what posts (LED-2)", async () => {
    const w = await banks();
    const d = saved(await w.service.saveDraft(doc("transfer", "purchase", { bankAccountId: A.cash, toBankAccountId: SAVINGS, amount: "500.00" })));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const r = saved(await w.service.correct({ ...doc("transfer", "purchase", { bankAccountId: A.cash, toBankAccountId: SAVINGS, amount: "450.00" }), documentId: d.documentId, expectedVersion: 1 }));
    expect([r.record.eventCount, net(w, SAVINGS), net(w, A.cash)]).toEqual([2, 45000n, -45000n]);
  });

  it("records both amounts across currencies; their ratio is the rate", async () => {
    const w = await banks();
    // US entity: 1,060.00 dollars leave, 1,000.00 euros arrive, so the euros are booked at 1.06.
    const d = saved(await w.service.saveDraft(doc("transfer", "purchase", { bankAccountId: A.cash, toBankAccountId: A.eurBank, amount: "1060.00", toAmount: "1000.00" })));
    const a = saved(await w.service.approve(d.documentId, 1, MICHAEL));
    expect(journalOf(w, a)).toEqual([[A.eurBank, "EUR", 106000n], [A.cash, "USD", -106000n]]);
    expect(w.store.journal(a.record.journalIds[0]!)!.lines[0]!.functionalRate?.rate).toBe("1.06");
    // UK entity: 1,000.00 euros leave, 840.00 pounds arrive.
    const uk = saved(await w.service.saveDraft(doc("transfer", "purchase", { entityId: UK, currency: "EUR", bankAccountId: A.eurBank, toBankAccountId: A.cash, amount: "1000.00", toAmount: "840.00" })));
    const b = saved(await w.service.approve(uk.documentId, 1, MICHAEL));
    expect(journalOf(w, b)).toEqual([[A.cash, "GBP", 84000n], [A.eurBank, "EUR", -84000n]]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("refuses the same account, lines, a missing amount, and two foreign currencies", async () => {
    const w = await banks();
    expect(codes(await w.service.saveDraft(doc("transfer", "purchase", { bankAccountId: A.cash, toBankAccountId: A.cash, amount: "1.00" })))).toEqual(["TRANSFER_SAME_ACCOUNT"]);
    expect(codes(await w.service.saveDraft(doc("transfer", "purchase", { bankAccountId: A.cash, toBankAccountId: SAVINGS, amount: "1.00" }, [{ accountId: A.supplies, description: "x", quantity: "1", unitPrice: "1" }])))).toEqual(["TRANSFER_LINES"]);
    expect(codes(await w.service.saveDraft(doc("transfer", "purchase", { bankAccountId: A.cash, toBankAccountId: SAVINGS })))).toEqual(["AMOUNT_INVALID"]);
    expect(codes(await w.service.saveDraft(doc("transfer", "purchase", { bankAccountId: A.cash, toBankAccountId: A.eurBank, amount: "1.00" })))).toEqual(["AMOUNT_INVALID"]);
    const both = saved(await w.service.saveDraft(doc("transfer", "purchase", { entityId: UK, currency: "EUR", bankAccountId: A.eurBank, toBankAccountId: USD_BANK, amount: "10.00", toAmount: "11.00" })));
    expect(codes(await w.service.approve(both.documentId, 1, MICHAEL))).toEqual(["CURRENCY_NOT_ALLOWED"]);
  });
});
