// Tax exemptions on documents (DOC-22, LED-16; documents design, "Tax codes"
// and "Tax on documents"). On a sale to a party exempt from an authority, on
// a day its certificate is in force, that authority's components charge
// nothing and the base is reported to it as exempt; outside the certificate's
// dates the party is taxed like anyone else; and a posted document keeps the
// treatment it used. Each line's tax code defaults from the item, then the
// party, then the account; a party's exemption puts its own code first.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand, type TaxExemption } from "@flexy/ledger";
import { TaxReturnService, type DocumentResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, AP, BOTH, PAPERCO, WIDGET, world } from "./world";

const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
const TAX = "acct-2200", RESELLER = "party-reseller", TAXED = "item-taxed";

/** State and City sales tax, a code for resale, and Acme exempt from State's tax for December. */
async function exemptWorld() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  await run({ type: "account.create", account: { id: TAX, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await run({ type: "taxCode.create", code: "SALES", name: "State and city sales tax", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }], boxes: { base: "1", tax: "2" } },
    { id: "city", name: "City", authority: "City", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.02" }], boxes: { tax: "3" } },
  ] });
  await run({ type: "taxCode.create", code: "RESALE", name: "Sold for resale", kind: "exempt" });
  const exempt = (extra: Partial<TaxExemption> = {}) => run({ type: "taxExemption.create", exemption: {
    id: "ex-acme-state", partyId: ACME, authority: "State", certificateNumber: "ST-ACME-1", validFrom: "2026-12-01", validTo: "2026-12-31", ...extra } });
  const returns = new TaxReturnService(w.docs, w.engine);
  return { ...w, run, exempt, returns };
}
type W = Awaited<ReturnType<typeof exemptWorld>>;

async function sell(w: W, date: string, amount: string, extra: { partyId?: string; taxMode?: "exclusive" | "inclusive"; taxCode?: string } = {}) {
  const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: extra.partyId ?? ACME, documentDate: date, taxMode: extra.taxMode },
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
    const state = await prep(["State"]);
    expect([state.figures["sales.base.exempt"], state.figures["sales.base.taxable"], state.figures["box.1"], state.amountDue]).toEqual(["100000", "20000", "120000", 1250n]);
    const city = await prep(["City"]);
    expect([city.figures["sales.base.exempt"], city.figures["sales.base.taxable"], city.amountDue]).toEqual([undefined, "120000", 2400n]);
    const both = await prep(["State", "City"]);
    expect([both.figures["sales.base.exempt.State"], both.figures["sales.base.taxable.State"], both.figures["sales.base.taxable.City"], both.amountDue])
      .toEqual(["100000", "20000", "120000", 3650n]);
    // Filed, the exempt entry is State's, once.
    expect((await w.returns.file({ prepared: state, principalId: MICHAEL, filedOn: "2027-01-20" })).status).toBe("filed");
    expect((await prep(["State"])).figures["sales.base.exempt"]).toBeUndefined();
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

  it("puts the party's code ahead of the item's while it is exempt from an authority the item's code charges", async () => {
    const w = await defaultsWorld();
    await w.exempt({ id: "ex-reseller", partyId: RESELLER, validFrom: "2026-12-01", validTo: "2026-12-31" });
    expect(await w.line(RESELLER, { itemId: TAXED })).toEqual(["RESALE", "party"]);
    expect(await w.line(RESELLER, { itemId: TAXED }, "2027-01-01")).toEqual(["SALES", "item"]);
    // An exemption from an authority the item's code doesn't charge leaves the item first.
    await w.exempt({ id: "ex-paperco-hmrc", partyId: PAPERCO, authority: "HMRC" });
    await w.run({ type: "party.update", partyId: PAPERCO, changes: { roles: [
      { role: "supplier", controlAccountId: AP, termsDays: 15, defaultAccountId: A.supplies, defaultTaxCode: "EXEMPT" },
      { role: "customer", controlAccountId: A.receivables, termsDays: 30, defaultTaxCode: "RESALE" }] } });
    expect(await w.line(PAPERCO, { itemId: TAXED })).toEqual(["SALES", "item"]);
  });
});
