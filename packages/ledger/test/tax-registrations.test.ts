// Tax authorities and registrations in the ledger (LED-15, LED-16, CTL-6;
// documents design, "Tax codes"): dated setup kept by audited commands. A
// code names authorities that exist and leaves the tax basis to the
// registration, and the engine refuses tax for an authority the entity
// holds no registration with.

import { describe, expect, it } from "vitest";
import {
  CommandEngine, PostingEngine, authoritiesFiledBy, registrationFor, reversalDraft, verifyAuditChains,
  type CommandResult, type PostingRequest, type PostingResult, type SetupCommand, type TaxEntryDraft, type TaxRegistration,
} from "../src";
import { A, BOT, CLERK, MICHAEL, UK, US, journal, line, post, setup } from "./fixtures";

const TAX = "acct-2200", PENDING = "acct-2201";

function world() {
  const { store, engine } = setup();
  const liability = (id: string, code: string, name: string) =>
    ({ id, code, name, type: "liability" as const, statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1 });
  store.addAccount(liability(TAX, "2200", "Sales tax payable")).addAccount(liability(PENDING, "2201", "Sales tax not yet due"));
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
const texas = { code: "TX", name: "Texas Comptroller", level: "state", currency: "USD" } as const;
const registration = (extra: Partial<TaxRegistration> = {}): SetupCommand => ({
  type: "taxRegistration.create",
  registration: { id: "reg-us-tx", entityId: US, authority: "TX", number: "32012345678", validFrom: "2026-01-01", filingFrequency: "monthly", dueOn: "invoice", ...extra },
});

/** Texas, with Travis County under it and the City of Austin under that. */
async function texasAndBelow(w: W) {
  await w.must({ type: "taxAuthority.create", authority: texas });
  await w.must({ type: "taxAuthority.create", authority: { code: "TRAVIS", name: "Travis County", level: "county", parent: "TX", currency: "USD" } });
  await w.must({ type: "taxAuthority.create", authority: { code: "AUSTIN", name: "City of Austin", level: "city", parent: "TRAVIS", currency: "USD" } });
}

describe("tax authorities are audited setup (LED-15, CTL-6)", () => {
  it("keeps a state above its county and city, each with the currency its tax is owed in", async () => {
    const w = world();
    await texasAndBelow(w);
    expect(w.store.taxAuthority("AUSTIN")).toEqual({ code: "AUSTIN", name: "City of Austin", level: "city", parent: "TRAVIS", currency: "USD", version: 1 });
    expect(w.store.taxAuthorities().map((a) => a.code).filter((c) => ["AUSTIN", "TRAVIS", "TX"].includes(c))).toEqual(["AUSTIN", "TRAVIS", "TX"]);
    // A change is a new version, with what it was and what it became in the audit log.
    await w.must({ type: "taxAuthority.update", code: "TX", changes: { name: "Texas", level: "state" } });
    expect(w.store.taxAuthority("TX")).toEqual({ ...texas, name: "Texas", version: 2 });
    const audit = w.store.allAuditEntries().filter((e) => e.command.startsWith("taxAuthority."));
    expect(audit.map((e) => [e.command, e.targetType, e.targetId])).toEqual([
      ["taxAuthority.create", "taxAuthority", "TX"], ["taxAuthority.create", "taxAuthority", "TRAVIS"], ["taxAuthority.create", "taxAuthority", "AUSTIN"],
      ["taxAuthority.update", "taxAuthority", "TX"],
    ]);
    expect([audit[3]!.oldValue, audit[3]!.newValue]).toEqual([{ name: "Texas Comptroller", level: "state" }, { name: "Texas", level: "state" }]);
    expect(verifyAuditChains(w.store.allAuditEntries(), w.store.auditChainHeads()).problems).toEqual([]);
  });

  it("refuses an authority that is a duplicate, unnamed, unplaced or of an unknown currency, and one made by anyone without the role", async () => {
    const w = world();
    await w.must({ type: "taxAuthority.create", authority: texas });
    const create = (a: object, principalId = MICHAEL) => w.run({ type: "taxAuthority.create", authority: { ...texas, code: "OK", ...a } as never }, principalId);
    expect(codes(await create({ code: "TX" }))).toEqual(["TAX_AUTHORITY_EXISTS"]);
    expect(codes(await create({ code: "" }))).toEqual(["TAX_AUTHORITY_INVALID"]);
    expect(codes(await create({ code: "TWO\nLINES" }))).toEqual(["TAX_AUTHORITY_INVALID"]);
    expect(codes(await create({ name: "  " }))).toEqual(["TAX_AUTHORITY_INVALID"]);
    expect(codes(await create({ level: "province" }))).toEqual(["TAX_AUTHORITY_INVALID"]);
    expect(codes(await create({ level: undefined }))).toEqual(["TAX_AUTHORITY_INVALID"]);
    expect(codes(await create({ currency: "XYZ" }))).toEqual(["CURRENCY_UNKNOWN"]);
    expect(codes(await create({ currency: undefined }))).toEqual(["TAX_AUTHORITY_INVALID"]);
    expect(codes(await create({ parent: "NOPE" }))).toEqual(["TAX_AUTHORITY_UNKNOWN"]);
    expect(codes(await create({ parent: "OK" }))).toEqual(["TAX_AUTHORITY_INVALID"]);
    expect(codes(await create({}, CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await create({}, BOT))).toEqual(["AI_PROPOSE_ONLY"]);
    expect(w.store.taxAuthority("OK")).toBeUndefined();
  });

  it("refuses a parent that would put an authority under itself, and a change of currency once one is set", async () => {
    const w = world();
    await texasAndBelow(w);
    expect(codes(await w.run({ type: "taxAuthority.update", code: "TX", changes: { parent: "AUSTIN" } }))).toEqual(["TAX_AUTHORITY_INVALID"]);
    expect(codes(await w.run({ type: "taxAuthority.update", code: "TX", changes: { currency: "GBP" } }))).toEqual(["TAX_AUTHORITY_INVALID"]);
    expect(codes(await w.run({ type: "taxAuthority.update", code: "NOPE", changes: { name: "x" } }))).toEqual(["TAX_AUTHORITY_UNKNOWN"]);
    // Austin moved straight under Texas, and then out from under anyone.
    await w.must({ type: "taxAuthority.update", code: "AUSTIN", changes: { parent: "TX" } });
    expect(w.store.taxAuthority("AUSTIN")!.parent).toBe("TX");
    await w.must({ type: "taxAuthority.update", code: "AUSTIN", changes: { parent: undefined } });
    expect(w.store.taxAuthority("AUSTIN")).toEqual({ code: "AUSTIN", name: "City of Austin", level: "city", currency: "USD", version: 3 });
    // An authority carried over from before authorities were records has no currency yet: it may be given one, once.
    w.store.addTaxAuthority({ code: "OLD", name: "OLD", version: 1 });
    await w.must({ type: "taxAuthority.update", code: "OLD", changes: { currency: "USD", level: "state" } });
    expect(w.store.taxAuthority("OLD")).toEqual({ code: "OLD", name: "OLD", currency: "USD", level: "state", version: 2 });
    expect(codes(await w.run({ type: "taxAuthority.update", code: "OLD", changes: { currency: "EUR" } }))).toEqual(["TAX_AUTHORITY_INVALID"]);
  });
});

describe("tax registrations are dated setup: one in force per entity and authority on any day (LED-15, CTL-6)", () => {
  it("keeps an entity's registration with its number, dates, filing frequency and basis, audited", async () => {
    const w = world();
    await texasAndBelow(w);
    await w.must(registration());
    expect(w.store.taxRegistration("reg-us-tx")).toEqual({
      id: "reg-us-tx", entityId: US, authority: "TX", number: "32012345678", validFrom: "2026-01-01", filingFrequency: "monthly", dueOn: "invoice", version: 1,
    });
    // The same authority for another entity is another registration.
    await w.must(registration({ id: "reg-uk-tx", entityId: UK, number: undefined, filingFrequency: "quarterly" }));
    expect(w.store.taxRegistrations(US).map((r) => r.id)).toEqual(["reg-us-tx"]);
    // Ended on Dec 31, and registered again on payment from Jan 1.
    await w.must({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2026-12-31" } });
    await w.must(registration({ id: "reg-us-tx-2027", validFrom: "2027-01-01", dueOn: "payment", notYetDueAccountId: PENDING }));
    expect(w.store.taxRegistrations(US).map((r) => [r.id, r.validFrom, r.validTo, r.dueOn, r.version])).toEqual([
      ["reg-us-tx", "2026-01-01", "2026-12-31", "invoice", 2], ["reg-us-tx-2027", "2027-01-01", undefined, "payment", 1],
    ]);
    const audit = w.store.allAuditEntries().filter((e) => e.command.startsWith("taxRegistration."));
    expect(audit.map((e) => [e.command, e.targetId])).toEqual([
      ["taxRegistration.create", "reg-us-tx"], ["taxRegistration.create", "reg-uk-tx"], ["taxRegistration.update", "reg-us-tx"], ["taxRegistration.create", "reg-us-tx-2027"],
    ]);
    expect([audit[2]!.oldValue, audit[2]!.newValue]).toEqual([{ validTo: null }, { validTo: "2026-12-31" }]);
    expect(verifyAuditChains(w.store.allAuditEntries(), w.store.auditChainHeads()).problems).toEqual([]);
  });

  it("refuses a registration that overlaps another of the same entity and authority, or isn't whole", async () => {
    const w = world();
    await texasAndBelow(w);
    await w.must(registration({ validTo: "2026-12-31" }));
    expect(codes(await w.run(registration({ id: "r2", validFrom: "2026-06-01" })))).toEqual(["TAX_REGISTRATION_OVERLAP"]);
    expect(codes(await w.run(registration({ id: "r2", validFrom: "2025-01-01", validTo: "2026-01-01" })))).toEqual(["TAX_REGISTRATION_OVERLAP"]);
    expect(codes(await w.run(registration({ id: "reg-us-tx", validFrom: "2027-01-01" })))).toEqual(["TAX_REGISTRATION_EXISTS"]);
    expect(codes(await w.run(registration({ id: "r2", entityId: "entity-nope", validFrom: "2027-01-01" })))).toEqual(["ENTITY_UNKNOWN"]);
    expect(codes(await w.run(registration({ id: "r2", authority: "NOPE", validFrom: "2027-01-01" })))).toEqual(["TAX_AUTHORITY_UNKNOWN"]);
    for (const bad of [
      { validFrom: "2027-02-30" }, { validFrom: "2027-01-01", validTo: "2026-12-30" }, { validFrom: "2027-01-01", filingFrequency: "weekly" },
      { validFrom: "2027-01-01", filingFrequency: undefined }, { validFrom: "2027-01-01", dueOn: "later" }, { validFrom: "2027-01-01", number: " " },
      // Due on payment needs an account for the tax to wait in: its own, not a control account.
      { validFrom: "2027-01-01", dueOn: "payment" }, { validFrom: "2027-01-01", dueOn: "payment", notYetDueAccountId: A.receivables },
      { validFrom: "2027-01-01", dueOn: "payment", notYetDueAccountId: "acct-nope" },
      { validFrom: "2027-01-01", dueOn: "invoice", notYetDueAccountId: PENDING },
    ]) expect([bad, codes(await w.run(registration({ id: "r2", ...bad } as never)))]).toEqual([bad, ["TAX_REGISTRATION_INVALID"]]);
    expect(codes(await w.run(registration({ id: "r2", validFrom: "2027-01-01" }), CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect(w.store.taxRegistrations(US)).toHaveLength(1);
  });

  it("keeps its entity, authority and basis fixed: a change of basis is a new registration, after it ends or is withdrawn", async () => {
    const w = world();
    await texasAndBelow(w);
    await w.must(registration());
    const update = (changes: object) => w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: changes as never });
    for (const fixed of [{ dueOn: "payment" }, { entityId: UK }, { authority: "AUSTIN" }, { id: "x" }, { version: 9 }]) {
      expect([fixed, codes(await update(fixed))]).toEqual([fixed, ["TAX_REGISTRATION_INVALID"]]);
    }
    expect(codes(await w.run({ type: "taxRegistration.update", registrationId: "nope", changes: { number: "1" } }))).toEqual(["TAX_REGISTRATION_UNKNOWN"]);
    expect(codes(await update({ validTo: "2025-12-30" }))).toEqual(["TAX_REGISTRATION_INVALID"]);
    // Its number and frequency change; so do its dates, while no other registration overlaps them.
    await w.must({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { number: "32099999999", filingFrequency: "quarterly", validFrom: "2025-07-01" } });
    expect(w.store.taxRegistration("reg-us-tx")).toMatchObject({ number: "32099999999", filingFrequency: "quarterly", validFrom: "2025-07-01", version: 2 });
    // Typed on the invoice basis by mistake: withdrawn (it ends the day before it starts), and made again on payment.
    await w.must({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2025-06-30" } });
    await w.must(registration({ id: "reg-us-tx-cash", validFrom: "2025-07-01", dueOn: "payment", notYetDueAccountId: PENDING }));
    // The withdrawn one can't come back over it.
    expect(codes(await update({ validTo: null }))).toEqual(["TAX_REGISTRATION_OVERLAP"]);
    expect(registrationFor(w.store, US, "TX", "2025-07-01")?.id).toBe("reg-us-tx-cash");
    // Nor does the account its tax waits in: tax already waiting moves out of that account when paid, and revaluation
    // leaves alone only accounts a registration names, so another account is another registration (review of #125, B3).
    const moved = await w.run({ type: "taxRegistration.update", registrationId: "reg-us-tx-cash", changes: { notYetDueAccountId: TAX } });
    expect(moved.status === "refused" && moved.errors.map((e) => [e.code, e.field])).toEqual([["TAX_REGISTRATION_INVALID", "notYetDueAccountId"]]);
    expect(w.store.taxRegistration("reg-us-tx-cash")!.notYetDueAccountId).toBe(PENDING);
  });
});

describe("which registration covers an authority (LED-15, LED-16)", () => {
  it("is the entity's own, else its registration with the nearest authority above, on the day", async () => {
    const w = world();
    await texasAndBelow(w);
    await w.must(registration({ validFrom: "2026-01-01" }));
    expect(registrationFor(w.store, US, "AUSTIN", "2026-12-03")?.id).toBe("reg-us-tx");
    expect(registrationFor(w.store, US, "AUSTIN", "2025-12-31")).toBeUndefined();
    expect(registrationFor(w.store, UK, "AUSTIN", "2026-12-03")).toBeUndefined();
    // Texas's return files for the county and the city under it.
    const tx = w.store.taxRegistration("reg-us-tx")!;
    expect(authoritiesFiledBy(w.store, tx, "2026-12-01", "2026-12-31")).toEqual(["TX", "AUSTIN", "TRAVIS"]);
    // Austin registers on its own from Dec 15 (a home-rule city): from then its tax is under its own registration,
    // and it files its own return; the county stays on Texas's.
    await w.must(registration({ id: "reg-us-austin", authority: "AUSTIN", validFrom: "2026-12-15", number: "A-1" }));
    expect(registrationFor(w.store, US, "AUSTIN", "2026-12-14")?.id).toBe("reg-us-tx");
    expect(registrationFor(w.store, US, "AUSTIN", "2026-12-15")?.id).toBe("reg-us-austin");
    expect(authoritiesFiledBy(w.store, tx, "2026-12-01", "2026-12-31")).toEqual(["TX", "TRAVIS"]);
    expect(authoritiesFiledBy(w.store, tx, "2026-11-01", "2026-11-30")).toEqual(["TX", "AUSTIN", "TRAVIS"]);
  });
});

describe("a tax code and its authorities (LED-15)", () => {
  it("names only authorities that exist, and leaves due on payment to the registration", async () => {
    const w = world();
    await texasAndBelow(w);
    const code = (component: object): SetupCommand => ({ type: "taxCode.create", code: "TX8", name: "Texas sales tax", kind: "taxable", components: [
      { id: "tx", name: "Texas", authority: "TX", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }], ...component } as never] });
    expect(codes(await w.run(code({ authority: "Texas" })))).toEqual(["TAX_AUTHORITY_UNKNOWN"]);
    expect(codes(await w.run(code({ dueOn: "payment", notYetDueAccountId: PENDING })))).toEqual(["TAX_CODE_INVALID"]);
    expect(codes(await w.run(code({ notYetDueAccountId: TAX })))).toEqual(["TAX_CODE_INVALID"]);
    expect(codes(await w.run(code({ notYetDueAccountId: A.receivables })))).toEqual(["TAX_CODE_INVALID"]);
    expect(w.store.taxCode("TX8")).toBeUndefined();
    // Its own not-yet-due account, for when a registration has its tax fall due on payment.
    await w.must(code({ notYetDueAccountId: PENDING }));
    expect(w.store.taxCode("TX8")!.components[0]).toEqual({ id: "tx", name: "Texas", authority: "TX", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }], notYetDueAccountId: PENDING });
  });
});

describe("the engine refuses tax for an authority the entity holds no registration with (LED-15)", () => {
  async function taxed(w: W) {
    await texasAndBelow(w);
    await w.must({ type: "taxCode.create", code: "TX8", name: "Texas sales tax", kind: "taxable", components: [
      { id: "austin", name: "Austin", authority: "AUSTIN", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
  }
  /** A sale of 160.00 with 10.00 of Austin's tax, posted with its tax entry by hand. */
  const sale = (key: string, extra: Partial<TaxEntryDraft> = {}, entityId = US) => post(key, [journal([line(A.cash, 1000n), line(TAX, -1000n, { taxCode: "TX8" })], { entityId })], {
    taxEntries: [{ id: `tax-${key}`, entityId, taxCode: "TX8", componentId: "austin", authority: "AUSTIN", direction: "sales", kind: "taxable", rate: "0.0625",
      currency: entityId === US ? "USD" : "GBP", base: -16000n, tax: -1000n, taxDate: "2026-12-03", journal: 0, lineNo: 2, ...extra }],
  });

  it("refuses it by the entry, its journal and line, unless the entity is registered with the authority or one above it", async () => {
    const w = world();
    await taxed(w);
    const refused = await w.engine.submit(sale("none"));
    expect(refused.status === "refused" && refused.errors).toEqual([{
      code: "TAX_NOT_REGISTERED", message: "The entity isn't registered with City of Austin on 2026-12-03, so it can't charge or recover its tax", field: "taxEntries.0", journal: 0, line: 2,
    }]);
    expect(w.store.allTaxEntries()).toEqual([]);
    // Registered with Texas, whose registration covers Austin.
    await w.must(registration());
    expect(codes(await w.engine.submit(sale("tx")))).toEqual(["posted"]);
    // Self-assessed tax needs no registration: the buyer owes it.
    expect(codes(await w.engine.submit(sale("use", { direction: "self_assessed_output", kind: "self_assessed" }, UK)))).toEqual(["posted"]);
    expect(codes(await w.engine.submit(sale("uk", {}, UK)))).toEqual(["TAX_NOT_REGISTERED"]);
  });

  it("needs the registration in force on the tax date, and lets an entry that undoes a stored one through after it was withdrawn", async () => {
    const w = world();
    await taxed(w);
    await w.must(registration({ validFrom: "2026-12-05" }));
    // Registered from Dec 5 only: a charge on Dec 3 is refused, as the documents refuse it (review of #125, round 2).
    expect(codes(await w.engine.submit(sale("early")))).toEqual(["TAX_NOT_REGISTERED"]);
    await w.must({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validFrom: "2026-01-01" } });
    const first = await w.engine.submit(sale("tx"));
    if (first.status !== "posted") throw new Error(JSON.stringify(first));
    // Withdrawn once a document had used it: charging under it again is refused. Tax a payment makes due later is a
    // move of what the document left waiting (below); undoing what was charged passes.
    await w.must({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2025-12-31" } });
    expect(codes(await w.engine.submit(sale("again", { id: "tax-again" })))).toEqual(["TAX_NOT_REGISTERED"]);
    const original = w.store.journal(first.journalIds[0]!)!;
    const undo = await w.engine.submit(post("undo", [reversalDraft(original)], {
      taxEntries: [{ id: "tax-undo", entityId: US, taxCode: "TX8", componentId: "austin", authority: "AUSTIN", direction: "sales", kind: "taxable", rate: "0.0625",
        currency: "USD", base: 16000n, tax: 1000n, taxDate: "2026-12-03", journal: 0, lineNo: 2, reverses: ["tax-tx"] }],
    }));
    expect(codes(undo)).toEqual(["posted"]);
  });

  it("lets through tax a document's stored entries left waiting as it moves, no more than waits, and nothing else (review of #125, B2)", async () => {
    const w = world();
    await taxed(w);
    await w.must(registration());
    const austin = { entityId: US, taxCode: "TX8", componentId: "austin", authority: "AUSTIN", direction: "sales", kind: "taxable", rate: "0.0625", currency: "USD", journal: 0 } as const;
    const charge = (key: string) => post(key, [journal([line(A.cash, 1000n), line(PENDING, -1000n, { taxCode: "TX8" })])], {
      taxEntries: [{ ...austin, id: `tax-${key}`, documentId: "doc-1", base: -16000n, tax: -1000n, taxDate: "2026-12-03", notYetDue: true, lineNo: 2 }] });
    expect(codes(await w.engine.submit(charge("charge")))).toEqual(["posted"]);
    // Austin moves out from under Texas: the entity holds no registration covering it now.
    await w.must({ type: "taxAuthority.update", code: "AUSTIN", changes: { parent: undefined } });
    // A payment's move takes `out` out of not-yet-due and makes `due` due; a write-off's makes none due.
    const move = (key: string, documentId: string, out: bigint, due: bigint) => {
      const lines = [...(out ? [line(PENDING, out, { taxCode: "TX8" })] : []), ...(due ? [line(TAX, due, { taxCode: "TX8" })] : []), ...(out + due ? [line(A.cash, -(out + due))] : [])];
      return post(key, [journal(lines, { effectiveDate: "2026-12-10" })], { taxEntries: [
        ...(out ? [{ ...austin, id: `tax-${key}-pending`, documentId, base: 16000n * out / 1000n, tax: out, taxDate: "2026-12-10", notYetDue: true, lineNo: 1 }] : []),
        ...(due ? [{ ...austin, id: `tax-${key}-due`, documentId, base: 16000n * due / 1000n, tax: due, taxDate: "2026-12-10", lineNo: out ? 2 : 1, baseGroup: `due:${documentId}:TX8:${key}` }] : []),
      ] });
    };
    const refused = async (r: PostingRequest) => codes(await w.engine.submit(r)).every((c) => c === "TAX_NOT_REGISTERED");
    // Another document's tax, more than waits, a "due" side larger than what leaves (or with nothing leaving), or a move that adds to what waits.
    expect(await refused(move("other", "doc-2", 1000n, -1000n))).toBe(true);
    expect(await refused(move("more", "doc-1", 2000n, -2000n))).toBe(true);
    expect(await refused(move("hundredfold", "doc-1", 1000n, -100000n))).toBe(true);
    expect(await refused(move("due-only", "doc-1", 0n, -1000n))).toBe(true);
    expect(await refused(move("wrong-way", "doc-1", -1000n, 1000n))).toBe(true);
    // A part paid, then the rest written off: each no more than waits.
    expect(codes(await w.engine.submit(move("paid", "doc-1", 600n, -600n)))).toEqual(["posted"]);
    expect(codes(await w.engine.submit(move("written-off", "doc-1", 400n, 0n)))).toEqual(["posted"]);
    // Nothing waits now: another move, or a new charge on the document, is refused.
    expect(await refused(move("again", "doc-1", 100n, -100n))).toBe(true);
    expect(codes(await w.engine.submit(charge("recharge")))).toEqual(["TAX_NOT_REGISTERED"]);
  });

  it("needs no registration for purchase tax nobody recovers (review of #125)", async () => {
    const w = world();
    await taxed(w);
    // Hotel tax on a trip: all of it joins the cost, none is on the tax account.
    const cost = await w.engine.submit(post("hotel", [journal([line(A.supplies, 1060n), line(A.cash, -1060n)])], {
      taxEntries: [{ id: "tax-hotel", entityId: US, taxCode: "TX8", componentId: "austin", authority: "AUSTIN", direction: "purchase", kind: "taxable", rate: "0.06",
        currency: "USD", base: 1000n, tax: 0n, nonRecoverable: 60n, taxDate: "2026-12-03" }] }));
    expect(codes(cost)).toEqual(["posted"]);
    expect(codes(await w.engine.submit(sale("recovered", { direction: "purchase", base: 16000n, tax: 1000n })))).toEqual(["TAX_NOT_REGISTERED"]);
  });

  it("checks again under the commit's locks that the registration a charge relied on still stands (review of #125)", async () => {
    const w = world();
    await taxed(w);
    await w.must(registration());
    // Between validation and commit, the registration is cut short to the day before the sale.
    let cut = false;
    const gated = new Proxy(w.store, { get: (t, p) => {
      if (p !== "commit") { const v = Reflect.get(t, p); return typeof v === "function" ? v.bind(t) : v; }
      return async (plan: never, work: never) => {
        if (!cut) { cut = true; await w.must({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: "2026-12-02" } }); }
        return t.commit(plan, work);
      };
    } });
    const raced = await new PostingEngine(gated).submit(sale("raced"));
    expect(raced.status === "refused" && raced.errors.map((e) => [e.code, e.field, e.message])).toEqual([
      ["TAX_NOT_REGISTERED", "taxEntries.0", "The entity isn't registered with City of Austin on 2026-12-03, so it can't charge or recover its tax"],
    ]);
    expect(w.store.allTaxEntries()).toEqual([]);
    // In force again, but changed while it commits (here its number): validate again.
    await w.must({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { validTo: null } });
    let renumbered = false;
    const renumbering = new Proxy(w.store, { get: (t, p) => {
      if (p !== "commit") { const v = Reflect.get(t, p); return typeof v === "function" ? v.bind(t) : v; }
      return async (plan: never, work: never) => {
        if (!renumbered) { renumbered = true; await w.must({ type: "taxRegistration.update", registrationId: "reg-us-tx", changes: { number: "32000000001" } }); }
        return t.commit(plan, work);
      };
    } });
    const stale = await new PostingEngine(renumbering).submit(sale("stale"));
    expect(stale.status === "refused" && stale.errors.map((e) => [e.code, e.message])).toEqual([
      ["SNAPSHOT_STALE", "Setup changed while posting (the registration covering AUSTIN for US Co on 2026-12-03); validate again"],
    ]);
    expect(codes(await new PostingEngine(renumbering).submit(sale("calm")))).toEqual(["posted"]);
  });
});
