// Tax exemptions in the ledger (DOC-22, LED-16, CTL-6): a party's exemption
// from one authority, with its certificate and dates, kept by audited
// commands; the certificates about to lapse; an account's default tax code;
// and an exempt tax entry held to the exemption it names.

import { describe, expect, it } from "vitest";
import {
  CommandEngine, exemptionFor, expiringExemptions, verifyAuditChains,
  type CommandResult, type PostingResult, type SetupCommand, type TaxEntryDraft, type TaxExemption,
} from "../src";
import { A, BOT, CLERK, MICHAEL, US, journal, line, post, setup } from "./fixtures";

const ACME = "party-acme", NORTHWIND = "party-northwind", TAX = "acct-2200";

function world() {
  const { store, engine } = setup();
  store.addAccount({ id: TAX, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1 });
  for (const [id, name] of [[ACME, "Acme Corp"], [NORTHWIND, "Northwind"]] as const) {
    store.addParty({ id, name, roles: [{ role: "customer", controlAccountId: A.receivables, termsDays: 30 }], archived: false, version: 1 });
  }
  const commands = new CommandEngine(store, { now: () => "2026-12-03T20:00:00.000Z" });
  let n = 0;
  const run = (command: SetupCommand, principalId = MICHAEL) => commands.execute({ key: `k${n++}`, principalId, command });
  const must = async (command: SetupCommand) => {
    const r = await run(command);
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  return { store, engine, run, must };
}
type W = ReturnType<typeof world>;

const codes = (r: CommandResult | PostingResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]);
const exemption = (extra: Partial<TaxExemption> = {}): SetupCommand => ({
  type: "taxExemption.create",
  exemption: { id: "ex-acme-state", partyId: ACME, authority: "State", certificateNumber: "01-339 ACME", validFrom: "2026-01-01", validTo: "2026-12-31", ...extra },
});

