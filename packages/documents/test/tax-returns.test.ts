// Tax returns, filing and remittance (LED-16). The documents design's build
// test: the March example posts to the cent (here in December), the return
// can't change after filing, and the tax account equals the unremitted
// entries after every step.

import { describe, expect, it, vi } from "vitest";
import { checkInvariants, reversalDraft, trialBalance, type DraftJournal, type PostingRequest, type SetupCommand, type TaxEntry, type TaxEntryDraft } from "@flexy/ledger";
import { TaxReturnService, functionalBaseOf, type DocumentResult, type PreparedReturn } from "../src";
import { A, BOT, CONTROLLER, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, AP, BADDEBT, PAPERCO, TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
const TAX = "acct-2200", OTHER = "acct-4800", STATE = "party-state", PENDING = "acct-2201";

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
  await run({ type: "account.create", account: { id: PENDING, code: "2201", name: "Sales tax not yet due", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await run({ type: "taxCode.create", code: "DUE2", name: "Two 10% components, due on payment", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.1" }] },
    { id: "city", name: "City", authority: "City", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.1" }] },
  ] });
  await run({ type: "taxCode.create", code: "MIXED", name: "State on invoice, City on payment", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.1" }] },
    { id: "city", name: "City", authority: "City", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.1" }] },
  ] });
  await run({ type: "taxCode.create", code: "BOX2", name: "Two components, one base box", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.05" }], boxes: { base: "7" } },
    { id: "city", name: "City", authority: "City", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.01" }], boxes: { base: "7" } },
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
    // A combined return also shows each authority the base its own tax is charged on.
    expect(first.figures).toEqual({
      "box.1": "500000", "box.2": "31250", "box.3": "10000",
      "sales.base.taxable": "500000", "sales.base.taxable.City": "500000", "sales.base.taxable.State": "500000",
      "sales.tax.City.city": "10000", "sales.tax.State.state": "31250",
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

describe("re-review of the return figures (LED-16, #36 M4)", () => {
  const both = (w: W, from: string, to: string) => prepared(w, from, to);
  const one = async (w: W, authority: string, from: string, to: string) => {
    const p = await w.returns.prepare({ entityId: US, authorities: [authority], from, to });
    if (p.status !== "prepared") throw new Error(show(p));
    return p;
  };
  const file = async (w: W, p: PreparedReturn) => {
    const r = await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2026-12-31" });
    if (r.status !== "filed") throw new Error(show(r));
    return r;
  };

  it("counts each payment's base when one payment settles a due-on-payment invoice in two applications", async () => {
    const w = await setup();
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "DUE2");
    const item = (await w.docs.openItemsFor(inv.documentId))[0]!.item.id;
    expect((await w.payments.record({
      key: "pay", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "1200.00",
      via: { accountId: A.cash }, applications: [{ itemId: item, amount: "600.00" }, { itemId: item, amount: "600.00" }],
    })).status).toBe("posted");
    expect((await both(w, "2026-12-01", "2026-12-10")).figures["sales.base.taxable"]).toBe("100000");
  });

  it("counts the reversal and the replacement of one correction each once", async () => {
    // A reversal and replacement with equal bases (a sign flip) is now refused by TOTAL_CHANGES_SIDE (#56);
    // each still has its own base group, so both count, once each, alongside the original.
    const w = await setup();
    const inv = await sell(w, "invoice", "2026-12-02", "200.00");
    const v = (await w.docs.loadVersion(inv.documentId, 1))!;
    saved(await w.service.correct({
      documentId: inv.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...v.header },
      lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "100.00", taxCode: "SALES" }],
    }));
    const p = await both(w, "2026-12-01", "2026-12-10");
    expect([p.figures["sales.base.taxable"], p.figures["box.1"]]).toEqual(["10000", "10000"]);
  });

  it("counts a correction's reversal and replacement once each when their bases are equal", async () => {
    // 100.00 SALES + 300.00 ZERO corrected to -1 x 100.00 SALES + 300.00 ZERO: the total stays positive,
    // and the SALES reversal and replacement both carry a base of 100.00 in one posting.
    const w = await setup();
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-02" }, lines: [
      { accountId: A.software, description: "Taxed", quantity: "1", unitPrice: "100.00", taxCode: "SALES" },
      { accountId: A.software, description: "Export", quantity: "1", unitPrice: "300.00", taxCode: "ZERO" },
    ] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const v = (await w.docs.loadVersion(d.documentId, 1))!;
    saved(await w.service.correct({
      documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...v.header },
      lines: [
        { accountId: A.software, description: "Taxed", quantity: "-1", unitPrice: "100.00", taxCode: "SALES" },
        { accountId: A.software, description: "Export", quantity: "1", unitPrice: "300.00", taxCode: "ZERO" },
      ],
    }));
    const p = await both(w, "2026-12-01", "2026-12-10");
    expect([p.figures["sales.base.taxable"], p.figures["box.1"]]).toEqual(["-10000", "-10000"]);
  });

  it("counts a base once when State is due on the invoice and City on payment", async () => {
    const w = await setup();
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "MIXED");
    const item = (await w.docs.openItemsFor(inv.documentId))[0]!.item.id;
    expect((await w.payments.record({
      key: "pay", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "1200.00",
      via: { accountId: A.cash }, applications: [{ itemId: item, amount: "1200.00" }],
    })).status).toBe("posted");
    expect((await both(w, "2026-12-01", "2026-12-10")).figures["sales.base.taxable"]).toBe("100000");
  });

  it("brings zero-rated sales from a filed period into the next return, and never reports one twice to an authority", async () => {
    const w = await setup();
    const zero = await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    const first = await one(w, "State", "2026-12-01", "2026-12-10");
    expect(first.reported.map((l) => l.entry.base)).toEqual([-40000n]);
    await file(w, first);
    expect(w.store.taxReturn(first.id)!.reportedEntryIds).toEqual(first.reported.map((l) => l.entry.id));
    // A late sale dated in the filed period, and the void of the filed one.
    await sell(w, "invoice", "2026-12-05", "100.00", "ZERO");
    saved(await w.service.void(zero.documentId, 1, MICHAEL));
    // An overlapping State return reports neither the filed sale again nor misses the late ones.
    const next = await one(w, "State", "2026-12-05", "2026-12-31");
    expect([next.figures["sales.base.zero_rated"], next.reported.map((l) => l.adjustmentFor)]).toEqual(["-30000", ["2026-12-03", undefined]]);
    await file(w, next);
    expect((await one(w, "State", "2026-12-11", "2026-12-31")).figures["sales.base.zero_rated"]).toBeUndefined();
    // City has reported none of them yet.
    expect((await one(w, "City", "2026-12-01", "2026-12-31")).figures["sales.base.zero_rated"]).toBe("10000");
  });

  it("files only what prepare gives now: an edited return, or one that went stale, is refused", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const p = await both(w, "2026-12-01", "2026-12-10");
    const codesOf = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code) : [r.status]);
    expect(codesOf(await w.returns.file({ prepared: { ...p, amountDue: p.amountDue - 1n }, principalId: MICHAEL, filedOn: "2026-12-11" }))).toEqual(["TAX_RETURN_STALE"]);
    expect(codesOf(await w.returns.file({ prepared: { ...p, figures: { ...p.figures, "box.1": "1" } }, principalId: MICHAEL, filedOn: "2026-12-11" }))).toEqual(["TAX_RETURN_STALE"]);
    expect(codesOf(await w.returns.file({ prepared: { ...p, problems: [] , lines: p.lines.slice(1) }, principalId: MICHAEL, filedOn: "2026-12-11" }))).toEqual(["TAX_RETURN_STALE"]);
    await sell(w, "invoice", "2026-12-04", "50.00", "ZERO");
    expect(codesOf(await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2026-12-11" }))).toEqual(["TAX_RETURN_STALE"]);
    expect(codesOf(await w.returns.file({ prepared: await both(w, "2026-12-01", "2026-12-10"), principalId: MICHAEL, filedOn: "2026-12-11" }))).toEqual(["filed"]);
  });
});

describe("round-2 review of the return figures (LED-16)", () => {
  const codesOf = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code) : [r.status]);
  const payInvoice = async (w: W, key: string, item: string, date: string, amount: string) => expect((await w.payments.record({
    key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date, currency: "USD", amount,
    via: { accountId: A.cash }, applications: [{ itemId: item, amount }],
  })).status).toBe("posted");

  it("reports a mixed-timing base once across combined returns for different periods", async () => {
    const w = await setup();
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "MIXED");
    const item = (await w.docs.openItemsFor(inv.documentId))[0]!.item.id;
    await payInvoice(w, "p1", item, "2026-12-05", "600.00");
    const first = await prepared(w, "2026-12-01", "2026-12-15");
    expect(first.figures["sales.base.taxable"]).toBe("100000");
    expect((await w.returns.file({ prepared: first, principalId: MICHAEL, filedOn: "2026-12-16" })).status).toBe("filed");
    await payInvoice(w, "p2", item, "2026-12-20", "500.00");
    expect((await prepared(w, "2026-12-16", "2026-12-31")).figures["sales.base.taxable"]).toBeUndefined();
    // City alone still reports the share that fell due in its period.
    const city = await w.returns.prepare({ entityId: US, authorities: ["City"], from: "2026-12-16", to: "2026-12-31" });
    expect(city.status === "prepared" && city.figures["sales.base.taxable"]).toBe("41667");
  });

  it("counts a base box shared by two components once", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00", "BOX2");
    expect((await prepared(w, "2026-12-01", "2026-12-10")).figures["box.7"]).toBe("100000");
  });

  it("refuses an AI agent's filing, approved later, that would report a zero-rated sale the authority already has", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    const state = (from: string, to: string) => w.returns.prepare({ entityId: US, authorities: ["State"], from, to });
    const early = await state("2026-12-01", "2026-12-10");
    if (early.status !== "prepared") throw new Error(show(early));
    const proposal = await w.returns.file({ prepared: early, principalId: BOT, filedOn: "2026-12-11" });
    if (proposal.status !== "proposed") throw new Error(show(proposal));
    const month = await state("2026-12-01", "2026-12-31");
    if (month.status !== "prepared") throw new Error(show(month));
    expect((await w.returns.file({ prepared: month, principalId: MICHAEL, filedOn: "2026-12-31" })).status).toBe("filed");
    w.store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["approve_journals"] });
    expect(codesOf(await w.engine.approve(proposal.proposalId, CONTROLLER))).toEqual(["TAX_ENTRY_REPORTED"]);
    expect(w.store.taxReturn(early.id)).toBeUndefined();
  });

  it("refuses a filing that reports an entry that doesn't exist", async () => {
    const w = await setup();
    const r = await w.engine.submit({
      mode: "post", key: "bogus", principalId: MICHAEL, source: { type: "tax.return.file" }, journals: [],
      taxReturn: { action: "file", taxReturn: { id: "00000000-0000-8000-8000-000000000001", entityId: US, authorities: ["State"], from: "2026-12-01", to: "2026-12-31",
        status: "filed", entryIds: [], reportedEntryIds: ["00000000-0000-8000-8000-000000000002"], amountDue: 0n, figures: {}, filedBy: MICHAEL, filedOn: "2026-12-31" } },
    });
    expect(codesOf(r)).toEqual(["TAX_ENTRY_UNKNOWN"]);
  });

  it("replays a retried filing, and tells anyone else the return is filed", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const p = await prepared(w, "2026-12-01", "2026-12-10");
    const req = { prepared: p, principalId: MICHAEL, filedOn: "2026-12-11" };
    expect((await w.returns.file(req)).status).toBe("filed");
    expect((await w.returns.file(req)).status).toBe("filed");
    expect(codesOf(await w.returns.file({ ...req, filedOn: "2026-12-12" }))).toEqual(["TAX_RETURN_FILED"]);
    expect(codesOf(await w.returns.file({ ...req, prepared: await prepared(w, "2026-12-01", "2026-12-10") }))).toEqual(["TAX_RETURN_FILED"]);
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
    // Check 1 is evaluated again at filing: the copy prepared before the stray posting is refused too (#36 M4).
    const late = await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2026-12-12" });
    expect(late.status === "refused" && late.errors.map((e) => e.code)).toEqual(["TAX_TIE_OUT"]);
  });

  it("turns an AI agent's filing into a proposal for a person, and tells a person filing it meanwhile to decide on it", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const p = await prepared(w, "2026-12-01", "2026-12-10");
    const proposal = await w.returns.file({ prepared: p, principalId: BOT, filedOn: "2026-12-12" });
    if (proposal.status !== "proposed") throw new Error(show(proposal));
    for (const prepared_ of [p, await prepared(w, "2026-12-01", "2026-12-10")]) {
      const mine = await w.returns.file({ prepared: prepared_, principalId: MICHAEL, filedOn: "2026-12-12" });
      expect(mine.status === "refused" && [mine.errors.map((e) => e.code), mine.proposalId]).toEqual([["TAX_RETURN_PROPOSED"], proposal.proposalId]);
    }
  });

  it("files each authority once: a repeated authority is dropped in prepare and refused by the engine", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const p = await w.returns.prepare({ entityId: US, authorities: ["State", "State", "City"], from: "2026-12-01", to: "2026-12-10" });
    expect(p.status === "prepared" && p.request.authorities).toEqual(["State", "City"]);
    const raw = (authorities: string[], reportedEntryIds: string[], entityId = US, entryIds: string[] = []) => w.engine.submit({
      mode: "post", key: `raw-${authorities.join()}-${entityId}-${entryIds.length}`, principalId: MICHAEL, source: { type: "tax.return.file" }, journals: [],
      taxReturn: { action: "file", taxReturn: { id: `00000000-0000-8000-8000-00000000000${authorities.length + entryIds.length}`, entityId, authorities, from: "2026-12-01", to: "2026-12-31",
        status: "filed", entryIds, reportedEntryIds, amountDue: 0n, figures: {}, filedBy: MICHAEL, filedOn: "2026-12-31" } },
    });
    const codesOf = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code) : [r.status]);
    expect(codesOf(await raw(["State", "State"], []))).toEqual(["TAX_RETURN_INVALID"]);
    // A reported entry of another entity can't be reported on this entity's return.
    const zero = await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    const entry = w.store.allTaxEntries().find((e) => e.documentId === zero.documentId)!.id;
    expect(codesOf(await raw(["Other"], [entry], UK))).toEqual(["TAX_RETURN_INVALID"]);
    // Nor can a filed entry of another entity be locked into this entity's return.
    const taxed = w.store.allTaxEntries().find((e) => e.documentId !== zero.documentId && e.tax !== 0n)!.id;
    expect(codesOf(await raw(["Other"], [], UK, [taxed]))).toEqual(["TAX_RETURN_INVALID"]);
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

