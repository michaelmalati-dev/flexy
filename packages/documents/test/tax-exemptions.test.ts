// Tax exemptions on documents (DOC-22, LED-16; documents design, "Tax codes"
// and "Tax on documents"). On a sale to a party exempt from an authority, on
// a day its certificate is in force, that authority's components charge
// nothing and the base is reported to it as exempt; outside the certificate's
// dates the party is taxed like anyone else; and a posted document keeps the
// treatment it used. A certificate covers its authority and those under it
// that file on the same registration. A credit note that names the sale it
// credits takes that sale's treatment. Each line's tax code defaults from the
// item, then the party, then the account; the party's certificates then take
// their authorities' tax off whatever code the line has.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand, type TaxExemption } from "@flexy/ledger";
import { TaxReturnService, type DocumentResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, AP, BOTH, PAPERCO, WIDGET, dueOnPayment, world } from "./world";

const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
const TAX = "acct-2200", PENDING = "acct-2201", RESELLER = "party-reseller", TAXED = "item-taxed";

/** State and City sales tax, a code for resale, and Acme exempt from State's tax for December. */
async function exemptWorld() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  await run({ type: "account.create", account: { id: TAX, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await run({ type: "taxCode.create", code: "SALES", name: "State and city sales tax", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }], boxes: { base: "1", tax: "2", exempt: "4" } },
    { id: "city", name: "City", authority: "City", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.02" }], boxes: { tax: "3" } },
  ] });
  await run({ type: "taxCode.create", code: "RESALE", name: "Sold for resale", kind: "exempt" });
  const exempt = (extra: Partial<TaxExemption> = {}) => run({ type: "taxExemption.create", exemption: {
    id: "ex-acme-state", partyId: ACME, authority: "State", certificateNumber: "ST-ACME-1", validFrom: "2026-12-01", validTo: "2026-12-31", ...extra } });
  const returns = new TaxReturnService(w.docs, w.engine);
  return { ...w, run, exempt, returns };
}
type W = Awaited<ReturnType<typeof exemptWorld>>;

