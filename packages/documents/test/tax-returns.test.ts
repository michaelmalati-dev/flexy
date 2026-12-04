// Tax returns, filing and remittance (LED-16). The documents design's build
// test: the March example posts to the cent (here in December), the return
// can't change after filing, and the tax account equals the unremitted
// entries after every step.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand } from "@flexy/ledger";
import { TaxReturnService, type DocumentResult, type PreparedReturn } from "../src";
import { A, BOT, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, AP, PAPERCO, TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
const TAX = "acct-2200", OTHER = "acct-4800", STATE = "party-state";

async function setup() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  await run({ type: "account.create", account: { id: TAX, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await run({ type: "account.create", account: { id: OTHER, code: "4800", name: "Other income", type: "revenue", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await run({ type: "party.create", party: { id: STATE, name: "State Department of Revenue", roles: [{ role: "supplier", controlAccountId: AP, termsDays: 20 }] } });
  await run({ type: "taxCode.create", code: "SALES", name: "State and city sales tax", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }], boxes: { base: "1", tax: "2" } },
    { id: "city", name: "City", authority: "City", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.02" }], boxes: { tax: "3" } },
  ] });
  await run({ type: "taxCode.create", code: "ZERO", name: "Zero-rated", kind: "zero_rated" });
  await run({ type: "taxCode.create", code: "DISTRICT", name: "State and a 0% district", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
    { id: "district", name: "District", authority: "District", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0" }] },
  ] });
  await run({ type: "taxCode.create", code: "PURCH2", name: "State recoverable, city not", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
    { id: "city", name: "City", authority: "City", accountId: TAX, recoverable: "0", rates: [{ from: "2026-01-01", rate: "0.05" }] },
  ] });
  return { ...w, returns: new TaxReturnService(w.docs, w.engine) };
}
type W = Awaited<ReturnType<typeof setup>>;

async function sell(w: W, kind: "invoice" | "credit_note", date: string, amount: string, taxCode = "SALES") {
  const d = saved(await w.draft(kind, "sales", { header: { entityId: US, partyId: ACME, documentDate: date }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: amount, taxCode }] }));
  return saved(await w.service.approve(d.documentId, 1, MICHAEL));
}
function taxBalance(w: World): bigint {
  const r = trialBalance(w.store, { entityIds: [US] }).find((x) => x.accountId === TAX);
  return r ? r.debit - r.credit : 0n;
}
async function prepared(w: W, from: string, to: string): Promise<PreparedReturn> {
  const p = await w.returns.prepare({ entityId: US, authorities: ["State", "City"], from, to });
  if (p.status !== "prepared") throw new Error(show(p));
  return p;
}