describe("return bases in the entity's currency (LED-16, #36 M5)", () => {
  const VAT = "acct-2210";
  async function uk() {
    const w = await setup();
    const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
    await run({ type: "account.create", account: { id: VAT, code: "2210", name: "VAT payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    await run({ type: "taxCode.create", code: "VAT20", name: "VAT 20%", kind: "taxable", components: [
      { id: "vat", name: "VAT", authority: "HMRC", accountId: VAT, rates: [{ from: "2026-01-01", rate: "0.2" }], boxes: { base: "6", tax: "1" } },
    ] });
    const invoice = async (currency: string, amount: string, taxCode = "VAT20", date = "2026-12-15") => {
      const d = saved(await w.draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: date, currency }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: amount, taxCode }] }));
      return saved(await w.service.approve(d.documentId, 1, MICHAEL));
    };
    const hmrc = async (from = "2026-12-01", to = "2026-12-31") => {
      const p = await w.returns.prepare({ entityId: UK, authorities: ["HMRC"], from, to });
      if (p.status !== "prepared") throw new Error(show(p));
      return p;
    };
    return { ...w, invoice, hmrc };
  }

  it("adds a GBP 1,000.00 and a EUR 1,000.00 sale as pounds, at the rate each posted at", async () => {
    const w = await uk();
    await w.invoice("GBP", "1000.00");
    await w.invoice("EUR", "1000.00"); // 0.8333 on Dec 15: 833.30 of sales and 166.66 of VAT
    const p = await w.hmrc();
    expect(p.figures).toEqual({ "box.1": "36666", "box.6": "183330", "sales.base.taxable": "183330", "sales.tax.HMRC.vat": "36666" });
    expect([p.amountDue, p.problems]).toEqual([36666n, []]);
    expect(w.store.allTaxEntries().filter((e) => e.entityId === UK).map((e) => [e.currency, e.base, e.functionalBase])).toEqual([["GBP", -100000n, -100000n], ["EUR", -100000n, -83330n]]);
  });

  it("converts zero-rated sales, which have no tax line, at the day's rate, and takes them off exactly when voided", async () => {
    const w = await uk();
    const zero = await w.invoice("EUR", "1000.00", "ZERO");
    expect((await w.hmrc()).figures["sales.base.zero_rated"]).toBe("83330");
    saved(await w.service.void(zero.documentId, 1, MICHAEL));
    expect((await w.hmrc()).figures["sales.base.zero_rated"]).toBe("0");
    expect(w.store.allTaxEntries().filter((e) => e.entityId === UK).map((e) => e.functionalBase)).toEqual([-83330n, 83330n]);
  });

  it("takes a foreign sale off at exactly the pounds it went on at, when it is unapproved", async () => {
    const w = await uk();
    const inv = await w.invoice("EUR", "1000.00", "VAT20", "2026-12-02"); // 0.8350 on Dec 2
    expect((await w.hmrc()).figures["sales.base.taxable"]).toBe("83500");
    saved(await w.service.unapprove(inv.documentId, 1, MICHAEL));
    const p = await w.hmrc();
    expect([p.figures["sales.base.taxable"], p.amountDue]).toEqual(["0", 0n]);
  });

  // --- Reversals undo exactly what was stored; rows from before 0024 (review of #70) ---
  const CASH_VAT = "acct-2211";
  type UkWorld = Awaited<ReturnType<typeof uk>>;
  const doc = async (w: UkWorld, kind: "invoice" | "credit_note", direction: "sales" | "purchase", amount: string, taxCode = "VAT20", date = "2026-12-15") => {
    const d = saved(await w.draft(kind, direction, { header: { entityId: UK, partyId: direction === "sales" ? ACME : PAPERCO, documentDate: date, currency: "EUR" },
      lines: [{ accountId: direction === "sales" ? A.software : A.supplies, description: "Goods", quantity: "1", unitPrice: amount, taxCode }] }));
    return saved(await w.service.approve(d.documentId, 1, MICHAEL));
  };
  const cashCode = async (w: UkWorld) => {
    for (const command of [
      { type: "account.create", account: { id: CASH_VAT, code: "2211", name: "VAT not yet due", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } },
      { type: "taxCode.create", code: "VATCASH", name: "VAT 20% due on payment", kind: "taxable", components: [
        { id: "vat", name: "VAT", authority: "HMRC", accountId: VAT, dueOn: "payment", notYetDueAccountId: CASH_VAT, rates: [{ from: "2026-01-01", rate: "0.2" }], boxes: { base: "6", tax: "1" } }] },
    ] as SetupCommand[]) expect((await w.cmd(command)).status).toBe("done");
  };
  const payIn = async (w: UkWorld, key: string, documentId: string, date: string, amount: string) => {
    const item = (await w.docs.openItemsFor(documentId))[0]!.item.id;
    const r = await w.payments.record({ key, principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date, currency: "EUR", amount,
      via: { accountId: A.cash, amount: "999.96" }, applications: [{ itemId: item, amount }] }); // 1,200.00 at 0.8333
    if (r.status !== "posted") throw new Error(show(r));
    return (await w.docs.settlementsFor(item))[0]!.id;
  };
  /** Makes every tax entry stored so far a row from before migration 0024: no functional base. Returns what each stored. */
  const age = (w: UkWorld): Map<string, bigint | undefined> => {
    const list = (w.store as unknown as { taxEntryList: TaxEntry[] }).taxEntryList;
    const was = new Map(list.map((e) => [e.id, e.functionalBase]));
    list.forEach((e, i) => { const { functionalBase: _f, ...old } = e; list[i] = old; });
    return was;
  };
  const ukEntries = (w: UkWorld) => w.store.allTaxEntries().filter((e) => e.entityId === UK);
  const baseFigures = (p: PreparedReturn) => Object.fromEntries(Object.entries(p.figures).filter(([k]) => k.includes(".base.") || k === "box.6"));

  it("takes a reversal's base from what its original stored, not from the rate now or the reversal's own amounts", async () => {
    const w = await uk();
    const zero = await w.invoice("EUR", "1000.00", "ZERO", "2026-12-10"); // posts at the Dec 1 rate, 0.8350
    expect((await w.cmd({ type: "rate.add", rate: { from: "EUR", to: "GBP", date: "2026-12-09", type: "daily", rate: "0.9", source: "late" } })).status).toBe("done");
    saved(await w.service.void(zero.documentId, 1, MICHAEL));
    expect((await w.hmrc()).figures["sales.base.zero_rated"]).toBe("0");
    // 277.76 on. Worked out again from the reversal's own tax line (333.33 x 55.56 / 66.67) it would be 277.78.
    const inv = await w.invoice("EUR", "333.33");
    saved(await w.service.unapprove(inv.documentId, 1, MICHAEL));
    expect((await w.hmrc()).figures["sales.base.taxable"]).toBe("0");
    expect(ukEntries(w).map((e) => e.functionalBase)).toEqual([-83500n, 83500n, -27776n, 27776n]);
  });

  it("undoes foreign purchases, credit notes, corrections and tax due on payment at exactly what each stored", async () => {
    const w = await uk();
    await cashCode(w);
    const bill = await doc(w, "invoice", "purchase", "600.01");
    const credit = await doc(w, "credit_note", "sales", "100.01");
    const sale = await doc(w, "invoice", "sales", "333.33", "VAT20", "2026-12-02"); // 0.8350
    const cash = await doc(w, "invoice", "sales", "1000.00", "VATCASH", "2026-12-02");
    const settlement = await payIn(w, "pay", cash.documentId, "2026-12-16", "1200.00"); // due at 0.8333
    expect(baseFigures(await w.hmrc())).toEqual({ "box.6": "152828", "purchases.base.taxable": "49999", "sales.base.taxable": "102829" });
    // The sale moves to Dec 15 (another rate) and 300.00: the old base comes off at 0.8350, the new one goes on at 0.8333.
    const v = (await w.docs.loadVersion(sale.documentId, 1))!;
    const fixed = saved(await w.service.correct({ documentId: sale.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { ...v.header, documentDate: "2026-12-15" }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "300.00", taxCode: "VAT20" }] }));
    expect((await w.hmrc()).figures["sales.base.taxable"]).toBe(String(102829 - 27833 + 24999));
    saved(await w.service.void(bill.documentId, 1, MICHAEL));
    saved(await w.service.void(credit.documentId, 1, MICHAEL));
    saved(await w.service.void(sale.documentId, fixed.version, MICHAEL));
    expect((await w.payments.release({ key: "release", principalId: MICHAEL, settlementId: settlement, date: "2026-12-16" })).status).toBe("posted");
    saved(await w.service.unapprove(cash.documentId, 1, MICHAEL));
    expect(baseFigures(await w.hmrc())).toEqual({ "box.6": "0", "purchases.base.taxable": "0", "sales.base.taxable": "0" });
    expect(ukEntries(w).reduce((t, e) => t + e.functionalBase!, 0n)).toBe(0n);
  });

  it("gives rows from before 0024 the base their own posting's rate gives, reversal rows included, and never moves it", async () => {
    const w = await uk();
    await cashCode(w);
    // Posted, and some of it undone, before the migration.
    await doc(w, "invoice", "purchase", "600.01");
    const undoneBill = await doc(w, "invoice", "purchase", "333.33");
    saved(await w.service.unapprove(undoneBill.documentId, 1, MICHAEL));
    const undoneSale = await doc(w, "invoice", "sales", "333.33");
    saved(await w.service.unapprove(undoneSale.documentId, 1, MICHAEL));
    await doc(w, "credit_note", "sales", "100.01");
    const zero = await doc(w, "invoice", "sales", "300.00", "ZERO", "2026-12-02");
    const zv = (await w.docs.loadVersion(zero.documentId, 1))!; // corrected to Dec 15: reversal at 0.8350, replacement at 0.8333
    saved(await w.service.correct({ documentId: zero.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { ...zv.header, documentDate: "2026-12-15" }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "300.00", taxCode: "ZERO" }] }));
    const cash = await doc(w, "invoice", "sales", "1000.00", "VATCASH", "2026-12-02");
    await payIn(w, "pay", cash.documentId, "2026-12-16", "1200.00");
    const fresh = await w.hmrc();
    const stored = age(w);
    // Each old row is worked out to exactly what it would have stored, so the return is the same to the penny.
    const s = await w.docs.setup();
    for (const e of ukEntries(w)) expect([e.id, await functionalBaseOf(w.docs, s, e)]).toEqual([e.id, stored.get(e.id)]);
    expect([(await w.hmrc()).figures, (await w.hmrc()).problems]).toEqual([fresh.figures, []]);
    // A rate that arrives later doesn't move an old row: it reads its own posting, not the rate table.
    expect((await w.cmd({ type: "rate.add", rate: { from: "EUR", to: "GBP", date: "2026-12-14", type: "daily", rate: "0.9", source: "late" } })).status).toBe("done");
    expect((await w.hmrc()).figures).toEqual(fresh.figures);
  });

  it("voids, unapproves, corrects and releases documents whose rows are from before 0024, and each comes off exactly", async () => {
    const w = await uk();
    await cashCode(w);
    const bill = await doc(w, "invoice", "purchase", "600.01");
    const bill2 = await doc(w, "invoice", "purchase", "333.33");
    const bill3 = await doc(w, "invoice", "purchase", "250.00");
    const credit = await doc(w, "credit_note", "sales", "100.01");
    const sale = await doc(w, "invoice", "sales", "333.33");
    const zero = await doc(w, "invoice", "sales", "300.00", "ZERO", "2026-12-02");
    const cash = await doc(w, "invoice", "sales", "1000.00", "VATCASH", "2026-12-02");
    const settlement = await payIn(w, "pay", cash.documentId, "2026-12-16", "1200.00");
    const stored = age(w);
    const before = ukEntries(w).length;
    saved(await w.service.void(bill.documentId, 1, MICHAEL));
    saved(await w.service.unapprove(bill2.documentId, 1, MICHAEL));
    const v3 = (await w.docs.loadVersion(bill3.documentId, 1))!;
    saved(await w.service.correct({ documentId: bill3.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL,
      header: { ...v3.header }, lines: [{ accountId: A.supplies, description: "Goods", quantity: "1", unitPrice: "200.00", taxCode: "VAT20" }] }));
    saved(await w.service.void(credit.documentId, 1, MICHAEL));
    saved(await w.service.void(sale.documentId, 1, MICHAEL));
    const zv = (await w.docs.loadVersion(zero.documentId, 1))!;
    saved(await w.service.correct({ documentId: zero.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { ...zv.header, documentDate: "2026-12-15" }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "300.00", taxCode: "ZERO" }] }));
    expect((await w.payments.release({ key: "release", principalId: MICHAEL, settlementId: settlement, date: "2026-12-16" })).status).toBe("posted");
    // What is left: bill3 at 200.00 (166.66) and the zero-rated sale at Dec 15's rate (249.99). Everything else is nil.
    expect(baseFigures(await w.hmrc())).toEqual({ "box.6": "16666", "purchases.base.taxable": "16666", "sales.base.taxable": "0", "sales.base.zero_rated": "24999" });
    // Every new row stored a base, and the old rows and their reversals cancel: old 0 + new = what is left.
    const added = ukEntries(w).slice(before);
    expect(added.every((e) => e.functionalBase !== undefined)).toBe(true);
    const net = (kind: string, direction: string) => ukEntries(w).filter((e) => e.kind === kind && e.direction === direction && !e.notYetDue)
      .reduce((t, e) => t + (e.functionalBase ?? stored.get(e.id)!), 0n);
    expect([net("taxable", "purchase"), net("taxable", "sales"), net("zero_rated", "sales")]).toEqual([16666n, 0n, -24999n]);
  });

  it("lets only a reversal take a base from elsewhere, and checks it against the stored entries it names", async () => {
    const w = await uk();
    const zero = await w.invoice("EUR", "1000.00", "ZERO"); // stored at -833.30
    const original = ukEntries(w)[0]!;
    const entry = (over: Partial<TaxEntry> & { reverses?: string[] }) => ({ id: "00000000-0000-8000-8000-0000000000ab", entityId: UK, documentId: zero.documentId, taxCode: "ZERO", direction: "sales" as const,
      kind: "zero_rated" as const, currency: "EUR", base: 100000n, tax: 0n, taxDate: "2026-12-15", ...over });
    let n = 0;
    const post = (e: ReturnType<typeof entry>) => w.engine.submit({ mode: "post", key: `raw-${n++}`, principalId: MICHAEL, source: { type: "manual_journal" }, journals: [], taxEntries: [e] });
    const codes = async (e: ReturnType<typeof entry>) => { const r = await post(e); return r.status === "refused" ? r.errors.map((x) => x.code) : [r.status]; };
    // A plain entry can't state its own functional base.
    expect(await codes(entry({ base: -100000n, functionalBase: 1n }))).toEqual(["TAX_ENTRY_MISMATCH"]);
    // A reversal must name stored entries of the same entity, code and currency whose bases it negates...
    expect(await codes(entry({ reverses: ["00000000-0000-8000-8000-0000000000ac"] }))).toEqual(["TAX_ENTRY_MISMATCH"]);
    expect(await codes(entry({ reverses: [original.id], base: 99999n }))).toEqual(["TAX_ENTRY_MISMATCH"]);
    expect(await codes(entry({ reverses: [original.id], currency: "GBP" }))).toEqual(["TAX_ENTRY_MISMATCH"]);
    // ...and can't state anything but the negation of what they stored.
    expect(await codes(entry({ reverses: [original.id], functionalBase: 1n }))).toEqual(["TAX_ENTRY_MISMATCH"]);
    expect(await codes(entry({ reverses: [original.id] }))).toEqual(["posted"]);
    expect(ukEntries(w).map((e) => e.functionalBase)).toEqual([-83330n, 83330n]);
    // An entry in another currency than its tax line is refused.
    const inv = await w.invoice("EUR", "1000.00");
    const taxed = ukEntries(w).find((e) => e.documentId === inv.documentId)!;
    const journal = w.store.journal(taxed.journalId!)!;
    const r = await w.engine.submit({ mode: "post", key: "wrong-currency", principalId: MICHAEL, source: journal.source, module: journal.module,
      journals: [reversalDraft(journal)], taxEntries: [{ ...taxed, id: "00000000-0000-8000-8000-0000000000ad", base: -taxed.base, tax: -taxed.tax, functionalBase: undefined, currency: "GBP", journal: 0, reverses: [taxed.id] }] });
    expect(r.status === "refused" && r.errors.map((x) => x.code)).toContain("TAX_ENTRY_MISMATCH");
  });

  it("releases a write-off whose share of tax not yet due was taken off before 0024, undoing exactly what it stood at (#72's release path)", async () => {
    const w = await uk();
    await cashCode(w);
    const cash = await doc(w, "invoice", "sales", "1000.00", "VATCASH", "2026-12-02"); // 1,200.00 with VAT not yet due
    const item = (await w.docs.openItemsFor(cash.documentId))[0]!.item.id;
    const beforeWriteOff = ukEntries(w).length;
    expect((await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: item, amount: "600.00", accountId: BADDEBT, type: "write_off", date: "2026-12-07", reason: "Gone away" })).status).toBe("posted");
    const cancelled = ukEntries(w).slice(beforeWriteOff); // the written-off share of VAT not yet due
    expect(cancelled.length).toBeGreaterThan(0);
    const writeOff = (await w.docs.settlementsFor(item)).find((x) => x.type === "write_off")!;
    const stored = age(w);
    const before = ukEntries(w).length;
    expect((await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: writeOff.id, date: "2026-12-09" })).status).toBe("posted");
    // The release puts that share back: each row it writes is the negation of what a cancelled row was worked out to stand at.
    expect(ukEntries(w).slice(before).map((e) => e.functionalBase)).toEqual(cancelled.map((e) => -stored.get(e.id)!));
  });

  // --- Round 2 of the review of #70: each guard on `reverses` and on the old-row figure, alone ---
  const rawCodes = (w: UkWorld) => {
    let n = 0;
    return async (e: TaxEntryDraft, journals: DraftJournal[] = [], source: PostingRequest["source"] = { type: "manual_journal" }, module?: string) => {
      const r = await w.engine.submit({ mode: "post", key: `guard-${n++}`, principalId: MICHAEL, source, module, journals, taxEntries: [e] });
      return r.status === "refused" ? r.errors.map((x) => x.code) : [r.status];
    };
  };

  it("undoes each named entry once, and only an entry of its own entity and tax code", async () => {
    const w = await uk();
    const zero = await w.invoice("EUR", "1000.00", "ZERO"); // stored at -833.30
    const original = ukEntries(w)[0]!;
    const codes = rawCodes(w);
    const undo: TaxEntryDraft = { id: "00000000-0000-8000-8000-0000000000b1", entityId: UK, documentId: zero.documentId, taxCode: "ZERO", direction: "sales",
      kind: "zero_rated", currency: "EUR", base: 100000n, tax: 0n, taxDate: "2026-12-15", reverses: [original.id] };
    // Named twice, with a base that negates both: it would be undone twice over.
    expect(await codes({ ...undo, base: 200000n, reverses: [original.id, original.id] })).toEqual(["TAX_ENTRY_MISMATCH"]);
    // Another entity's undo of it, in a currency foreign to both.
    expect(await codes({ ...undo, entityId: US })).toEqual(["TAX_ENTRY_MISMATCH"]);
    // Another tax code's.
    expect(await codes({ ...undo, taxCode: "DISTRICT" })).toEqual(["TAX_ENTRY_MISMATCH"]);
    expect(w.store.allTaxEntries().map((e) => e.functionalBase)).toEqual([-83330n]);
    expect(await codes(undo)).toEqual(["posted"]);
  });

  it("takes the caller's figure for an entry stored before 0024 only when it is stated, with the base's sign", async () => {
    const w = await uk();
    const zero = await w.invoice("EUR", "1000.00", "ZERO"); // -833.30
    const original = ukEntries(w)[0]!;
    age(w);
    const codes = rawCodes(w);
    const undo: TaxEntryDraft = { id: "00000000-0000-8000-8000-0000000000b2", entityId: UK, documentId: zero.documentId, taxCode: "ZERO", direction: "sales",
      kind: "zero_rated", currency: "EUR", base: 100000n, tax: 0n, taxDate: "2026-12-15", reverses: [original.id] };
    // Nothing stated: refused, not taken as nil.
    expect(await codes(undo)).toEqual(["TAX_ENTRY_MISMATCH"]);
    // The other sign from the base: refused. Past the cap on amounts (#73): refused.
    expect(await codes({ ...undo, functionalBase: -83330n })).toEqual(["TAX_ENTRY_MISMATCH"]);
    expect(await codes({ ...undo, functionalBase: 10n ** 16n })).toEqual(["AMOUNT_TOO_LARGE"]);
    expect(ukEntries(w).length).toBe(1);
    expect(await codes({ ...undo, functionalBase: 83330n })).toEqual(["posted"]);
    expect(ukEntries(w).map((e) => e.functionalBase)).toEqual([undefined, 83330n]);
  });

  it("refuses an entry in another currency than its tax line, and converts a new entry on a stated-amount line at the rate its amounts imply", async () => {
    const w = await uk();
    const inv = await w.invoice("EUR", "1000.00"); // 0.8333: VAT 200.00 is 166.66
    const taxed = ukEntries(w)[0]!;
    const journal = w.store.journal(taxed.journalId!)!;
    const codes = rawCodes(w);
    // A new entry (it names nothing it undoes) on the reversal's VAT line, whose amounts are stated and so has no rate.
    const fresh: TaxEntryDraft = { id: "00000000-0000-8000-8000-0000000000b3", entityId: UK, documentId: inv.documentId, taxCode: "VAT20", componentId: taxed.componentId,
      authority: "HMRC", direction: "sales", kind: "taxable", rate: taxed.rate, currency: "EUR", base: -taxed.base, tax: -taxed.tax, taxDate: "2026-12-15", journal: 0, lineNo: taxed.lineNo };
    expect(await codes({ ...fresh, currency: "GBP" }, [reversalDraft(journal)], journal.source, journal.module)).toEqual(["TAX_ENTRY_MISMATCH"]);
    expect(await codes(fresh, [reversalDraft(journal)], journal.source, journal.module)).toEqual(["posted"]);
    expect(ukEntries(w).map((e) => e.functionalBase)).toEqual([-83330n, 83330n]); // 1,000.00 x 166.66 / 200.00
  });

  it("works out a row from before base groups (0017) at its own journal's rate, a correction's reversal included", async () => {
    const w = await uk();
    const zero = await doc(w, "invoice", "sales", "300.00", "ZERO", "2026-12-02");
    const zv = (await w.docs.loadVersion(zero.documentId, 1))!; // corrected to Dec 15: reversal at 0.8350, replacement at 0.8333
    saved(await w.service.correct({ documentId: zero.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { ...zv.header, documentDate: "2026-12-15" }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "300.00", taxCode: "ZERO" }] }));
    const fresh = await w.hmrc();
    const stored = age(w);
    const list = (w.store as unknown as { taxEntryList: TaxEntry[] }).taxEntryList;
    list.forEach((e, i) => { const { baseGroup: _g, ...old } = e; list[i] = old; });
    const s = await w.docs.setup();
    expect(await Promise.all(ukEntries(w).map((e) => functionalBaseOf(w.docs, s, e)))).toEqual(ukEntries(w).map((e) => stored.get(e.id)));
    expect((await w.hmrc()).figures).toEqual(fresh.figures); // zero-rated 249.99, not 250.50
  });

  it("picks a correction's own journal for a row from before base groups when the document has a negative line (#102)", async () => {
    const w = await uk();
    // 500.00 less 100.00, zero-rated, on Dec 2 (0.8350), then moved to Dec 15 (0.8333). Each journal of the
    // correction has a line of each sign in the code; only the sum of its lines says whose journal it is.
    const lines = [
      { accountId: A.software, description: "Goods", quantity: "1", unitPrice: "500.00", taxCode: "ZERO" },
      { accountId: A.software, description: "Returned", quantity: "-1", unitPrice: "100.00", taxCode: "ZERO" },
    ];
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: "2026-12-02", currency: "EUR" }, lines }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const v = (await w.docs.loadVersion(d.documentId, 1))!;
    saved(await w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { ...v.header, documentDate: "2026-12-15" }, lines }));
    const fresh = await w.hmrc();
    expect(fresh.figures["sales.base.zero_rated"]).toBe("33332");
    const stored = age(w);
    const list = (w.store as unknown as { taxEntryList: TaxEntry[] }).taxEntryList;
    list.forEach((e, i) => { const { baseGroup: _g, ...old } = e; list[i] = old; });
    const s = await w.docs.setup();
    expect(await Promise.all(ukEntries(w).map((e) => functionalBaseOf(w.docs, s, e)))).toEqual([-33400n, 33400n, -33332n]);
    expect(ukEntries(w).map((e) => stored.get(e.id))).toEqual([-33400n, 33400n, -33332n]);
    expect((await w.hmrc()).figures).toEqual(fresh.figures); // 333.32, not 334.00
  });

  it("says a rate is missing, not that the tax account doesn't tie out, when an old entry's rate can't be found", async () => {
    const w = await uk();
    // An entry with no journal at all in its posting, converted at the day's rate when it was written.
    expect((await w.engine.submit({ mode: "post", key: "bare", principalId: MICHAEL, source: { type: "manual_journal" }, journals: [],
      taxEntries: [{ id: "00000000-0000-8000-8000-0000000000ae", entityId: UK, taxCode: "ZERO", direction: "sales", kind: "zero_rated", currency: "EUR", base: -100000n, tax: 0n, taxDate: "2026-12-15" }] })).status).toBe("posted");
    expect((await w.hmrc()).figures["sales.base.zero_rated"]).toBe("83330");
    age(w);
    const p = await w.hmrc();
    expect(p.problems).toEqual(["No rate: A ZERO entry dated 2026-12-15 is in EUR, and the rate it posted at can't be found to state its base in GBP"]);
    const r = await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2026-12-31" });
    expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["TAX_RATE_MISSING"]);
  });

  it("refuses an entry in the entity's own currency whose stated functional base isn't its base", async () => {
    const w = await uk();
    const r = await w.engine.submit({
      mode: "post", key: "odd-base", principalId: MICHAEL, source: { type: "manual_journal" }, journals: [],
      taxEntries: [{ id: "00000000-0000-8000-8000-0000000000aa", entityId: UK, taxCode: "ZERO", direction: "sales", kind: "zero_rated", currency: "GBP", base: -1000n, functionalBase: -900n, tax: 0n, taxDate: "2026-12-15" }],
    });
    expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["TAX_ENTRY_MISMATCH"]);
  });
});