describe("a party's tax exemptions are dated setup, audited (DOC-22, CTL-6)", () => {
  it("keeps an exemption from one authority with its certificate and dates, and a renewal as a change of dates", async () => {
    const w = world();
    await w.must(exemption());
    expect(w.store.taxExemption("ex-acme-state")).toEqual({
      id: "ex-acme-state", partyId: ACME, authority: "State", certificateNumber: "01-339 ACME", validFrom: "2026-01-01", validTo: "2026-12-31", version: 1,
    });
    // Another authority's exemption for the same party, on the same days, is its own.
    await w.must(exemption({ id: "ex-acme-city", authority: "City", validTo: undefined }));
    expect(w.store.taxExemptions(ACME).map((e) => e.id)).toEqual(["ex-acme-city", "ex-acme-state"]);
    expect(w.store.taxExemptions(NORTHWIND)).toEqual([]);
    // Renewed: a new certificate number and a later end.
    await w.must({ type: "taxExemption.update", exemptionId: "ex-acme-state", changes: { certificateNumber: "01-339 ACME-2", validTo: "2027-12-31" } });
    expect(w.store.taxExemption("ex-acme-state")).toMatchObject({ certificateNumber: "01-339 ACME-2", validTo: "2027-12-31", version: 2 });
    const audit = w.store.allAuditEntries().filter((e) => e.command.startsWith("taxExemption."));
    expect(audit.map((e) => [e.command, e.targetType, e.targetId, e.oldValue ?? null, e.newValue])).toEqual([
      ["taxExemption.create", "taxExemption", "ex-acme-state", null,
        { id: "ex-acme-state", partyId: ACME, authority: "State", certificateNumber: "01-339 ACME", validFrom: "2026-01-01", validTo: "2026-12-31", version: 1 }],
      ["taxExemption.create", "taxExemption", "ex-acme-city", null, { id: "ex-acme-city", partyId: ACME, authority: "City", certificateNumber: "01-339 ACME", validFrom: "2026-01-01", version: 1 }],
      ["taxExemption.update", "taxExemption", "ex-acme-state", { certificateNumber: "01-339 ACME", validTo: "2026-12-31" }, { certificateNumber: "01-339 ACME-2", validTo: "2027-12-31" }],
    ]);
    expect(verifyAuditChains(w.store.allAuditEntries(), w.store.auditChainHeads()).problems).toEqual([]);
  });

  it("refuses one that overlaps another of the party's from the same authority, or isn't whole, or is made without the role", async () => {
    const w = world();
    await w.must(exemption());
    expect(codes(await w.run(exemption({ id: "ex-2", validFrom: "2026-06-01", validTo: undefined })))).toEqual(["TAX_EXEMPTION_OVERLAP"]);
    expect(codes(await w.run(exemption({ validFrom: "2027-01-01", validTo: undefined })))).toEqual(["TAX_EXEMPTION_EXISTS"]);
    expect(codes(await w.run(exemption({ id: "ex-2", partyId: "party-nope", validFrom: "2027-01-01" })))).toEqual(["PARTY_UNKNOWN"]);
    expect(codes(await w.run(exemption({ id: "ex-2", authority: "Nope", validFrom: "2027-01-01" })))).toEqual(["TAX_AUTHORITY_UNKNOWN"]);
    for (const bad of [
      { certificateNumber: " " }, { certificateNumber: "two\nlines" }, { certificateNumber: undefined }, { validFrom: "2027-02-30" }, { validFrom: undefined },
      { validFrom: "2027-01-01", validTo: "2026-12-30" },
    ]) {
      expect([bad, codes(await w.run(exemption({ id: "ex-2", validFrom: "2027-01-01", validTo: undefined, ...bad } as never)))]).toEqual([bad, ["TAX_EXEMPTION_INVALID"]]);
    }
    expect(codes(await w.run(exemption({ id: "ex-2", validFrom: "2027-01-01" }), CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await w.run(exemption({ id: "ex-2", validFrom: "2027-01-01" }), BOT))).toEqual(["AI_PROPOSE_ONLY"]);
    // Its party and authority are fixed.
    for (const fixed of [{ partyId: NORTHWIND }, { authority: "City" }, { id: "x" }, { version: 7 }]) {
      expect([fixed, codes(await w.run({ type: "taxExemption.update", exemptionId: "ex-acme-state", changes: fixed as never }))]).toEqual([fixed, ["TAX_EXEMPTION_INVALID"]]);
    }
    expect(codes(await w.run({ type: "taxExemption.update", exemptionId: "nope", changes: { validTo: "2027-01-01" } }))).toEqual(["TAX_EXEMPTION_UNKNOWN"]);
    expect(w.store.taxExemptions()).toHaveLength(1);
  });

  it("is found for exactly its own authority on the days it is in force", async () => {
    const w = world();
    await w.must({ type: "taxAuthority.create", authority: { code: "TX", name: "Texas", level: "state", currency: "USD" } });
    await w.must({ type: "taxAuthority.create", authority: { code: "AUSTIN", name: "Austin", level: "city", parent: "TX", currency: "USD" } });
    await w.must(exemption({ authority: "TX", validFrom: "2026-12-01", validTo: "2026-12-31" }));
    expect(exemptionFor(w.store, ACME, "TX", "2026-12-01")?.id).toBe("ex-acme-state");
    expect(exemptionFor(w.store, ACME, "TX", "2026-12-31")?.id).toBe("ex-acme-state");
    expect(exemptionFor(w.store, ACME, "TX", "2027-01-01")).toBeUndefined();
    expect(exemptionFor(w.store, ACME, "TX", "2026-11-30")).toBeUndefined();
    expect(exemptionFor(w.store, NORTHWIND, "TX", "2026-12-03")).toBeUndefined();
    // Texas's certificate doesn't reach Austin's tax: that takes an exemption of its own.
    expect(exemptionFor(w.store, ACME, "AUSTIN", "2026-12-03")).toBeUndefined();
    // Withdrawn, it was never in force.
    await w.must({ type: "taxExemption.update", exemptionId: "ex-acme-state", changes: { validTo: "2026-11-30" } });
    expect(exemptionFor(w.store, ACME, "TX", "2026-12-03")).toBeUndefined();
  });
});

describe("certificates about to lapse are flagged (DOC-22)", () => {
  it("lists those that lapse within the days given, soonest first, unless a renewal is on file", async () => {
    const w = world();
    await w.must(exemption({ id: "lapses", authority: "State", validTo: "2026-12-31" }));
    await w.must(exemption({ id: "renewed", authority: "City", validTo: "2026-12-10" }));
    await w.must(exemption({ id: "renewal", authority: "City", validFrom: "2026-12-11", validTo: "2027-12-31" }));
    await w.must(exemption({ id: "open", authority: "County", validTo: undefined }));
    await w.must(exemption({ id: "lapsed", authority: "District", validTo: "2026-11-30" }));
    await w.must(exemption({ id: "later", authority: "HMRC", validTo: "2027-02-01" }));
    await w.must(exemption({ id: "soon", partyId: NORTHWIND, authority: "State", validFrom: "2026-06-01", validTo: "2026-12-05" }));
    await w.must(exemption({ id: "withdrawn", partyId: NORTHWIND, authority: "City", validFrom: "2026-12-04", validTo: "2026-12-03" }));
    expect(expiringExemptions(w.store, "2026-12-03", 30).map((e) => [e.id, e.validTo])).toEqual([["soon", "2026-12-05"], ["lapses", "2026-12-31"]]);
    expect(expiringExemptions(w.store, "2026-12-03", 2).map((e) => e.id)).toEqual(["soon"]);
    expect(expiringExemptions(w.store, "2026-12-03", 90).map((e) => e.id)).toEqual(["soon", "lapses", "later"]);
    // On its last day it still lapses within 0 days.
    expect(expiringExemptions(w.store, "2026-12-05", 0).map((e) => e.id)).toEqual(["soon"]);
  });
});

describe("an account's default tax code (LED-16)", () => {
  it("is a tax code that exists, kept with the account", async () => {
    const w = world();
    await w.must({ type: "taxCode.create", code: "SALES", name: "Sales tax", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
    const create = (defaultTaxCode: string) => w.run({ type: "account.create", account: {
      id: "acct-4100", code: "4100", name: "Goods", type: "revenue", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, defaultTaxCode } });
    expect(codes(await create("NOPE"))).toEqual(["TAX_CODE_UNKNOWN"]);
    expect(codes(await create("SALES"))).toEqual(["done"]);
    expect(w.store.account("acct-4100")!.defaultTaxCode).toBe("SALES");
    expect(codes(await w.run({ type: "account.update", accountId: A.software, changes: { defaultTaxCode: "NOPE" } }))).toEqual(["TAX_CODE_UNKNOWN"]);
    await w.must({ type: "account.update", accountId: A.software, changes: { defaultTaxCode: "EXEMPT" } });
    expect(w.store.account(A.software)!.defaultTaxCode).toBe("EXEMPT");
  });
});

describe("an exempt tax entry names an exemption that holds (DOC-22)", () => {
  async function registered(w: W) {
    await w.must({ type: "taxCode.create", code: "SALES", name: "Sales tax", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
    await w.must({ type: "taxRegistration.create", registration: { id: "reg", entityId: US, authority: "State", validFrom: "2020-01-01", filingFrequency: "monthly", dueOn: "invoice" } });
    await w.must(exemption());
    await w.must(exemption({ id: "ex-acme-city", authority: "City" }));
  }
  /** A sale of 100.00 with State's component exempt, posted with its entry by hand. */
  const sale = (key: string, extra: Partial<TaxEntryDraft> = {}) => post(key, [journal([line(A.cash, 10000n), line(A.software, -10000n, { taxCode: "SALES" })])], {
    taxEntries: [{ id: `tax-${key}`, entityId: US, taxCode: "SALES", componentId: "state", authority: "State", direction: "sales", kind: "exempt", rate: "0",
      currency: "USD", base: -10000n, tax: 0n, taxDate: "2026-12-03", exemptionId: "ex-acme-state", ...extra }],
  });

  it("refuses one that names an unknown exemption, another authority's, one not in force on the tax date, or one that charges tax", async () => {
    const w = world();
    await registered(w);
    for (const [key, extra] of [
      ["unknown", { exemptionId: "ex-nope" }], ["other-authority", { exemptionId: "ex-acme-city" }], ["after", { taxDate: "2027-01-01" }], ["taxable", { kind: "taxable" }],
    ] as const) {
      const r = await w.engine.submit(sale(key, extra as Partial<TaxEntryDraft>));
      expect([key, r.status === "refused" && r.errors.map((e) => [e.code, e.field])]).toEqual([key, [["TAX_ENTRY_MISMATCH", "taxEntries.0"]]]);
    }
    expect(codes(await w.engine.submit(sale("ok")))).toEqual(["posted"]);
    expect(w.store.allTaxEntries().map((e) => [e.kind, e.exemptionId])).toEqual([["exempt", "ex-acme-state"]]);
  });
});
