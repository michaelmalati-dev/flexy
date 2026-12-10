// Tax registrations on documents (LED-15, LED-16; documents design, "Tax
// codes" and "Return periods"). A code charges only an authority the entity
// is registered with on the tax date, unless it is self-assessed. Whether its
// tax falls due on the invoice or on payment comes from the registration, and
// a posted document keeps the treatment it used. A return is prepared for a
// registration, and keeps the ID a return of the same scope always had.

import { describe, expect, it } from "vitest";
import { PostingEngine, checkInvariants, trialBalance, type SetupCommand, type TaxRegistration } from "@flexy/ledger";
import { DocumentService, TaxReturnService, type DocumentResult, type MoneyResult, type PreparedReturn } from "../src";
import { A, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, PAPERCO, world } from "./world";

const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const refusals = (r: { status: string; errors?: { code: string; line?: number | undefined; field?: string | undefined; message: string }[] }) =>
  (r.status === "refused" ? r.errors!.map((e) => [e.code, e.line, e.field]) : [r.status]);
const TAX = "acct-2200", PENDING = "acct-2201", OWN_PENDING = "acct-2202", USE = "acct-2210";

/** Texas, with Travis County and the City of Austin under it; a code for Texas and Austin, Texas use tax, and zero-rated. */
async function texasWorld() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  for (const [id, code, name] of [[TAX, "2200", "Sales tax payable"], [PENDING, "2201", "Sales tax not yet due"], [OWN_PENDING, "2202", "Austin tax not yet due"], [USE, "2210", "Use tax payable"]] as const) {
    await run({ type: "account.create", account: { id, code, name, type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  }
  await run({ type: "taxAuthority.create", authority: { code: "TX", name: "Texas Comptroller", level: "state", currency: "USD" } });
  await run({ type: "taxAuthority.create", authority: { code: "TRAVIS", name: "Travis County", level: "county", parent: "TX", currency: "USD" } });
  await run({ type: "taxAuthority.create", authority: { code: "AUSTIN", name: "City of Austin", level: "city", parent: "TRAVIS", currency: "USD" } });
  await run({ type: "taxCode.create", code: "TXAUS", name: "Texas and Austin sales tax", kind: "taxable", components: [
    { id: "tx", name: "Texas", authority: "TX", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }], boxes: { base: "1", tax: "2" } },
    { id: "austin", name: "Austin", authority: "AUSTIN", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.02" }] },
  ] });
  await run({ type: "taxCode.create", code: "TXUSE", name: "Texas use tax", kind: "self_assessed", components: [
    { id: "use", name: "Use tax", authority: "TX", accountId: USE, recoverable: "0", rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
  await run({ type: "taxCode.create", code: "ZERO", name: "Zero-rated", kind: "zero_rated" });
  const register = (r: Partial<TaxRegistration> = {}) => run({ type: "taxRegistration.create", registration: {
    id: "reg-us-tx", entityId: US, authority: "TX", number: "32012345678", validFrom: "2026-12-01", filingFrequency: "monthly", dueOn: "invoice", ...r } });
  return { ...w, run, register, returns: new TaxReturnService(w.docs, w.engine) };
}
type W = Awaited<ReturnType<typeof texasWorld>>;

async function sell(w: W, date: string, amount: string, taxCode = "TXAUS", entityId = US, kind: "invoice" | "credit_note" = "invoice") {
  const d = saved(await w.draft(kind, "sales", { header: { entityId, partyId: ACME, documentDate: date }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: amount, taxCode }] }));
  return w.service.approve(d.documentId, 1, MICHAEL);
}
async function buy(w: W, date: string, amount: string, taxCode: string, entityId = US) {
  const d = saved(await w.draft("invoice", "purchase", { header: { entityId, partyId: PAPERCO, documentDate: date }, lines: [{ accountId: A.supplies, description: "Parts", quantity: "1", unitPrice: amount, taxCode }] }));
  return w.service.approve(d.documentId, 1, MICHAEL);
}
function net(w: W, accountId: string, entity = US): bigint {
  const r = trialBalance(w.store, { entityIds: [entity] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
async function periods(w: W, through: string) {
  const p = await w.returns.periods("reg-us-tx", through);
  if (!Array.isArray(p)) throw new Error(show(p));
  return p;
}
const pay = async (w: W, key: string, documentId: string, date: string, amount: string) => {
  const item = (await w.docs.openItemsFor(documentId))[0]!.item.id;
  return posted(await w.payments.record({
    key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date, currency: "USD", amount,
    via: { accountId: A.cash }, applications: [{ itemId: item, amount }],
  }));
};

describe("a code charges only an authority the entity is registered with on the tax date (LED-15)", () => {
  it("refuses a sale or a purchase charging it, by line and field, and posts nothing", async () => {
    const w = await texasWorld();
    const sale = await sell(w, "2026-12-03", "1000.00");
    expect(refusals(sale)).toEqual([["TAX_NOT_REGISTERED", 1, "taxCode"], ["TAX_NOT_REGISTERED", 1, "taxCode"]]);
    expect(sale.status === "refused" && sale.errors.map((e) => e.message)).toEqual([
      "US Co isn't registered with Texas Comptroller on 2026-12-03, so Texas and Austin sales tax can't charge its tax",
      "US Co isn't registered with City of Austin on 2026-12-03, so Texas and Austin sales tax can't charge its tax",
    ]);
    expect(refusals(await buy(w, "2026-12-03", "100.00", "TXAUS"))).toEqual([["TAX_NOT_REGISTERED", 1, "taxCode"], ["TAX_NOT_REGISTERED", 1, "taxCode"]]);
    expect([w.store.allJournals(), w.store.allTaxEntries()]).toEqual([[], []]);
  });

  it("charges it from the registration's first day to its last, and Austin's tax under Texas's registration", async () => {
    const w = await texasWorld();
    await w.register({ validFrom: "2026-12-05", validTo: "2026-12-20" });
    expect(refusals(await sell(w, "2026-12-04", "1000.00"))).toEqual([["TAX_NOT_REGISTERED", 1, "taxCode"], ["TAX_NOT_REGISTERED", 1, "taxCode"]]);
    const first = saved(await sell(w, "2026-12-05", "1000.00"));
    expect(w.store.journal(first.record.journalIds[0]!)!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([
      [A.receivables, 108250n], [A.software, -100000n], [TAX, -6250n], [TAX, -2000n],
    ]);
    expect(w.store.allTaxEntries().map((e) => [e.authority, e.tax])).toEqual([["TX", -6250n], ["AUSTIN", -2000n]]);
    saved(await sell(w, "2026-12-20", "100.00"));
    expect(refusals(await sell(w, "2026-12-21", "100.00"))).toEqual([["TAX_NOT_REGISTERED", 1, "taxCode"], ["TAX_NOT_REGISTERED", 1, "taxCode"]]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("needs no registration for self-assessed tax, a zero-rated sale or one out of scope", async () => {
    const w = await texasWorld();
    saved(await buy(w, "2026-12-03", "1000.00", "TXUSE", UK));
    expect(net(w, USE, UK)).toBe(-6250n);
    saved(await sell(w, "2026-12-03", "400.00", "ZERO", UK));
    saved(await sell(w, "2026-12-03", "50.00", "OUT_OF_SCOPE", UK));
    expect(w.store.allTaxEntries().map((e) => [e.entityId, e.kind, e.authority])).toEqual([
      [UK, "self_assessed", "TX"], [UK, "self_assessed", "TX"], [UK, "zero_rated", undefined],
    ]);
  });

  it("refuses a correction that moves a document to a day with no registration, and voids one dated while it was in force", async () => {
    const w = await texasWorld();
    await w.register({ validFrom: "2026-12-05", validTo: "2026-12-20" });
    const inv = saved(await sell(w, "2026-12-10", "1000.00"));
    const v = (await w.docs.loadVersion(inv.documentId, 1))!;
    const moved = await w.service.correct({
      documentId: inv.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { ...v.header, documentDate: "2026-12-22" }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "TXAUS" }],
    });
    expect(refusals(moved)).toEqual([["TAX_NOT_REGISTERED", 1, "taxCode"], ["TAX_NOT_REGISTERED", 1, "taxCode"]]);
    // The registration has since been withdrawn altogether: the void still undoes what the invoice charged.
    await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2026-12-04" } });
    saved(await w.service.void(inv.documentId, 1, MICHAEL));
    expect(net(w, TAX)).toBe(0n);
  });
});

describe("due on payment comes from the registration (LED-15)", () => {
  it("posts the tax to not yet due when the registration says so, and the payment makes it due", async () => {
    const w = await texasWorld();
    await w.register({ dueOn: "payment", notYetDueAccountId: PENDING });
    const inv = saved(await sell(w, "2026-12-03", "1000.00"));
    expect([net(w, PENDING), net(w, TAX)]).toEqual([-8250n, 0n]);
    expect(w.store.allTaxEntries().map((e) => [e.authority, e.notYetDue])).toEqual([["TX", true], ["AUSTIN", true]]);
    await pay(w, "p1", inv.documentId, "2026-12-10", "1082.50");
    expect([net(w, PENDING), net(w, TAX)]).toEqual([0n, -8250n]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("puts a component's tax in its own not-yet-due account, when it names one", async () => {
    const w = await texasWorld();
    await w.register({ dueOn: "payment", notYetDueAccountId: PENDING });
    await w.run({ type: "taxCode.create", code: "TXAUS2", name: "Texas, and Austin in its own account", kind: "taxable", components: [
      { id: "tx", name: "Texas", authority: "TX", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
      { id: "austin", name: "Austin", authority: "AUSTIN", accountId: TAX, notYetDueAccountId: OWN_PENDING, rates: [{ from: "2026-01-01", rate: "0.02" }] },
    ] });
    const inv = saved(await sell(w, "2026-12-03", "1000.00", "TXAUS2"));
    expect([net(w, PENDING), net(w, OWN_PENDING), net(w, TAX)]).toEqual([-6250n, -2000n, 0n]);
    await pay(w, "p1", inv.documentId, "2026-12-10", "541.25");
    expect([net(w, PENDING), net(w, OWN_PENDING), net(w, TAX)]).toEqual([-3125n, -1000n, -4125n]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("keeps each posted document's basis when the basis changes, and takes the new one from its day", async () => {
    const w = await texasWorld();
    await w.register({ dueOn: "payment", notYetDueAccountId: PENDING, validTo: "2026-12-15" });
    const cash = saved(await sell(w, "2026-12-03", "1000.00"));
    // From Dec 16 the business accounts for tax on the invoice: a new registration, and the old one ends the day before.
    await w.register({ id: "reg-us-tx-accrual", validFrom: "2026-12-16", dueOn: "invoice" });
    saved(await sell(w, "2026-12-16", "100.00"));
    expect([net(w, PENDING), net(w, TAX)]).toEqual([-8250n, -825n]);
    // The earlier invoice still waits for its payment, which may come after the change. The account it waits in
    // is fixed, so every account that holds tax waiting stays named by a registration (review of #125, B3).
    const moved = await w.cmd({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { notYetDueAccountId: OWN_PENDING } });
    expect(refusals(moved)).toEqual([["TAX_REGISTRATION_INVALID", undefined, "notYetDueAccountId"]]);
    await pay(w, "p1", cash.documentId, "2026-12-20", "1082.50");
    expect([net(w, PENDING), net(w, OWN_PENDING), net(w, TAX)]).toEqual([0n, 0n, -9075n]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("makes a paid invoice's tax due when a correction finds it waiting, after the basis was fixed by registering again (review of #125, B1)", async () => {
    const w = await texasWorld();
    await w.register({ validFrom: "2026-12-01" });
    const inv = saved(await sell(w, "2026-12-03", "1000.00"));
    await pay(w, "p1", inv.documentId, "2026-12-10", "1082.50");
    // Registered on the invoice basis by mistake: withdrawn, and registered again on payment from the same day.
    await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2026-11-30" } });
    await w.register({ id: "reg-us-tx-cash", validFrom: "2026-12-01", dueOn: "payment", notYetDueAccountId: PENDING });
    const v = (await w.docs.loadVersion(inv.documentId, 1))!;
    saved(await w.service.correct({
      documentId: inv.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: v.header, lines: [{ accountId: A.sales, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "TXAUS" }],
    }));
    // The replacement's tax waits for payment, and the invoice is paid: the payment, applied again, makes it all due.
    expect([net(w, TAX), net(w, PENDING), net(w, A.receivables)]).toEqual([-8250n, 0n, 0n]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("lets a payment make due the tax an invoice left waiting after its city moved out from under the state (review of #125, B2)", async () => {
    const w = await texasWorld();
    await w.register({ dueOn: "payment", notYetDueAccountId: PENDING });
    const inv = saved(await sell(w, "2026-12-03", "1000.00"));
    // Austin turns out to be a home-rule city, which collects its own tax.
    await w.run({ type: "taxAuthority.update", code: "AUSTIN", changes: { parent: null } });
    await pay(w, "p1", inv.documentId, "2026-12-10", "1082.50");
    expect([net(w, PENDING), net(w, TAX)]).toEqual([0n, -8250n]);
    // A new invoice can't charge Austin's tax until the entity registers with Austin.
    expect(refusals(await sell(w, "2026-12-11", "100.00"))).toEqual([["TAX_NOT_REGISTERED", 1, "taxCode"]]);
    expect(checkInvariants(w.store)).toEqual([]);
  });
});

describe("a registration changing while a document posts (review of #125, round 2)", () => {
  it("refuses tax on a day no registration covers when the registration ends between the document's read and the engine's", async () => {
    const w = await texasWorld();
    await w.register();
    let cut = false;
    const gated = new Proxy(w.store, { get: (t, p) => {
      if (p !== "setup") { const v = Reflect.get(t, p); return typeof v === "function" ? v.bind(t) : v; }
      return async () => {
        if (!cut) { cut = true; await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2026-12-02" } }); }
        return t.setup();
      };
    } });
    const service = new DocumentService(w.docs, new PostingEngine(gated));
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-10" },
      lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "TXAUS" }] }));
    const r = await service.approve(d.documentId, 1, MICHAEL);
    expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["TAX_NOT_REGISTERED", "TAX_NOT_REGISTERED"]);
    expect([w.store.allJournals(), w.store.allTaxEntries()]).toEqual([[], []]);
  });
});

describe("which tax needs a registration (review of #125)", () => {
  it("needs none for purchase tax nobody recovers: it is cost, and goes on no return", async () => {
    const w = await texasWorld();
    await w.run({ type: "taxCode.create", code: "HOTEL", name: "Texas hotel tax", kind: "taxable", components: [
      { id: "tx", name: "Texas", authority: "TX", accountId: TAX, recoverable: "0", rates: [{ from: "2026-01-01", rate: "0.06" }] }] });
    await w.run({ type: "taxCode.create", code: "HALF", name: "Texas tax, half recovered", kind: "taxable", components: [
      { id: "tx", name: "Texas", authority: "TX", accountId: TAX, recoverable: "0.5", rates: [{ from: "2026-01-01", rate: "0.06" }] }] });
    saved(await buy(w, "2026-12-03", "100.00", "HOTEL"));
    expect(w.store.allTaxEntries().map((e) => [e.direction, e.authority, e.tax])).toEqual([["purchase", "TX", 0n]]);
    expect(net(w, A.supplies)).toBe(10600n);
    // Recovered in part, it goes on a return: the entity must be registered.
    expect(refusals(await buy(w, "2026-12-03", "100.00", "HALF"))).toEqual([["TAX_NOT_REGISTERED", 1, "taxCode"]]);
    // A sale charging it needs one too.
    expect(refusals(await sell(w, "2026-12-03", "100.00", "HOTEL"))).toEqual([["TAX_NOT_REGISTERED", 1, "taxCode"]]);
  });

  it("says when the registration covering it starts or ended, as for a year added before it began", async () => {
    const w = await texasWorld();
    await w.register({ validFrom: "2026-12-05", validTo: "2026-12-20" });
    const early = await sell(w, "2026-12-04", "1000.00");
    expect(early.status === "refused" && early.errors.map((e) => e.message)).toEqual([
      "US Co isn't registered with Texas Comptroller on 2026-12-04, so Texas and Austin sales tax can't charge its tax; the registration covering it starts on 2026-12-05",
      "US Co isn't registered with City of Austin on 2026-12-04, so Texas and Austin sales tax can't charge its tax; the registration covering it starts on 2026-12-05",
    ]);
    const late = await sell(w, "2026-12-21", "1000.00");
    expect(late.status === "refused" && late.errors[0]!.message)
      .toBe("US Co isn't registered with Texas Comptroller on 2026-12-21, so Texas and Austin sales tax can't charge its tax; the registration covering it ended on 2026-12-20");
  });
});

describe("a return is prepared for a registration (LED-16)", () => {
  it("covers its entity and the authorities it files for, records the registration, and keeps the ID a return of that scope had", async () => {
    const w = await texasWorld();
    await w.register();
    saved(await sell(w, "2026-12-03", "1000.00"));
    const p = await w.returns.prepare({ registrationId: "reg-us-tx", from: "2026-12-01", to: "2026-12-31" });
    if (p.status !== "prepared") throw new Error(show(p));
    expect([p.request, p.amountDue, p.problems]).toEqual([
      { registrationId: "reg-us-tx", entityId: US, authorities: ["TX", "AUSTIN", "TRAVIS"], from: "2026-12-01", to: "2026-12-31" }, 8250n, [],
    ]);
    // Named by its entity and authorities instead, it is the same return.
    const named = await w.returns.prepare({ entityId: US, authorities: ["TX", "AUSTIN", "TRAVIS"], from: "2026-12-01", to: "2026-12-31" });
    expect(named.status === "prepared" && named.id).toBe(p.id);
    const filed = await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2027-01-20", reference: "TX-2026-12" });
    expect(filed.status === "filed" && filed.taxReturn.registrationId).toBe("reg-us-tx");
    expect(w.store.taxReturn(p.id)!.registrationId).toBe("reg-us-tx");
    expect(refusals(await w.returns.file({ prepared: named as PreparedReturn, principalId: MICHAEL, filedOn: "2027-01-20" }))).toEqual([["TAX_RETURN_FILED", undefined, "prepared"]]);
  });

  it("leaves an authority with a registration of its own to its own return", async () => {
    const w = await texasWorld();
    await w.register();
    await w.register({ id: "reg-us-austin", authority: "AUSTIN", number: "A-1" });
    saved(await sell(w, "2026-12-03", "1000.00"));
    const tx = await w.returns.prepare({ registrationId: "reg-us-tx", from: "2026-12-01", to: "2026-12-31" });
    const austin = await w.returns.prepare({ registrationId: "reg-us-austin", from: "2026-12-01", to: "2026-12-31" });
    if (tx.status !== "prepared" || austin.status !== "prepared") throw new Error(show([tx, austin]));
    expect([tx.request.authorities, tx.amountDue, austin.request.authorities, austin.amountDue]).toEqual([["TX", "TRAVIS"], 6250n, ["AUSTIN"], 2000n]);
  });

  it("reports zero-rated sales from the day the registration starts, earlier ones in its first return as adjustments", async () => {
    const w = await texasWorld();
    await w.register({ validFrom: "2026-12-05" });
    saved(await sell(w, "2026-12-03", "400.00", "ZERO"));
    saved(await sell(w, "2026-12-06", "100.00", "ZERO"));
    saved(await sell(w, "2026-12-12", "50.00", "ZERO"));
    const p = await w.returns.prepare({ registrationId: "reg-us-tx", from: "2026-12-10", to: "2026-12-31" });
    if (p.status !== "prepared") throw new Error(show(p));
    expect([p.figures["sales.base.zero_rated"], p.reported.map((l) => [l.entry.taxDate, l.adjustmentFor])]).toEqual(["15000", [["2026-12-06", "2026-12-06"], ["2026-12-12", undefined]]]);
    // Named by its authorities, with no registration to say when they began, the return guesses from the period it covers.
    const named = await w.returns.prepare({ entityId: US, authorities: p.request.authorities, from: "2026-12-10", to: "2026-12-31" });
    expect(named.status === "prepared" && named.figures["sales.base.zero_rated"]).toBe("5000");
  });

  it("refuses a period that starts before the registration, one that was withdrawn, or another entity's or authorities named with it", async () => {
    const w = await texasWorld();
    await w.register({ validFrom: "2026-12-05" });
    const codesOf = async (req: Parameters<W["returns"]["prepare"]>[0]) => refusals(await w.returns.prepare(req)).map((x) => (x as unknown[])[0]);
    expect(await codesOf({ registrationId: "reg-us-tx", from: "2026-12-01", to: "2026-12-31" })).toEqual(["TAX_RETURN_INVALID"]);
    expect(await codesOf({ registrationId: "nope", from: "2026-12-05", to: "2026-12-31" })).toEqual(["TAX_RETURN_INVALID"]);
    expect(await codesOf({ registrationId: "reg-us-tx", entityId: UK, from: "2026-12-05", to: "2026-12-31" })).toEqual(["TAX_RETURN_INVALID"]);
    expect(await codesOf({ registrationId: "reg-us-tx", authorities: ["TX"], from: "2026-12-05", to: "2026-12-31" })).toEqual(["TAX_RETURN_INVALID"]);
    expect(await codesOf({ from: "2026-12-05", to: "2026-12-31" })).toEqual(["TAX_RETURN_INVALID"]);
    // It ends on its last day (review of #125).
    await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2026-12-20" } });
    expect(refusals(await w.returns.prepare({ registrationId: "reg-us-tx", from: "2026-12-05", to: "2026-12-31" }))).toEqual([["TAX_RETURN_INVALID", undefined, "to"]]);
    expect((await w.returns.prepare({ registrationId: "reg-us-tx", from: "2026-12-05", to: "2026-12-20" })).status).toBe("prepared");
    // Named by entity and authorities, only for authorities the entity holds or held a registration covering (review of #125).
    expect(refusals(await w.returns.prepare({ entityId: UK, authorities: ["TX"], from: "2026-12-05", to: "2026-12-20" }))).toEqual([["TAX_RETURN_INVALID", undefined, "authorities"]]);
    expect((await w.returns.prepare({ entityId: US, authorities: ["AUSTIN"], from: "2026-12-05", to: "2026-12-20" })).status).toBe("prepared");
    await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2026-12-04" } });
    expect(await codesOf({ registrationId: "reg-us-tx", from: "2026-12-05", to: "2026-12-31" })).toEqual(["TAX_RETURN_INVALID"]);
  });

  it("refuses a filing that names another entity's registration, or one that doesn't cover the return's authorities", async () => {
    const w = await texasWorld();
    await w.register();
    await w.register({ id: "reg-uk-tx", entityId: UK });
    let n = 0;
    const raw = (registrationId: string, authorities: string[], from = "2026-12-01", to = "2026-12-31") => w.engine.submit({
      mode: "post", key: `raw-${n}`, principalId: MICHAEL, source: { type: "tax.return.file" }, journals: [],
      taxReturn: { action: "file", taxReturn: { id: `00000000-0000-8000-8000-00000000040${n++}`, entityId: US, registrationId, authorities, from, to,
        status: "filed", entryIds: [], amountDue: 0n, figures: {}, filedBy: MICHAEL, filedOn: "2027-01-20" } },
    });
    expect(refusals(await raw("reg-uk-tx", ["TX"])).map((x) => (x as unknown[])[0])).toEqual(["TAX_RETURN_INVALID"]);
    expect(refusals(await raw("reg-us-tx", ["HMRC"])).map((x) => (x as unknown[])[0])).toEqual(["TAX_RETURN_INVALID"]);
    expect(refusals(await raw("nope", ["TX"])).map((x) => (x as unknown[])[0])).toEqual(["TAX_RETURN_INVALID"]);
    // Nor a period outside the registration's days (review of #125).
    expect(refusals(await raw("reg-us-tx", ["TX", "AUSTIN"], "2026-11-01", "2026-11-30")).map((x) => (x as unknown[])[0])).toEqual(["TAX_RETURN_INVALID"]);
    await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2026-12-20" } });
    expect(refusals(await raw("reg-us-tx", ["TX", "AUSTIN"])).map((x) => (x as unknown[])[0])).toEqual(["TAX_RETURN_INVALID"]);
    expect(refusals(await raw("reg-us-tx", ["TX", "AUSTIN"], "2026-12-01", "2026-12-20"))).toEqual(["posted"]);
  });

  it("lists the registration's return periods by its filing frequency, each open, filed or paid", async () => {
    const w = await texasWorld();
    await w.register({ validFrom: "2026-11-15", filingFrequency: "quarterly" });
    expect(await periods(w, "2027-07-01")).toEqual([
      { from: "2026-11-15", to: "2026-12-31", status: "open" },
      { from: "2027-01-01", to: "2027-03-31", status: "open" },
      { from: "2027-04-01", to: "2027-06-30", status: "open" },
      { from: "2027-07-01", to: "2027-09-30", status: "open" },
    ]);
    saved(await sell(w, "2026-12-03", "1000.00"));
    const p = await w.returns.prepare({ registrationId: "reg-us-tx", from: "2026-11-15", to: "2026-12-31" });
    if (p.status !== "prepared") throw new Error(show(p));
    expect((await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2027-01-20" })).status).toBe("filed");
    expect(await periods(w, "2027-01-01")).toEqual([
      { from: "2026-11-15", to: "2026-12-31", status: "filed", returnIds: [p.id] },
      { from: "2027-01-01", to: "2027-03-31", status: "open" },
    ]);
    expect((await w.returns.remit({ key: "remit", principalId: MICHAEL, returnId: p.id, date: "2026-12-31", viaAccountId: A.cash })).status).toBe("posted");
    expect(await periods(w, "2026-12-31")).toEqual([{ from: "2026-11-15", to: "2026-12-31", status: "paid", returnIds: [p.id] }]);
    // Monthly, half-yearly and yearly, and ended: the last period stops on its last day.
    await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { filingFrequency: "monthly", validTo: "2027-02-10" } });
    expect((await periods(w, "2027-12-31")).map((x) => [x.from, x.to])).toEqual([
      ["2026-11-15", "2026-11-30"], ["2026-12-01", "2026-12-31"], ["2027-01-01", "2027-01-31"], ["2027-02-01", "2027-02-10"],
    ]);
    await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { filingFrequency: "semiannual", validTo: null } });
    expect((await periods(w, "2027-07-01")).map((x) => [x.from, x.to])).toEqual([["2026-11-15", "2026-12-31"], ["2027-01-01", "2027-06-30"], ["2027-07-01", "2027-12-31"]]);
    await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { filingFrequency: "annual" } });
    expect((await periods(w, "2027-07-01")).map((x) => [x.from, x.to])).toEqual([["2026-11-15", "2026-12-31"], ["2027-01-01", "2027-12-31"]]);
  });

  it("counts a period filed by any return of its entity for the registration's authority that spans it, whatever its scope (review of #125)", async () => {
    const w = await texasWorld();
    await w.register({ validFrom: "2026-11-01" });
    await w.register({ id: "reg-us-austin", authority: "AUSTIN", number: "A-1", validFrom: "2026-11-01" });
    saved(await sell(w, "2026-12-03", "1000.00"));
    // Texas and Austin together, the old way, for two months; then January's Texas return, part filed.
    const both = await w.returns.prepare({ entityId: US, authorities: ["TX", "TRAVIS", "AUSTIN"], from: "2026-11-01", to: "2026-12-31" });
    if (both.status !== "prepared") throw new Error(show(both));
    expect((await w.returns.file({ prepared: both, principalId: MICHAEL, filedOn: "2027-01-20" })).status).toBe("filed");
    const part = await w.returns.prepare({ registrationId: "reg-us-tx", from: "2027-01-01", to: "2027-01-15" });
    if (part.status !== "prepared") throw new Error(show(part));
    expect((await w.returns.file({ prepared: part, principalId: MICHAEL, filedOn: "2027-01-20" })).status).toBe("filed");
    expect(await periods(w, "2027-01-31")).toEqual([
      { from: "2026-11-01", to: "2026-11-30", status: "filed", returnIds: [both.id] },
      { from: "2026-12-01", to: "2026-12-31", status: "filed", returnIds: [both.id] },
      { from: "2027-01-01", to: "2027-01-31", status: "open", returnIds: [part.id] },
    ]);
    expect(await w.returns.periods("reg-us-austin", "2026-12-31")).toEqual([
      { from: "2026-11-01", to: "2026-11-30", status: "filed", returnIds: [both.id] },
      { from: "2026-12-01", to: "2026-12-31", status: "filed", returnIds: [both.id] },
    ]);
  });
});