describe("the design's example: a return, a remittance and a late credit note", () => {
  it("posts to the cent, locks the filed return, and keeps the tax account equal to the unremitted entries", async () => {
    const w = await setup();
    // "March": taxable sales of 5,000.00 at 6.25% state and 2% city.
    await sell(w, "invoice", "2026-12-02", "3000.00");
    await sell(w, "invoice", "2026-12-04", "2000.00");
    expect(taxBalance(w)).toBe(-41250n);

    const first = await prepared(w, "2026-12-01", "2026-12-10");
    expect([first.amountDue, first.problems]).toEqual([41250n, []]);
    expect(first.figures).toEqual({
      "box.1": "500000", "box.2": "31250", "box.3": "10000",
      "sales.base.taxable": "500000", "sales.tax.City.city": "10000", "sales.tax.State.state": "31250",
    });
    const filed = await w.returns.file({ prepared: first, principalId: MICHAEL, filedOn: "2026-12-12", reference: "ST-2026-12A" });
    expect(filed.status).toBe("filed");
    expect(taxBalance(w)).toBe(-41250n); // filing posts nothing

    // The remittance, less a 0.5% filing allowance: tax payable 412.50; payments in transit 410.44; other income 2.06.
    const remit = await w.returns.remit({ key: "remit", principalId: MICHAEL, returnId: first.id, date: "2026-12-12", viaAccountId: TRANSIT, partyId: STATE, allowanceRate: "0.005", allowanceAccountId: OTHER });
    if (remit.status !== "posted") throw new Error(show(remit));
    expect(w.store.journal(remit.journalIds[0]!)!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([[TAX, 41250n], [OTHER, -206n], [TRANSIT, -41044n]]);
    expect(taxBalance(w)).toBe(0n);
    expect(w.store.taxReturn(first.id)!.status).toBe("paid");

    // "Apr 25": a credit note dated in the filed period, for 100.00 of goods.
    await sell(w, "credit_note", "2026-12-08", "100.00");
    expect(taxBalance(w)).toBe(825n); // owed back

    // The filed return can't change: the same period prepares with nothing new in it, and can't be filed again.
    const again = await prepared(w, "2026-12-01", "2026-12-10");
    expect(again.lines.map((l) => l.adjustmentFor)).toEqual([undefined, undefined]);
    expect((await w.returns.file({ prepared: again, principalId: MICHAEL, filedOn: "2026-12-13" })).status).toBe("refused");
    expect(w.store.taxReturn(first.id)!.amountDue).toBe(41250n);

    // The next return takes the credit note as an adjustment for the earlier period, reducing what is due.
    const next = await prepared(w, "2026-12-11", "2026-12-20");
    expect(next.lines.map((l) => [l.entry.authority, l.functional, l.adjustmentFor])).toEqual([["State", 625n, "2026-12-08"], ["City", 200n, "2026-12-08"]]);
    expect([next.amountDue, next.figures.adjustments, next.problems]).toEqual([-825n, "-825", []]);
    expect(checkInvariants(w.store)).toEqual([]);
  });
});

describe("return bases (LED-16)", () => {
  it("counts a base once however many components tax it, and once on a return for one authority", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    await sell(w, "credit_note", "2026-12-03", "100.00");
    const both = await prepared(w, "2026-12-01", "2026-12-10");
    expect([both.figures["sales.base.taxable"], both.figures["box.1"]]).toEqual(["90000", "90000"]);
    const city = await w.returns.prepare({ entityId: US, authorities: ["City"], from: "2026-12-01", to: "2026-12-10" });
    if (city.status !== "prepared") throw new Error(show(city));
    expect([city.figures["sales.base.taxable"], city.figures["box.1"], city.amountDue]).toEqual(["90000", undefined, 1800n]);
  });
});

describe("zero-rated and exempt sales on the return (LED-16)", () => {
  it("reports zero-rated sales, and takes them off again when the invoice is corrected or voided", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const zero = await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    const p = await prepared(w, "2026-12-01", "2026-12-10");
    expect([p.figures["sales.base.zero_rated"], p.figures["sales.base.taxable"], p.amountDue]).toEqual(["40000", "100000", 8250n]);

    // Corrected to 300.00: the old 400.00 comes off and the new 300.00 goes on.
    const v = (await w.docs.loadVersion(zero.documentId, 1))!;
    const fixed = saved(await w.service.correct({
      documentId: zero.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...v.header },
      lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "300.00", taxCode: "ZERO" }],
    }));
    expect((await prepared(w, "2026-12-01", "2026-12-10")).figures["sales.base.zero_rated"]).toBe("30000");

    // Voided: nothing zero-rated is left to report.
    saved(await w.service.void(zero.documentId, fixed.version, MICHAEL));
    expect((await prepared(w, "2026-12-01", "2026-12-10")).figures["sales.base.zero_rated"]).toBe("0");
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("takes zero-rated sales off when an invoice is unapproved", async () => {
    const w = await setup();
    const zero = await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    saved(await w.service.unapprove(zero.documentId, 1, MICHAEL));
    expect((await prepared(w, "2026-12-01", "2026-12-10")).figures["sales.base.zero_rated"]).toBe("0");
  });
});