describe("tax owed back: carried into the next return, or refunded (LED-16, #36 M3)", () => {
  const codesOf = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code) : [r.status]);
  const fileIt = async (w: W, p: PreparedReturn, filedOn = "2026-12-31") => {
    const r = await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn });
    if (r.status !== "filed") throw new Error(show(r));
    return r.taxReturn;
  };
  const linesOf = (w: W, journalId: string) => w.store.journal(journalId)!.lines.map((l) => [l.accountId, l.functionalAmount]);
  /** The design's example up to the return that is owed back: 412.50 remitted, then a late credit note files as -8.25. */
  async function owedBack() {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "3000.00");
    await sell(w, "invoice", "2026-12-04", "2000.00");
    const first = await prepared(w, "2026-12-01", "2026-12-10");
    await fileIt(w, first, "2026-12-12");
    expect((await w.returns.remit({ key: "remit-1", principalId: MICHAEL, returnId: first.id, date: "2026-12-12", viaAccountId: A.cash })).status).toBe("posted");
    await sell(w, "credit_note", "2026-12-08", "100.00");
    const credit = await prepared(w, "2026-12-11", "2026-12-20");
    expect([credit.amountDue, credit.carried]).toEqual([-825n, []]);
    await fileIt(w, credit, "2026-12-21");
    expect(taxBalance(w)).toBe(825n); // a receivable from the authority
    return { w, first, credit };
  }

  it("carries the credit into the next return for the same authorities, once, and remitting that return settles both", async () => {
    const { w, credit } = await owedBack();
    // Nothing to remit on a return that is owed back.
    expect(codesOf(await w.returns.remit({ key: "remit-2", principalId: MICHAEL, returnId: credit.id, date: "2026-12-21", viaAccountId: A.cash }))).toEqual(["TAX_RETURN_INVALID"]);

    await sell(w, "invoice", "2026-12-22", "1000.00");
    expect(taxBalance(w)).toBe(-7425n);
    const next = await prepared(w, "2026-12-21", "2026-12-31");
    expect([next.carried, next.amountDue, next.figures["credit.carried"], next.figures["sales.tax.State.state"], next.problems])
      .toEqual([[{ returnId: credit.id, credit: 825n }], 7425n, "825", "6250", []]);
    // A return for other authorities doesn't take State and City's credit.
    const stateOnly = await w.returns.prepare({ entityId: US, authorities: ["State"], from: "2026-12-21", to: "2026-12-31" });
    expect(stateOnly.status === "prepared" && [stateOnly.carried, stateOnly.amountDue]).toEqual([[], 6250n]);

    const filed = await fileIt(w, next);
    expect([filed.amountDue, filed.carriedReturnIds, filed.figures["credit.carried"]]).toEqual([7425n, [credit.id], "825"]);
    expect(w.store.taxReturn(credit.id)!.status).toBe("filed");
    // Carried once: no later return takes it again, and it can no longer be refunded.
    expect((await prepared(w, "2026-12-25", "2026-12-31")).carried).toEqual([]);
    expect(codesOf(await w.returns.refund({ key: "refund-late", principalId: MICHAEL, returnId: credit.id, date: "2026-12-31", viaAccountId: A.cash }))).toEqual(["TAX_RETURN_INVALID"]);

    // The remittance pays 74.25 and clears both returns' entries: Sales tax payable ends at nil.
    const remit = await w.returns.remit({ key: "remit-3", principalId: MICHAEL, returnId: next.id, date: "2026-12-31", viaAccountId: A.cash });
    if (remit.status !== "posted") throw new Error(show(remit));
    expect(linesOf(w, remit.journalIds[0]!)).toEqual([[TAX, 7425n], [A.cash, -7425n]]);
    expect(taxBalance(w)).toBe(0n);
    const [a, b] = [w.store.taxReturn(credit.id)!, w.store.taxReturn(next.id)!];
    expect([a.status, b.status, a.remittancePostingId === b.remittancePostingId]).toEqual(["paid", "paid", true]);
    expect((await prepared(w, "2026-12-25", "2026-12-31")).problems).toEqual([]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("records the authority's refund against a return that is owed back, once, and then carries nothing", async () => {
    const { w, first, credit } = await owedBack();
    // A return with tax to pay has no refund.
    expect(codesOf(await w.returns.refund({ key: "refund-0", principalId: MICHAEL, returnId: first.id, date: "2026-12-22", viaAccountId: A.cash }))).toEqual(["TAX_RETURN_INVALID"]);
    const req = { key: "refund-1", principalId: MICHAEL, returnId: credit.id, date: "2026-12-22", viaAccountId: A.cash };
    const refund = await w.returns.refund(req);
    if (refund.status !== "posted") throw new Error(show(refund));
    expect(linesOf(w, refund.journalIds[0]!)).toEqual([[TAX, -825n], [A.cash, 825n]]);
    expect([taxBalance(w), w.store.taxReturn(credit.id)!.status]).toEqual([0n, "paid"]);
    // A retry replays; another refund of the same return is refused.
    expect(await w.returns.refund(req)).toEqual(refund);
    expect(codesOf(await w.returns.refund({ ...req, key: "refund-2" }))).toEqual(["TAX_RETURN_INVALID"]);
    await sell(w, "invoice", "2026-12-22", "1000.00");
    const next = await prepared(w, "2026-12-21", "2026-12-31");
    expect([next.carried, next.amountDue, next.figures["credit.carried"], next.problems]).toEqual([[], 8250n, undefined, []]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("carries a credit through a return that is still owed back, and closes a return that comes to nil with nothing paid", async () => {
    const w = await setup();
    await sell(w, "credit_note", "2026-12-02", "1000.00");
    const x = await prepared(w, "2026-12-01", "2026-12-05");
    await fileIt(w, x);
    await sell(w, "invoice", "2026-12-07", "300.00");
    const y = await prepared(w, "2026-12-06", "2026-12-10");
    expect([y.carried, y.amountDue]).toEqual([[{ returnId: x.id, credit: 8250n }], -5775n]);
    await fileIt(w, y);
    await sell(w, "invoice", "2026-12-12", "700.00");
    const z = await prepared(w, "2026-12-11", "2026-12-15");
    expect([z.carried, z.amountDue]).toEqual([[{ returnId: y.id, credit: 5775n }], 0n]);
    await fileIt(w, z);
    expect(taxBalance(w)).toBe(0n);
    // Nil to pay and nothing left on the tax account: closing it posts no journal and settles all three.
    const close = await w.returns.remit({ key: "close", principalId: MICHAEL, returnId: z.id, date: "2026-12-16", viaAccountId: A.cash });
    expect(close).toEqual({ status: "posted", journalIds: [] });
    expect([x, y, z].map((r) => w.store.taxReturn(r.id)!.status)).toEqual(["paid", "paid", "paid"]);
    expect([(await prepared(w, "2026-12-16", "2026-12-31")).problems, checkInvariants(w.store)]).toEqual([[], []]);
  });

  it("refuses, in the engine, a filing that carries what isn't an open credit, and a settlement that names the wrong returns", async () => {
    const { w, first, credit } = await owedBack();
    const raw = (id: string, carriedReturnIds: string[], authorities = ["State", "City"]) => w.engine.submit({
      mode: "post", key: `raw-${id}`, principalId: MICHAEL, source: { type: "tax.return.file" }, journals: [],
      taxReturn: { action: "file", taxReturn: { id, entityId: US, authorities, from: "2027-01-01", to: "2027-01-31", status: "filed", entryIds: [], carriedReturnIds,
        amountDue: 0n, figures: {}, filedBy: MICHAEL, filedOn: "2027-01-31" } },
    });
    const id = (n: number) => `00000000-0000-8000-8000-00000000010${n}`;
    expect(codesOf(await raw(id(1), [first.id]))).toEqual(["TAX_RETURN_INVALID"]); // paid, and never owed back
    expect(codesOf(await raw(id(2), [credit.id], ["State"]))).toEqual(["TAX_RETURN_INVALID"]); // other authorities
    expect(codesOf(await raw(id(3), [credit.id, credit.id]))).toEqual(["TAX_RETURN_INVALID"]); // named twice
    expect(codesOf(await raw(id(4), [credit.id]))).toEqual(["posted"]);
    expect(codesOf(await raw(id(5), [credit.id]))).toEqual(["TAX_RETURN_INVALID"]); // carried already
    // Settling the carrying return must name exactly the returns it carried.
    const settle = (key: string, carriedReturnIds?: string[]) => w.engine.submit({
      mode: "post", key, principalId: MICHAEL, source: { type: "tax.return.remit" }, journals: [], taxReturn: { action: "remit", returnId: id(4), entityId: US, carriedReturnIds },
    });
    expect(codesOf(await settle("s1"))).toEqual(["TAX_RETURN_INVALID"]);
    expect(codesOf(await settle("s2", [credit.id, first.id]))).toEqual(["TAX_RETURN_INVALID"]);
    // The carried return can't be settled on its own.
    expect(codesOf(await w.engine.submit({ mode: "post", key: "s3", principalId: MICHAEL, source: { type: "tax.return.remit" }, journals: [], taxReturn: { action: "remit", returnId: credit.id } }))).toEqual(["TAX_RETURN_INVALID"]);
  });

  it("refuses, in the engine, a filing that carries a credit refunded since it was prepared", async () => {
    const { w, credit } = await owedBack();
    await sell(w, "invoice", "2026-12-22", "1000.00");
    const next = await prepared(w, "2026-12-21", "2026-12-31"); // carries the 8.25
    expect((await w.returns.refund({ key: "refund", principalId: MICHAEL, returnId: credit.id, date: "2026-12-22", viaAccountId: A.cash })).status).toBe("posted");
    // The person's copy is stale...
    expect(codesOf(await w.returns.file({ prepared: next, principalId: MICHAEL, filedOn: "2026-12-31" }))).toEqual(["TAX_RETURN_STALE"]);
    // ...and the engine refuses the same filing itself, which is how an AI agent's waiting proposal reaches it.
    const r = await w.engine.submit({
      mode: "post", key: "old-filing", principalId: MICHAEL, source: { type: "tax.return.file" }, journals: [],
      taxReturn: { action: "file", taxReturn: { id: next.id, entityId: US, authorities: ["State", "City"], from: "2026-12-21", to: "2026-12-31", status: "filed",
        entryIds: next.lines.map((l) => l.entry.id), carriedReturnIds: [credit.id], amountDue: next.amountDue, figures: next.figures, filedBy: MICHAEL, filedOn: "2026-12-31" } },
    });
    expect(codesOf(r)).toEqual(["TAX_RETURN_INVALID"]);
    expect(taxBalance(w)).toBe(-8250n); // the sale's tax; the credit is gone once, not twice
  });
});

describe("review follow-ups for returns (#63, #61)", () => {
  const codesOf = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code) : [r.status]);
  const prep = async (w: W, authorities: string[], from: string, to: string, returns = w.returns) => {
    const p = await returns.prepare({ entityId: US, authorities, from, to });
    if (p.status !== "prepared") throw new Error(show(p));
    return p;
  };
  const file = async (w: W, p: PreparedReturn) => {
    const r = await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2026-12-31" });
    if (r.status !== "filed") throw new Error(show(r));
    return r.taxReturn;
  };
  const pay = async (w: W, key: string, documentId: string, date: string, amount: string) => {
    const item = (await w.docs.openItemsFor(documentId))[0]!.item.id;
    expect((await w.payments.record({
      key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date, currency: "USD", amount,
      via: { accountId: A.cash }, applications: [{ itemId: item, amount }],
    })).status).toBe("posted");
  };
  const controller = (w: W) => w.store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["approve_journals"] });

  it("approves an AI agent's filing only while it is what the ledger gives now: a sale since returns it to the agent (AI-4)", async () => {
    const w = await setup();
    controller(w);
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const p = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    const proposal = await w.returns.file({ prepared: p, principalId: BOT, filedOn: "2026-12-11" });
    if (proposal.status !== "proposed") throw new Error(show(proposal));
    // A sale in the period after the agent prepared it.
    await sell(w, "invoice", "2026-12-04", "200.00");
    expect(codesOf(await w.engine.approve(proposal.proposalId, CONTROLLER))).toEqual(["TAX_RETURN_STALE"]);
    expect([w.store.taxReturn(p.id), w.store.proposal(proposal.proposalId)!.status]).toEqual([undefined, "returned"]);
    expect(codesOf(await w.engine.approve(proposal.proposalId, CONTROLLER))).toEqual(["PROPOSAL_NOT_WAITING"]);
    // The key is free: the agent proposes the return as it stands now, and that one is approved and filed.
    const fresh = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    const again = await w.returns.file({ prepared: fresh, principalId: BOT, filedOn: "2026-12-11" });
    if (again.status !== "proposed") throw new Error(show(again));
    expect(again.proposalId).not.toBe(proposal.proposalId);
    expect(codesOf(await w.engine.approve(again.proposalId, CONTROLLER))).toEqual(["posted"]);
    expect([w.store.taxReturn(p.id)!.amountDue, w.store.taxReturn(p.id)!.entryIds.length]).toEqual([9900n, 4]);
  });

  it("reports a zero-rated sale on a combined return only to the authority that hasn't had it: [State, City] after a State-only filing", async () => {
    const w = await setup();
    controller(w);
    await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    // An agent's [State, City] filing, which reports the sale to both, waits while a person files State alone.
    const both = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    expect([both.figures["sales.base.zero_rated"], both.figures["sales.base.zero_rated.State"], both.figures["sales.base.zero_rated.City"]]).toEqual(["40000", "40000", "40000"]);
    const proposal = await w.returns.file({ prepared: both, principalId: BOT, filedOn: "2026-12-11" });
    if (proposal.status !== "proposed") throw new Error(show(proposal));
    const state = await prep(w, ["State"], "2026-12-01", "2026-12-10");
    expect(state.figures["sales.base.zero_rated"]).toBe("40000");
    await file(w, state);
    // Approving the agent's copy would report to State twice: refused, and it returns to the agent.
    expect(codesOf(await w.engine.approve(proposal.proposalId, CONTROLLER))).toEqual(["TAX_ENTRY_REPORTED"]);
    // Prepared now, the combined return reports the sale to City only, and files.
    const combined = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    expect(combined.reported.map((l) => l.authorities)).toEqual([["City"]]);
    expect([combined.figures["sales.base.zero_rated"], combined.figures["sales.base.zero_rated.State"], combined.figures["sales.base.zero_rated.City"], combined.problems])
      .toEqual(["40000", undefined, "40000", []]);
    const filed = await file(w, combined);
    const entry = combined.reported[0]!.entry.id;
    expect([filed.reportedEntryIds, filed.reportedAuthorities]).toEqual([[entry], { [entry]: ["City"] }]);
    expect([...w.store.reportedTo(entry)].sort()).toEqual(["City", "State"]);
    // Each authority has had it once: no later return reports it again.
    for (const authorities of [["State", "City"], ["State"], ["City"]]) expect((await prep(w, authorities, "2026-12-01", "2026-12-31")).reported).toEqual([]);
  });

  it("reports to County only on [City, County] after [State, City], and to all three on a return none has had", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    await file(w, await prep(w, ["State", "City"], "2026-12-01", "2026-12-10"));
    await sell(w, "invoice", "2026-12-05", "100.00", "ZERO"); // late: nobody has had it
    const next = await prep(w, ["City", "County"], "2026-12-01", "2026-12-10");
    expect(next.reported.map((l) => [l.entry.base, l.authorities])).toEqual([[-40000n, ["County"]], [-10000n, ["City", "County"]]]);
    expect([next.figures["sales.base.zero_rated"], next.figures["sales.base.zero_rated.City"], next.figures["sales.base.zero_rated.County"], next.problems])
      .toEqual(["50000", "10000", "50000", []]);
    await file(w, next);
    // State still lacks the late sale; City and County have had everything.
    const rest = await prep(w, ["State", "City", "County"], "2026-12-01", "2026-12-10");
    expect([rest.reported.map((l) => [l.entry.base, l.authorities]), rest.figures["sales.base.zero_rated.State"]]).toEqual([[[-10000n, ["State"]]], "10000"]);
    // The engine refuses a return that would report to an authority that already has the entry, and nothing else.
    const [first, late] = next.reported.map((l) => l.entry.id) as [string, string];
    let n = 0;
    const raw = (authorities: string[], reportedEntryIds: string[], reportedAuthorities?: Record<string, string[]>) => w.engine.submit({
      mode: "post", key: `raw-${n}`, principalId: MICHAEL, source: { type: "tax.return.file" }, journals: [],
      taxReturn: { action: "file", taxReturn: { id: `00000000-0000-8000-8000-00000000020${n++}`, entityId: US, authorities, from: "2026-12-01", to: "2026-12-10",
        status: "filed", entryIds: [], reportedEntryIds, reportedAuthorities, amountDue: 0n, figures: {}, filedBy: MICHAEL, filedOn: "2026-12-31" } },
    });
    expect(codesOf(await raw(["State", "Parish"], [late]))).toEqual(["posted"]); // neither has had it
    expect(codesOf(await raw(["State", "Borough"], [late]))).toEqual(["TAX_ENTRY_REPORTED"]); // State has it now
    expect(codesOf(await raw(["State", "Borough"], [late], { [late]: ["Borough"] }))).toEqual(["posted"]);
    expect(codesOf(await raw(["State", "Town"], [first], { [first]: ["Village"] }))).toEqual(["TAX_RETURN_INVALID"]); // not one of its authorities
    expect(codesOf(await raw(["State", "Town"], [first], { [first]: [] }))).toEqual(["TAX_RETURN_INVALID"]);
  });

  it("gives City's tax its base on a combined return when State's entry was filed in a State-only return", async () => {
    const w = await setup();
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "MIXED");
    const state = await prep(w, ["State"], "2026-12-01", "2026-12-10");
    expect(state.figures["sales.base.taxable"]).toBe("100000");
    await file(w, state);
    await pay(w, "p1", inv.documentId, "2026-12-12", "1200.00");
    // City never saw the base on State's own return, so the payment period's combined return shows it.
    const combined = await prep(w, ["State", "City"], "2026-12-11", "2026-12-20");
    expect([combined.figures["sales.tax.City.city"], combined.figures["sales.base.taxable"]]).toEqual(["10000", "100000"]);
  });

  it("leaves zero-rated sales from before an authority's first return out of its adjustments", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    await sell(w, "invoice", "2026-12-12", "100.00", "ZERO");
    // State's first return starts Dec 11: the Dec 3 sale predates it.
    const first = await prep(w, ["State"], "2026-12-11", "2026-12-20");
    expect([first.figures["sales.base.zero_rated"], first.reported.map((l) => l.entry.taxDate)]).toEqual(["10000", ["2026-12-12"]]);
    await file(w, first);
    // A late sale dated inside a filed period still joins the next return as an adjustment; the Dec 3 one never does.
    await sell(w, "invoice", "2026-12-15", "50.00", "ZERO");
    const next = await prep(w, ["State"], "2026-12-21", "2026-12-31");
    expect([next.figures["sales.base.zero_rated"], next.reported.map((l) => l.adjustmentFor)]).toEqual(["5000", ["2026-12-15"]]);
    // A return that starts earlier is itself the first one, and reports it.
    expect((await prep(w, ["State"], "2026-12-01", "2026-12-10")).figures["sales.base.zero_rated"]).toBe("40000");
  });

  it("counts a base once for entries written before base groups were stored", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    await sell(w, "invoice", "2026-12-02", "1000.00", "DISTRICT");
    await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    const mixed = await sell(w, "invoice", "2026-12-04", "1000.00", "MIXED");
    await pay(w, "p1", mixed.documentId, "2026-12-05", "1200.00");
    const due = await sell(w, "invoice", "2026-12-06", "1000.00", "DUE2");
    await pay(w, "p2", due.documentId, "2026-12-07", "1200.00");
    // Rows from before migration 0017: the same entries with no base group.
    const legacy: typeof w.docs = Object.assign(Object.create(w.docs) as typeof w.docs, {
      taxEntriesForEntity: async (id: string) => (await w.docs.taxEntriesForEntity(id)).map(({ baseGroup: _g, ...e }) => e),
    });
    const old = new TaxReturnService(legacy, w.engine);
    for (const authorities of [["State", "City", "District"], ["City"], ["State"]]) {
      const [now, then] = [await prep(w, authorities, "2026-12-01", "2026-12-10"), await prep(w, authorities, "2026-12-01", "2026-12-10", old)];
      expect(then.figures).toEqual(now.figures);
    }
    expect((await prep(w, ["State", "City", "District"], "2026-12-01", "2026-12-10", old)).figures["sales.base.taxable"]).toBe("400000");
  });

  it("replays a filing retried with a freshly built copy of the same figures (LED-12, #61)", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const p = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    const req = { prepared: p, principalId: MICHAEL, filedOn: "2026-12-11", reference: "ST-1" };
    const first = await w.returns.file(req);
    expect(first.status).toBe("filed");
    // The retry carries the same return and figures, but not the same lines or problems.
    const copy: PreparedReturn = { ...p, figures: { ...p.figures }, lines: [], reported: [], problems: ["Checked again later"] };
    expect(await w.returns.file({ ...req, prepared: copy })).toEqual(first);
    // Other figures, another day, another reference or another person is not a retry.
    expect(codesOf(await w.returns.file({ ...req, prepared: { ...copy, figures: { ...p.figures, "box.1": "1" } } }))).toEqual(["TAX_RETURN_FILED"]);
    expect(codesOf(await w.returns.file({ ...req, reference: "ST-2" }))).toEqual(["TAX_RETURN_FILED"]);
    expect(codesOf(await w.returns.file({ ...req, principalId: CONTROLLER }))).toEqual(["TAX_RETURN_FILED"]);
    // While an agent's proposal waits, its own retry with a fresh copy gets the same proposal back.
    await sell(w, "invoice", "2026-12-12", "1000.00");
    const q = await prep(w, ["State", "City"], "2026-12-11", "2026-12-20");
    const proposal = await w.returns.file({ prepared: q, principalId: BOT, filedOn: "2026-12-21" });
    const retry = await w.returns.file({ prepared: { ...q, lines: [], problems: ["x"] }, principalId: BOT, filedOn: "2026-12-21" });
    expect([proposal.status, retry]).toEqual(["proposed", { ...proposal, proposalId: (proposal as { proposalId: string }).proposalId }]);
  });

  // --- Round 2 of the review of #80 ---
  it("returns an agent's filing whose carried credit was refunded since, so that return can still be filed (B1)", async () => {
    const w = await setup();
    controller(w);
    await sell(w, "invoice", "2026-12-02", "3000.00");
    const first = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    await file(w, first);
    expect((await w.returns.remit({ key: "remit-1", principalId: MICHAEL, returnId: first.id, date: "2026-12-12", viaAccountId: A.cash })).status).toBe("posted");
    await sell(w, "credit_note", "2026-12-08", "100.00");
    const credit = await prep(w, ["State", "City"], "2026-12-11", "2026-12-20"); // -8.25
    await file(w, credit);
    await sell(w, "invoice", "2026-12-22", "1000.00");
    const next = await prep(w, ["State", "City"], "2026-12-21", "2026-12-31"); // carries the 8.25
    const proposal = await w.returns.file({ prepared: next, principalId: BOT, filedOn: "2026-12-31" });
    if (proposal.status !== "proposed") throw new Error(show(proposal));
    expect((await w.returns.refund({ key: "refund", principalId: MICHAEL, returnId: credit.id, date: "2026-12-30", viaAccountId: A.cash })).status).toBe("posted");
    expect(codesOf(await w.engine.approve(proposal.proposalId, CONTROLLER))).toEqual(["TAX_RETURN_INVALID"]);
    expect(w.store.proposal(proposal.proposalId)!.status).toBe("returned");
    const fresh = await prep(w, ["State", "City"], "2026-12-21", "2026-12-31");
    expect([fresh.carried, fresh.amountDue]).toEqual([[], 8250n]);
    expect((await w.returns.file({ prepared: fresh, principalId: MICHAEL, filedOn: "2026-12-31" })).status).toBe("filed");
  });

  it("approves an agent's filing after entries that can't join it: a sale after its period, or for an authority it doesn't cover (S2)", async () => {
    const w = await setup();
    controller(w);
    expect((await w.cmd({ type: "taxCode.create", code: "COUNTY", name: "County", kind: "taxable", components: [
      { id: "county", name: "County", authority: "County", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.01" }] }] })).status).toBe("done");
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const p = await prep(w, ["State", "City"], "2026-12-01", "2026-12-15");
    const proposal = await w.returns.file({ prepared: p, principalId: BOT, filedOn: "2026-12-16" });
    if (proposal.status !== "proposed") throw new Error(show(proposal));
    await sell(w, "invoice", "2026-12-20", "50.00"); // after the period
    await sell(w, "invoice", "2026-12-05", "70.00", "COUNTY"); // County's
    await sell(w, "invoice", "2026-12-06", "80.00", "DUE2"); // tax not due until it is paid
    expect((await prep(w, ["State", "City"], "2026-12-01", "2026-12-15")).figures).toEqual(p.figures);
    expect(codesOf(await w.engine.approve(proposal.proposalId, CONTROLLER))).toEqual(["posted"]);
  });

  it("returns an agent's filing when a late entry would join it as an adjustment (S2)", async () => {
    const w = await setup();
    controller(w);
    await sell(w, "invoice", "2026-12-02", "1000.00");
    await file(w, await prep(w, ["State", "City"], "2026-12-01", "2026-12-10"));
    await sell(w, "invoice", "2026-12-12", "500.00");
    const proposal = await w.returns.file({ prepared: await prep(w, ["State", "City"], "2026-12-11", "2026-12-20"), principalId: BOT, filedOn: "2026-12-21" });
    if (proposal.status !== "proposed") throw new Error(show(proposal));
    await sell(w, "credit_note", "2026-12-08", "100.00"); // dated in the filed period: it joins this return
    expect(codesOf(await w.engine.approve(proposal.proposalId, CONTROLLER))).toEqual(["TAX_RETURN_STALE"]);
    expect(w.store.proposal(proposal.proposalId)!.status).toBe("returned");
  });

  it("treats a zero-rated sale like a taxed sale of the same day before an authority's first return (S3)", async () => {
    const w = await setup();
    await sell(w, "invoice", "2026-12-03", "1000.00");
    await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    await sell(w, "invoice", "2026-12-01", "300.00", "ZERO"); // before State's first taxed sale and its first return
    const first = await prep(w, ["State"], "2026-12-11", "2026-12-20");
    expect([first.figures["sales.base.taxable"], first.figures["sales.base.zero_rated"]]).toEqual(["100000", "40000"]);
    expect(first.reported.map((l) => l.adjustmentFor)).toEqual(["2026-12-03"]);
  });

  it("returns an agent's filing whose entry another return filed since (R4)", async () => {
    const w = await setup();
    controller(w);
    await sell(w, "invoice", "2026-12-02", "1000.00");
    const proposal = await w.returns.file({ prepared: await prep(w, ["State"], "2026-12-01", "2026-12-10"), principalId: BOT, filedOn: "2026-12-11" });
    if (proposal.status !== "proposed") throw new Error(show(proposal));
    await file(w, await prep(w, ["State"], "2026-12-01", "2026-12-15"));
    expect(codesOf(await w.engine.approve(proposal.proposalId, CONTROLLER))).toEqual(["TAX_ENTRY_FILED"]);
    expect(w.store.proposal(proposal.proposalId)!.status).toBe("returned");
  });

  it("shows each authority on a combined return the base its own tax is charged on, once: City's comes with its payment (S1)", async () => {
    const w = await setup();
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "MIXED"); // State on the invoice, City on payment
    const first = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    // State's tax and base are on it. City's tax isn't due yet, and so neither is its base.
    expect([first.figures["sales.base.taxable"], first.figures["sales.base.taxable.State"], first.figures["sales.base.taxable.City"], first.figures["sales.tax.City.city"]])
      .toEqual(["100000", "100000", undefined, undefined]);
    await file(w, first);
    await pay(w, "p1", inv.documentId, "2026-12-12", "1200.00");
    // In the payment's period City is shown the base with its tax, once, on any return that covers it.
    const city = await prep(w, ["City"], "2026-12-11", "2026-12-20");
    expect([city.figures["sales.base.taxable"], city.figures["sales.tax.City.city"]]).toEqual(["100000", "10000"]);
    const cityCounty = await prep(w, ["City", "County"], "2026-12-11", "2026-12-20");
    expect([cityCounty.figures["sales.base.taxable.City"], cityCounty.figures["sales.base.taxable.County"]]).toEqual(["100000", undefined]);
    const both = await prep(w, ["State", "City"], "2026-12-11", "2026-12-20");
    expect([both.figures["sales.base.taxable.State"], both.figures["sales.base.taxable.City"], both.figures["sales.tax.City.city"]]).toEqual([undefined, "100000", "10000"]);
  });

  it("still shows City its base when the invoice is corrected after State's own return (S1)", async () => {
    const w = await setup();
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "MIXED");
    await file(w, await prep(w, ["State"], "2026-12-01", "2026-12-10"));
    await pay(w, "p1", inv.documentId, "2026-12-12", "1200.00");
    const v = (await w.docs.loadVersion(inv.documentId, 1))!;
    saved(await w.service.correct({ documentId: inv.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { ...v.header }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "1100.00", taxCode: "MIXED" }] }));
    const both = await prep(w, ["State", "City"], "2026-12-11", "2026-12-20");
    // State: the extra 100.00, as an adjustment. City: the 1,000.00 its tax on the payment was charged on.
    expect([both.figures["sales.base.taxable.State"], both.figures["sales.base.taxable.City"], both.figures["sales.tax.City.city"], both.problems])
      .toEqual(["10000", "100000", "10000", []]);
  });

  it("shows an authority that taxes a code both on the invoice and on payment its base once (S1)", async () => {
    const w = await setup();
    expect((await w.cmd({ type: "taxCode.create", code: "SPLIT", name: "State in two parts, one due on payment", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.05" }] },
      { id: "state2", name: "State, on payment", authority: "State", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.05" }] },
      { id: "city", name: "City", authority: "City", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.1" }] },
    ] })).status).toBe("done");
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "SPLIT");
    await pay(w, "p1", inv.documentId, "2026-12-05", "1200.00");
    const both = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    expect([both.figures["sales.base.taxable"], both.figures["sales.base.taxable.State"], both.figures["sales.base.taxable.City"]]).toEqual(["100000", "100000", "100000"]);
  });

  it("refuses an entry reported twice to one authority, and authorities named for an entry the return doesn't report (S4)", async () => {
    const w = await setup();
    const zero = await sell(w, "invoice", "2026-12-03", "400.00", "ZERO");
    const entry = w.store.allTaxEntries().find((e) => e.documentId === zero.documentId)!.id;
    let n = 0;
    const raw = (reportedEntryIds: string[], reportedAuthorities: Record<string, string[]>) => w.engine.submit({
      mode: "post", key: `named-${n}`, principalId: MICHAEL, source: { type: "tax.return.file" }, journals: [],
      taxReturn: { action: "file", taxReturn: { id: `00000000-0000-8000-8000-00000000030${n++}`, entityId: US, authorities: ["State", "City"], from: "2026-12-01", to: "2026-12-10",
        status: "filed", entryIds: [], reportedEntryIds, reportedAuthorities, amountDue: 0n, figures: {}, filedBy: MICHAEL, filedOn: "2026-12-31" } },
    });
    expect(codesOf(await raw([entry], { [entry]: ["City", "City"] }))).toEqual(["TAX_RETURN_INVALID"]);
    expect(codesOf(await raw([], { [entry]: ["City"] }))).toEqual(["TAX_RETURN_INVALID"]);
    expect([...w.store.reportedTo(entry)]).toEqual([]);
    expect(codesOf(await raw([entry], { [entry]: ["City"] }))).toEqual(["posted"]);
  });

  it("takes the chain lock of each entity a posting writes tax entries for, even with no journal of its own there (S4)", async () => {
    const w = await setup();
    const commit = vi.spyOn(w.store, "commit");
    const r = await w.engine.submit({ mode: "post", key: "bare", principalId: MICHAEL, source: { type: "manual_journal" }, journals: [],
      taxEntries: [{ id: "00000000-0000-8000-8000-0000000000c1", entityId: US, taxCode: "ZERO", direction: "sales", kind: "zero_rated", currency: "USD", base: -100000n, tax: 0n, taxDate: "2026-12-15" }] });
    expect(r.status).toBe("posted");
    expect(commit.mock.calls.at(-1)![0].entityIds).toEqual([US]);
  });
});