async function sell(w: W, date: string, amount: string, extra: { partyId?: string; taxMode?: "exclusive" | "inclusive"; taxCode?: string; kind?: "invoice" | "credit_note"; credits?: string | undefined } = {}) {
  const d = saved(await w.draft(extra.kind ?? "invoice", "sales", { header: { entityId: US, partyId: extra.partyId ?? ACME, documentDate: date, taxMode: extra.taxMode, creditsDocumentId: extra.credits },
    lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: amount, taxCode: extra.taxCode ?? "SALES" }] }));
  return saved(await w.service.approve(d.documentId, 1, MICHAEL));
}
function posted(w: W, r: Extract<DocumentResult, { status: "saved" }>): [string, bigint][] {
  return r.record.journalIds.flatMap((id) => w.store.journal(id)!.lines.map((l): [string, bigint] => [l.accountId, l.functionalAmount]));
}
function net(w: W, accountId: string): bigint {
  const r = trialBalance(w.store, { entityIds: [US] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
const entriesOf = (w: W, documentId: string) => w.store.allTaxEntries().filter((e) => e.documentId === documentId)
  .map((e) => [e.authority, e.kind, e.base, e.tax, e.exemptionId]);

describe("an exemption keeps its authority's tax off a sale to the party (DOC-22)", () => {
  it("charges the other authorities' tax, and reports the base to the exempt one as exempt", async () => {
    const w = await exemptWorld();
    await w.exempt();
    const inv = await sell(w, "2026-12-03", "1000.00");
    expect(posted(w, inv)).toEqual([[A.receivables, 102000n], [A.software, -100000n], [TAX, -2000n]]);
    expect(entriesOf(w, inv.documentId)).toEqual([["State", "exempt", -100000n, 0n, "ex-acme-state"], ["City", "taxable", -100000n, -2000n, undefined]]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("taxes the party like anyone else on a day outside its certificate's dates, and charges any other party", async () => {
    const w = await exemptWorld();
    await w.exempt({ validFrom: "2026-12-05", validTo: "2026-12-20" });
    for (const [date, partyId] of [["2026-12-04", ACME], ["2026-12-21", ACME], ["2026-12-10", BOTH]] as const) {
      const inv = await sell(w, date, "1000.00", { partyId });
      expect([date, partyId, posted(w, inv)]).toEqual([date, partyId, [[A.receivables, 108250n], [A.software, -100000n], [TAX, -6250n], [TAX, -2000n]]]);
    }
    expect(posted(w, await sell(w, "2026-12-05", "1000.00"))).toEqual([[A.receivables, 102000n], [A.software, -100000n], [TAX, -2000n]]);
  });

  it("splits a tax-inclusive price over the tax it charges", async () => {
    const w = await exemptWorld();
    await w.exempt();
    expect(posted(w, await sell(w, "2026-12-03", "1020.00", { taxMode: "inclusive" }))).toEqual([[A.receivables, 102000n], [A.software, -100000n], [TAX, -2000n]]);
  });

  it("is the buyer's alone: a purchase from an exempt party is taxed as it always is", async () => {
    const w = await exemptWorld();
    await w.exempt({ partyId: BOTH });
    const d = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId: BOTH, documentDate: "2026-12-03" },
      lines: [{ accountId: A.supplies, description: "Parts", quantity: "1", unitPrice: "100.00", taxCode: "SALES" }] }));
    expect(posted(w, saved(await w.service.approve(d.documentId, 1, MICHAEL)))).toEqual([[AP, -10825n], [A.supplies, 10000n], [TAX, 625n], [TAX, 200n]]);
  });

  it("keeps the treatment a posted invoice used when the certificate changes, and a void undoes exactly that", async () => {
    const w = await exemptWorld();
    await w.exempt();
    const inv = await sell(w, "2026-12-03", "1000.00");
    const before = [posted(w, inv), entriesOf(w, inv.documentId)];
    // The certificate turns out not to hold for December: withdrawn.
    await w.run({ type: "taxExemption.update", exemptionId: "ex-acme-state", changes: { validTo: "2026-11-30" } });
    expect([posted(w, inv), entriesOf(w, inv.documentId)]).toEqual(before);
    saved(await w.service.void(inv.documentId, 1, MICHAEL));
    expect(net(w, TAX)).toBe(0n);
    const all = w.store.allTaxEntries().filter((e) => e.documentId === inv.documentId);
    expect([...new Set(all.map((e) => e.authority))].map((a) => [a, all.filter((e) => e.authority === a).reduce((t, e) => t + e.base, 0n)])).toEqual([["State", 0n], ["City", 0n]]);
    // From now on the party is taxed.
    expect(posted(w, await sell(w, "2026-12-04", "100.00"))).toEqual([[A.receivables, 10825n], [A.software, -10000n], [TAX, -625n], [TAX, -200n]]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("shows the exempt base on the exempt authority's return, and the taxed base on the other's", async () => {
    const w = await exemptWorld();
    await w.exempt();
    await sell(w, "2026-12-03", "1000.00");
    await sell(w, "2026-12-04", "200.00", { partyId: BOTH });
    const prep = async (authorities: string[]) => {
      const p = await w.returns.prepare({ entityId: US, authorities, from: "2026-12-01", to: "2026-12-31" });
      if (p.status !== "prepared") throw new Error(show(p));
      return p;
    };
    // The exempt base has its own box (4); box 1 holds the taxable base (review of #127).
    const state = await prep(["State"]);
    expect([state.figures["sales.base.exempt"], state.figures["sales.base.taxable"], state.figures["box.1"], state.figures["box.4"], state.amountDue])
      .toEqual(["100000", "20000", "20000", "100000", 1250n]);
    const city = await prep(["City"]);
    expect([city.figures["sales.base.exempt"], city.figures["sales.base.taxable"], city.amountDue]).toEqual([undefined, "120000", 2400n]);
    const both = await prep(["State", "City"]);
    expect([both.figures["sales.base.exempt.State"], both.figures["sales.base.taxable.State"], both.figures["sales.base.taxable.City"], both.amountDue])
      .toEqual(["100000", "20000", "120000", 3650n]);
    // Its totals count each base once: Acme's 1,000.00 is taxable, as City taxes it (review of #127).
    expect([both.figures["sales.base.taxable"], both.figures["sales.base.exempt"]]).toEqual(["120000", undefined]);
    // Filed, the exempt entry is State's, once.
    expect((await w.returns.file({ prepared: state, principalId: MICHAEL, filedOn: "2027-01-20" })).status).toBe("filed");
    expect((await prep(["State"])).figures["sales.base.exempt"]).toBeUndefined();
  });

  it("counts the base once on a combined return when City's tax falls due on payment (review of #127)", async () => {
    const w = await exemptWorld();
    await w.run({ type: "account.create", account: { id: PENDING, code: "2201", name: "Sales tax not yet due", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    await dueOnPayment(w, "City", PENDING);
    await w.exempt();
    const inv = await sell(w, "2026-12-03", "1000.00");
    const item = (await w.docs.openItemsFor(inv.documentId))[0]!.item.id;
    expect((await w.payments.record({ key: "p1", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05",
      currency: "USD", amount: "1020.00", via: { accountId: A.cash }, applications: [{ itemId: item, amount: "1020.00" }] })).status).toBe("posted");
    const both = await w.returns.prepare({ entityId: US, authorities: ["State", "City"], from: "2026-12-01", to: "2026-12-10" });
    if (both.status !== "prepared") throw new Error(show(both));
    expect([both.figures["sales.base.taxable"], both.figures["sales.base.exempt"], both.figures["sales.base.exempt.State"], both.figures["sales.base.taxable.City"], both.amountDue])
      .toEqual(["100000", undefined, "100000", "100000", 2000n]);
  });

  it("covers the authorities under its own that file on the same registration, and not one registered on its own", async () => {
    const w = await exemptWorld();
    await w.run({ type: "taxAuthority.create", authority: { code: "TX", name: "Texas", level: "state", currency: "USD" } });
    await w.run({ type: "taxAuthority.create", authority: { code: "AUSTIN", name: "Austin", level: "city", parent: "TX", currency: "USD" } });
    await w.run({ type: "taxRegistration.create", registration: { id: "reg-tx", entityId: US, authority: "TX", validFrom: "2026-01-01", filingFrequency: "monthly", dueOn: "invoice" } });
    await w.run({ type: "taxCode.create", code: "TXAUS", name: "Texas and Austin", kind: "taxable", components: [
      { id: "tx", name: "Texas", authority: "TX", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
      { id: "austin", name: "Austin", authority: "AUSTIN", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.02" }] }] });
    await w.exempt({ id: "ex-acme-tx", authority: "TX" });
    // Austin's tax is filed on Texas's return: Texas's certificate keeps both off.
    const under = await sell(w, "2026-12-03", "1000.00", { taxCode: "TXAUS" });
    expect(posted(w, under)).toEqual([[A.receivables, 100000n], [A.software, -100000n]]);
    expect(entriesOf(w, under.documentId)).toEqual([["TX", "exempt", -100000n, 0n, "ex-acme-tx"], ["AUSTIN", "exempt", -100000n, 0n, "ex-acme-tx"]]);
    // Austin registers on its own from Dec 15: its tax is charged unless Acme holds Austin's own certificate.
    await w.run({ type: "taxRegistration.create", registration: { id: "reg-austin", entityId: US, authority: "AUSTIN", validFrom: "2026-12-15", filingFrequency: "monthly", dueOn: "invoice" } });
    expect(posted(w, await sell(w, "2026-12-16", "1000.00", { taxCode: "TXAUS" }))).toEqual([[A.receivables, 102000n], [A.software, -100000n], [TAX, -2000n]]);
    expect(checkInvariants(w.store)).toEqual([]);
  });
});

describe("a credit note takes the treatment of the sale it credits (review of #127)", () => {
  it("refunds the tax a sale charged before the certificate, and none it kept off after the certificate lapsed", async () => {
    const w = await exemptWorld();
    await w.exempt({ validFrom: "2026-12-05", validTo: "2026-12-20" });
    const before = await sell(w, "2026-12-02", "1000.00");
    const during = await sell(w, "2026-12-06", "1000.00");
    const credit = (date: string, credits?: string) => sell(w, date, "1000.00", { kind: "credit_note", credits });
    // Inside the certificate, crediting the sale made before it: State's tax comes back too.
    expect(posted(w, await credit("2026-12-10", before.documentId))).toEqual([[A.receivables, -108250n], [A.software, 100000n], [TAX, 6250n], [TAX, 2000n]]);
    // After it lapsed, crediting the sale made under it: State's tax wasn't charged, so none is refunded.
    const after = await credit("2026-12-28", during.documentId);
    expect(posted(w, after)).toEqual([[A.receivables, -102000n], [A.software, 100000n], [TAX, 2000n]]);
    expect(entriesOf(w, after.documentId)).toEqual([["State", "exempt", 100000n, 0n, "ex-acme-state"], ["City", "taxable", 100000n, 2000n, undefined]]);
    // Naming none, a credit note takes the certificate on its own date.
    expect(posted(w, await credit("2026-12-10"))).toEqual([[A.receivables, -102000n], [A.software, 100000n], [TAX, 2000n]]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("credits an approved sale of its own entity and party; only a credit note names one", async () => {
    const w = await exemptWorld();
    const inv = await sell(w, "2026-12-02", "1000.00");
    const other = await sell(w, "2026-12-02", "1000.00", { partyId: BOTH });
    const draft = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-02" },
      lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "1.00", taxCode: "SALES" }] }));
    const bill = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-02" },
      lines: [{ accountId: A.supplies, description: "Parts", quantity: "1", unitPrice: "1.00", taxCode: "SALES" }] }));
    for (const [kind, credits] of [["credit_note", "doc-nope"], ["credit_note", other.documentId], ["credit_note", draft.documentId], ["credit_note", bill.documentId], ["invoice", inv.documentId]] as const) {
      const r = await w.draft(kind, "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-10", creditsDocumentId: credits },
        lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "1.00", taxCode: "SALES" }] });
      expect([kind, credits, r.status === "refused" && r.errors.map((e) => [e.code, e.field])]).toEqual([kind, credits, [["DOCUMENT_LINK_INVALID", "creditsDocumentId"]]]);
    }
    expect(saved(await w.draft("credit_note", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-10", creditsDocumentId: inv.documentId },
      lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "1.00", taxCode: "SALES" }] })).current.header.creditsDocumentId).toBe(inv.documentId);
  });
});

describe("each line's tax code defaults from the item, then the party, then the account (LED-16, DOC-22)", () => {
  async function defaultsWorld() {
    const w = await exemptWorld();
    await w.run({ type: "item.create", item: { id: TAXED, code: "TAXED", name: "Taxed goods", unit: "each", salePrice: "10.00", currency: "USD", incomeAccountId: A.software, salesTaxCode: "SALES", tracked: false } });
    await w.run({ type: "party.create", party: { id: RESELLER, name: "Reseller", roles: [{ role: "customer", controlAccountId: A.receivables, termsDays: 30, defaultTaxCode: "RESALE" }] } });
    await w.run({ type: "account.update", accountId: A.software, changes: { defaultTaxCode: "SALES" } });
    const line = async (partyId: string, input: { itemId?: string; accountId?: string; taxCode?: string }, date = "2026-12-03") => {
      const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId, documentDate: date }, lines: [{ quantity: "1", unitPrice: "10.00", ...input }] }));
      const l = d.current.lines[0]!;
      return [l.taxCode, l.sources.taxCode];
    };
    return { ...w, line };
  }

  it("takes the item's code, else the party's, else the account's, and the one typed over all of them", async () => {
    const w = await defaultsWorld();
    expect(await w.line(ACME, { itemId: TAXED })).toEqual(["SALES", "item"]);
    expect(await w.line(ACME, { itemId: WIDGET })).toEqual(["SALES", "account"]);
    expect(await w.line(RESELLER, { itemId: WIDGET })).toEqual(["RESALE", "party"]);
    expect(await w.line(ACME, { accountId: A.software })).toEqual(["SALES", "account"]);
    expect(await w.line(ACME, { accountId: A.supplies })).toEqual([undefined, undefined]);
    expect(await w.line(RESELLER, { itemId: TAXED, taxCode: "OUT_OF_SCOPE" })).toEqual(["OUT_OF_SCOPE", "entered"]);
    // Without an exemption the item still comes first.
    expect(await w.line(RESELLER, { itemId: TAXED })).toEqual(["SALES", "item"]);
  });

  it("keeps the item's code first while the party is exempt: its certificate takes its authority's tax off that code (review of #127)", async () => {
    const w = await defaultsWorld();
    await w.exempt({ id: "ex-reseller", partyId: RESELLER, validFrom: "2026-12-01", validTo: "2026-12-31" });
    expect(await w.line(RESELLER, { itemId: TAXED })).toEqual(["SALES", "item"]);
    // So a State-only certificate still leaves City's tax on the sale.
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: RESELLER, documentDate: "2026-12-03" }, lines: [{ itemId: TAXED, quantity: "100", unitPrice: "10.00" }] }));
    expect(posted(w, saved(await w.service.approve(d.documentId, 1, MICHAEL)))).toEqual([[A.receivables, 102000n], [A.software, -100000n], [TAX, -2000n]]);
    expect(await w.line(RESELLER, { itemId: TAXED }, "2027-01-01")).toEqual(["SALES", "item"]);
    // An exemption from an authority the item's code doesn't charge leaves the item first.
    await w.exempt({ id: "ex-paperco-hmrc", partyId: PAPERCO, authority: "HMRC" });
    await w.run({ type: "party.update", partyId: PAPERCO, changes: { roles: [
      { role: "supplier", controlAccountId: AP, termsDays: 15, defaultAccountId: A.supplies, defaultTaxCode: "EXEMPT" },
      { role: "customer", controlAccountId: A.receivables, termsDays: 30, defaultTaxCode: "RESALE" }] } });
    expect(await w.line(PAPERCO, { itemId: TAXED })).toEqual(["SALES", "item"]);
  });
});
