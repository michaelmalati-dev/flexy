// Tax exemptions in the ledger (DOC-22, LED-16, CTL-6): a party's exemption
// from one authority, with its certificate and dates, kept by audited
// commands; the certificates about to lapse; an account's default tax code;
// and an exempt tax entry held to the exemption it names.

import { describe, expect, it } from "vitest";
import {
  CommandEngine, PostingEngine, exemptionFor, expiringExemptions, verifyAuditChains,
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

  it("covers its authority, and those under it that file on the same registration, on the days it is in force (review of #127)", async () => {
    const w = world();
    await w.must({ type: "taxAuthority.create", authority: { code: "TX", name: "Texas", level: "state", currency: "USD" } });
    await w.must({ type: "taxAuthority.create", authority: { code: "AUSTIN", name: "Austin", level: "city", parent: "TX", currency: "USD" } });
    await w.must({ type: "taxRegistration.create", registration: { id: "reg-tx", entityId: US, authority: "TX", validFrom: "2026-01-01", filingFrequency: "monthly", dueOn: "invoice" } });
    await w.must(exemption({ authority: "TX", validFrom: "2026-12-01", validTo: "2026-12-31" }));
    expect(exemptionFor(w.store, ACME, US, "TX", "2026-12-01")?.id).toBe("ex-acme-state");
    expect(exemptionFor(w.store, ACME, US, "TX", "2026-12-31")?.id).toBe("ex-acme-state");
    expect(exemptionFor(w.store, ACME, US, "TX", "2027-01-01")).toBeUndefined();
    expect(exemptionFor(w.store, ACME, US, "TX", "2026-11-30")).toBeUndefined();
    expect(exemptionFor(w.store, NORTHWIND, US, "TX", "2026-12-03")).toBeUndefined();
    // Austin's tax is filed on Texas's return, so Texas's certificate covers it, as Texas's registration does.
    expect(exemptionFor(w.store, ACME, US, "AUSTIN", "2026-12-03")?.id).toBe("ex-acme-state");
    // Once Austin registers on its own (a home-rule city), its tax takes a certificate of its own.
    await w.must({ type: "taxRegistration.create", registration: { id: "reg-austin", entityId: US, authority: "AUSTIN", validFrom: "2026-12-15", filingFrequency: "monthly", dueOn: "invoice" } });
    expect(exemptionFor(w.store, ACME, US, "AUSTIN", "2026-12-14")?.id).toBe("ex-acme-state");
    expect(exemptionFor(w.store, ACME, US, "AUSTIN", "2026-12-15")).toBeUndefined();
    await w.must(exemption({ id: "ex-acme-austin", authority: "AUSTIN", validFrom: "2026-12-15", validTo: "2026-12-31" }));
    expect(exemptionFor(w.store, ACME, US, "AUSTIN", "2026-12-15")?.id).toBe("ex-acme-austin");
    // Withdrawn, it was never in force.
    await w.must({ type: "taxExemption.update", exemptionId: "ex-acme-state", changes: { validTo: "2026-11-30" } });
    expect(exemptionFor(w.store, ACME, US, "TX", "2026-12-03")).toBeUndefined();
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
    // An archived party's certificates aren't flagged: nobody sells to it now (review of #127).
    await w.must({ type: "party.update", partyId: NORTHWIND, changes: { archived: true } });
    expect(expiringExemptions(w.store, "2026-12-03", 30).map((e) => e.id)).toEqual(["lapses"]);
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
  /** A cash sale of 100.00 to a party (Acme unless said), with State's component exempt, posted with its entry by hand; or a refund of it. */
  const sale = (key: string, extra: Partial<TaxEntryDraft> = {}, partyId: string | null = ACME, refund = false) => {
    const sign = refund ? -1n : 1n;
    return post(key, [journal([line(A.cash, sign * 10000n, partyId ? { partyId } : {}), line(A.software, -sign * 10000n, { taxCode: "SALES" })])], {
      taxEntries: [{ id: `tax-${key}`, entityId: US, taxCode: "SALES", componentId: "state", authority: "State", direction: "sales", kind: "exempt", rate: "0",
        currency: "USD", base: -sign * 10000n, tax: 0n, taxDate: "2026-12-03", exemptionId: "ex-acme-state", ...extra }],
    });
  };

  it("refuses one that names an unknown exemption, another authority's, another party's, one not in force on the tax date, or one that charges tax", async () => {
    const w = world();
    await registered(w);
    for (const [key, extra, partyId] of [
      ["unknown", { exemptionId: "ex-nope" }, ACME], ["other-authority", { exemptionId: "ex-acme-city" }, ACME], ["after", { taxDate: "2027-01-01" }, ACME],
      ["taxable", { kind: "taxable" }, ACME],
      // The certificate is the party's on the sale: a sale to another party, or to none, can't use it (review of #127).
      ["other-party", {}, NORTHWIND], ["no-party", {}, null],
    ] as const) {
      const r = await w.engine.submit(sale(key, extra as Partial<TaxEntryDraft>, partyId));
      expect([key, r.status === "refused" && r.errors.map((e) => [e.code, e.field])]).toEqual([key, [["TAX_ENTRY_MISMATCH", "taxEntries.0"]]]);
    }
    expect(codes(await w.engine.submit(sale("ok")))).toEqual(["posted"]);
    expect(w.store.allTaxEntries().map((e) => [e.kind, e.exemptionId])).toEqual([["exempt", "ex-acme-state"]]);
  });

  it("lets a refund name a certificate that held when the sale was made, after it lapsed, but not before it began (review of #127)", async () => {
    const w = world();
    await registered(w);
    expect(codes(await w.engine.submit(sale("refund-after", { taxDate: "2027-01-15" }, ACME, true)))).toEqual(["posted"]);
    const early = await w.engine.submit(sale("refund-before", { taxDate: "2025-12-31" }, ACME, true));
    expect(early.status === "refused" && early.errors.map((e) => e.code)).toEqual(["TAX_ENTRY_MISMATCH"]);
    // A sale after it lapsed is still refused.
    expect(codes(await w.engine.submit(sale("sale-after", { taxDate: "2027-01-15" })))).toEqual(["TAX_ENTRY_MISMATCH"]);
  });

  it("checks again under the commit's locks that the certificate still stands (review of #127)", async () => {
    const w = world();
    await registered(w);
    let cut = false;
    const gated = new Proxy(w.store, { get: (t, p) => {
      if (p !== "commit") { const v = Reflect.get(t, p); return typeof v === "function" ? v.bind(t) : v; }
      return async (plan: never, work: never) => {
        if (!cut) { cut = true; await w.must({ type: "taxExemption.update", exemptionId: "ex-acme-state", changes: { validTo: "2025-12-31" } }); }
        return t.commit(plan, work);
      };
    } });
    const raced = await new PostingEngine(gated).submit(sale("raced"));
    expect(raced.status === "refused" && raced.errors.map((e) => [e.code, e.message])).toEqual([
      ["SNAPSHOT_STALE", "Setup changed while posting (taxExemption ex-acme-state); validate again"],
    ]);
    expect(w.store.allTaxEntries()).toEqual([]);
  });
});