describe("review of the return figures (LED-16)", () => {
  async function buy(w: W, amount: string, taxCode: string) {
    const d = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03" }, lines: [{ accountId: A.supplies, description: "Parts", quantity: "1", unitPrice: amount, taxCode }] }));
    return saved(await w.service.approve(d.documentId, 1, MICHAEL));
  }

  it("files State and City separately, each showing the zero-rated sales, and locks neither on them", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    const state = await w.returns.prepare({ entityId: US, authorities: ["State"], from: "2026-12-01", to: "2026-12-10" });
    const city = await w.returns.prepare({ entityId: US, authorities: ["City"], from: "2026-12-01", to: "2026-12-10" });
    if (state.status !== "prepared" || city.status !== "prepared") throw new Error(show([state, city]));
    expect([state.figures["sales.base.zero_rated"], city.figures["sales.base.zero_rated"]]).toEqual(["40000", "40000"]);
    const s1 = await w.returns.file({ prepared: state, principalId: MICHAEL, filedOn: "2026-12-12" });
    const s2 = await w.returns.file({ prepared: city, principalId: MICHAEL, filedOn: "2026-12-12" });
    expect([s1.status, s2.status]).toEqual(["filed", "filed"]);
    expect([w.store.taxReturn(state.id)!.figures["sales.base.zero_rated"], w.store.taxReturn(city.id)!.figures["sales.base.zero_rated"]]).toEqual(["40000", "40000"]);
  });

  it("counts a base once when one component charges 0%", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00", "DISTRICT");
    const p = await w.returns.prepare({ entityId: US, authorities: ["State", "District"], from: "2026-12-01", to: "2026-12-10" });
    if (p.status !== "prepared") throw new Error(show(p));
    expect(p.figures["sales.base.taxable"]).toBe("100000");
  });

  it("counts a purchase base once when one component can't be recovered, and unapprove leaves no unrecoverable tax standing", async () => {
    const w = await setup();
    const bill = await buy(w, "1000.00", "PURCH2");
    const p = await prepared(w, "2026-12-01", "2026-12-10");
    expect(p.figures["purchases.base.taxable"]).toBe("100000");
    saved(await w.service.unapprove(bill.documentId, 1, MICHAEL));
    const entries = w.store.allTaxEntries().filter((e) => e.documentId === bill.documentId);
    expect([entries.reduce((t, e) => t + e.base, 0n), entries.reduce((t, e) => t + (e.nonRecoverable ?? 0n), 0n)]).toEqual([0n, 0n]);
  });
});

describe("filing and paying a return like any posting", () => {
  it("refuses a return whose tax account doesn't tie out, a second remittance, and an AI agent filing alone", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const p = await prepared(w, "2026-12-01", "2026-12-10");
    // Someone posts straight to the tax account, outside any document.
    expect((await w.engine.submit({ mode: "post", key: "stray", principalId: MICHAEL, source: { type: "manual_journal" },
      journals: [{ entityId: US, effectiveDate: "2026-12-05", lines: [{ accountId: TAX, amount: 1000n }, { accountId: A.cash, amount: -1000n }] }] })).status).toBe("posted");
    const bad = await prepared(w, "2026-12-01", "2026-12-10");
    expect(bad.problems).toEqual(["Sales tax payable holds -72.50 USD, but its unremitted tax entries come to -82.50 USD"]);
    expect((await w.returns.file({ prepared: bad, principalId: MICHAEL, filedOn: "2026-12-12" })).status).toBe("refused");
    expect((await w.returns.file({ prepared: p, principalId: BOT, filedOn: "2026-12-12" })).status).toBe("proposed");
  });

  it("pays a return once, straight from the bank", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const p = await prepared(w, "2026-12-01", "2026-12-10");
    expect((await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2026-12-11" })).status).toBe("filed");
    expect((await w.returns.remit({ key: "r1", principalId: MICHAEL, returnId: p.id, date: "2026-12-11", viaAccountId: A.cash })).status).toBe("posted");
    expect((await w.returns.remit({ key: "r2", principalId: MICHAEL, returnId: p.id, date: "2026-12-11", viaAccountId: A.cash })).status).toBe("refused");
    expect(taxBalance(w)).toBe(0n);
  });
});