describe("review follow-ups for returns (#102)", () => {
  const codesOf = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code) : [r.status]);
  const prep = async (w: W, authorities: string[], from: string, to: string) => {
    const p = await w.returns.prepare({ entityId: US, authorities, from, to });
    if (p.status !== "prepared") throw new Error(show(p));
    return p;
  };
  const pay = async (w: W, key: string, documentId: string, date: string, amount: string) => {
    const item = (await w.docs.openItemsFor(documentId))[0]!.item.id;
    expect((await w.payments.record({
      key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date, currency: "USD", amount,
      via: { accountId: A.cash }, applications: [{ itemId: item, amount }],
    })).status).toBe("posted");
  };
  const code = async (w: W, command: SetupCommand) => expect((await w.cmd(command)).status).toBe("done");

  it("counts a base once in a box that a component on the invoice and one due on payment both fill", async () => {
    const w = await setup();
    // State in two parts, the second due on payment, both reporting the base to box 1; City on payment, to box 2.
    await code(w, { type: "taxCode.create", code: "SPLITBOX", name: "State in two parts, City on payment", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.05" }], boxes: { base: "1" } },
      { id: "state2", name: "State, on payment", authority: "State", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.05" }], boxes: { base: "1" } },
      { id: "city", name: "City", authority: "City", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "2" } },
    ] });
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "SPLITBOX"); // 1,200.00 with tax
    await pay(w, "p1", inv.documentId, "2026-12-05", "600.00");
    await pay(w, "p2", inv.documentId, "2026-12-08", "600.00");
    const state = await prep(w, ["State"], "2026-12-01", "2026-12-10");
    expect([state.figures["sales.base.taxable"], state.figures["box.1"], state.figures["box.2"]]).toEqual(["100000", "100000", undefined]);
    // Nothing on the invoice fills box 2, so City's base reaches it with each payment.
    const both = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    expect([both.figures["sales.base.taxable"], both.figures["box.1"], both.figures["box.2"]]).toEqual(["100000", "100000", "100000"]);
  });

  it("counts a base once in a box two authorities share on a combined return, and shows it on City's own return with its payment", async () => {
    const w = await setup();
    await code(w, { type: "taxCode.create", code: "SHAREDBOX", name: "State on invoice, City on payment, one base box", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "3" } },
      { id: "city", name: "City", authority: "City", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "3" } },
    ] });
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "SHAREDBOX");
    await pay(w, "p1", inv.documentId, "2026-12-05", "1200.00");
    const both = await prep(w, ["State", "City"], "2026-12-01", "2026-12-10");
    expect([both.figures["sales.base.taxable"], both.figures["box.3"]]).toEqual(["100000", "100000"]);
    const city = await prep(w, ["City"], "2026-12-01", "2026-12-10");
    expect([city.figures["sales.base.taxable"], city.figures["box.3"]]).toEqual(["100000", "100000"]);
  });

  // ---- Review of #111: the box rule across returns already filed ----
  const splitBox = (w: W) => code(w, { type: "taxCode.create", code: "SPLITBOX", name: "State in two parts, City on payment", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.05" }], boxes: { base: "1" } },
    { id: "state2", name: "State, on payment", authority: "State", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.05" }], boxes: { base: "1" } },
    { id: "city", name: "City", authority: "City", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "2" } },
  ] });
  const sharedBox = (w: W) => code(w, { type: "taxCode.create", code: "SHAREDBOX", name: "State on invoice, City on payment, one base box", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "3" } },
    { id: "city", name: "City", authority: "City", accountId: TAX, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.1" }], boxes: { base: "3" } },
  ] });
  const file = async (w: W, p: PreparedReturn) => {
    const r = await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2026-12-31" });
    if (r.status !== "filed") throw new Error(show(r));
    return r.taxReturn;
  };

  it("doesn't give State the base in its own box again when its invoice was filed on its own return and the payment lands on a combined one", async () => {
    const w = await setup();
    await splitBox(w);
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "SPLITBOX");
    const state = await file(w, await prep(w, ["State"], "2026-12-01", "2026-12-10"));
    expect(state.figures["box.1"]).toBe("100000");
    await pay(w, "p1", inv.documentId, "2026-12-15", "1200.00");
    const both = await prep(w, ["State", "City"], "2026-12-11", "2026-12-20");
    // State has had the base in box 1; City's base comes with its payment, in its own box.
    expect([both.figures["box.1"], both.figures["box.2"], both.figures["sales.base.taxable.State"], both.figures["sales.base.taxable.City"]])
      .toEqual([undefined, "100000", undefined, "100000"]);
    expect(w.store.taxReturn(state.id)!.figures).toEqual(state.figures);
  });

  it("keeps a payment's base out of a box that a combined return filed with the invoice, and leaves that return's figures as filed", async () => {
    const w = await setup();
    await splitBox(w);
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "SPLITBOX");
    const first = await file(w, await prep(w, ["State", "City"], "2026-12-01", "2026-12-10"));
    expect([first.figures["box.1"], first.figures["box.2"]]).toEqual(["100000", undefined]);
    await pay(w, "p1", inv.documentId, "2026-12-15", "1200.00");
    const next = await prep(w, ["State", "City"], "2026-12-11", "2026-12-20");
    expect([next.figures["box.1"], next.figures["box.2"]]).toEqual([undefined, "100000"]);
    expect(w.store.taxReturn(first.id)!.figures).toEqual(first.figures);
  });

  it("puts City's payment base in a box it shares with State when State's invoice was filed on State's own return", async () => {
    const w = await setup();
    await sharedBox(w);
    const inv = await sell(w, "invoice", "2026-12-02", "1000.00", "SHAREDBOX");
    const state = await file(w, await prep(w, ["State"], "2026-12-01", "2026-12-10"));
    expect(state.figures["box.3"]).toBe("100000");
    await pay(w, "p1", inv.documentId, "2026-12-15", "1200.00");
    // City never saw that base, so the combined return in the payment's period gives it, once.
    const both = await prep(w, ["State", "City"], "2026-12-11", "2026-12-20");
    expect([both.figures["box.3"], both.figures["sales.base.taxable.City"]]).toEqual(["100000", "100000"]);
    expect(w.store.taxReturn(state.id)!.figures).toEqual(state.figures);
  });

  it("returns an agent's filing that reports an entry that doesn't exist (AI-4)", async () => {
    const w = await setup();
    w.store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["approve_journals"] });
    const r = await w.engine.submit({
      mode: "post", key: "unknown-entry", principalId: BOT, source: { type: "tax.return.file" }, journals: [],
      taxReturn: { action: "file", taxReturn: { id: "00000000-0000-8000-8000-000000000401", entityId: US, authorities: ["State"], from: "2026-12-01", to: "2026-12-31",
        status: "filed", entryIds: [], reportedEntryIds: ["00000000-0000-8000-8000-000000000402"], amountDue: 0n, figures: {}, filedBy: BOT, filedOn: "2026-12-31" } },
    });
    if (r.status !== "proposed") throw new Error(show(r));
    expect(codesOf(await w.engine.approve(r.proposalId, CONTROLLER))).toEqual(["TAX_ENTRY_UNKNOWN"]);
    expect(w.store.proposal(r.proposalId)!.status).toBe("returned");
    expect(codesOf(await w.engine.approve(r.proposalId, CONTROLLER))).toEqual(["PROPOSAL_NOT_WAITING"]);
  });
});
