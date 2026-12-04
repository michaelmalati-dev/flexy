// Expense claims in the ledger (DOC-15, DOC-1, CTL-4, CTL-6): dated mileage
// rates as audited setup, the employee claims control account an employee's
// role posts to, and the rule that nobody posts or approves an entry on their
// own records.

import { describe, expect, it } from "vitest";
import {
  CommandEngine, EMPLOYEE_CLAIMS_SUBLEDGER, RevaluationService, approverProblems, standingMileageRates, verifyAuditChains,
  type CommandResult, type MileageUnit, type PartyRole, type PostingRequest, type PostingResult, type Proposal, type SetupCommand,
} from "../src";
import { A, BOT, CLERK, CONTROLLER, DEC, MICHAEL, UK, US, journal, line, post, setup } from "./fixtures";

const CLAIMS = "acct-2150";
const ANN = "party-ann", BOB = "party-bob";
/** The commands' day: rates dated on or before it are in force. */
const TODAY = "2026-12-31";

function world() {
  const { store, engine } = setup();
  store.addAccount({
    id: CLAIMS, code: "2150", name: "Employee claims payable", type: "liability", statistical: false, activeFrom: "1900-01-01",
    dimensionRules: {}, controlSubledger: EMPLOYEE_CLAIMS_SUBLEDGER, version: 1,
  });
  const commands = new CommandEngine(store, { now: () => `${TODAY}T12:00:00.000Z` });
  let n = 0;
  const cmd = (command: SetupCommand, principalId = MICHAEL) => commands.execute({ key: `k${n++}`, principalId, command });
  return { store, engine, cmd };
}

function codes(r: CommandResult | PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

type RateInput = { entityId: string; unit: MileageUnit; currency: string; rate: string; from: string };
const rate = (r: Partial<RateInput> = {}, reason?: string): SetupCommand => ({
  type: "mileageRate.add", rate: { entityId: US, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01", ...r }, reason,
});
const withdraw = (from: string, reason: string): SetupCommand => ({ type: "mileageRate.withdraw", entityId: US, unit: "mi", currency: "USD", from, reason });

describe("mileage rates are dated setup, kept through audited commands (DOC-15, CTL-6)", () => {
  it("keeps each entity's rates per unit and currency, oldest first, with the rate in its shortest form", async () => {
    const { store, cmd } = world();
    expect((await cmd(rate())).status).toBe("done");
    expect((await cmd(rate({ rate: "0.7000", from: "2026-12-15" }))).status).toBe("done");
    expect((await cmd(rate({ entityId: UK, unit: "km", currency: "GBP", rate: "0.28", from: "2026-04-06" }))).status).toBe("done");
    expect(store.mileageRates(US)).toEqual([
      { entityId: US, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01", revision: 1 },
      { entityId: US, unit: "mi", currency: "USD", rate: "0.7", from: "2026-12-15", revision: 1 },
    ]);
    expect(store.mileageRates(UK).map((r) => [r.unit, r.currency, r.rate])).toEqual([["km", "GBP", "0.28"]]);
    const audit = store.allAuditEntries().filter((e) => e.command === "mileageRate.add");
    expect(audit.map((e) => [e.targetType, e.principalId, e.newValue])).toEqual([
      ["mileageRate", MICHAEL, { entityId: US, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01", revision: 1 }],
      ["mileageRate", MICHAEL, { entityId: US, unit: "mi", currency: "USD", rate: "0.7", from: "2026-12-15", revision: 1 }],
      ["mileageRate", MICHAEL, { entityId: UK, unit: "km", currency: "GBP", rate: "0.28", from: "2026-04-06", revision: 1 }],
    ]);
    expect(verifyAuditChains(store.allAuditEntries(), store.auditChainHeads()).ok).toBe(true);
  });

  it("never changes a rate in force: a change is a new rate from a later date", async () => {
    const { store, cmd } = world();
    await cmd(rate());
    await cmd(rate({ rate: "0.70", from: "2026-12-15" }));
    expect(codes(await cmd(rate({ rate: "0.72", from: "2026-12-15" }, "Wrong rate")))).toEqual(["MILEAGE_RATE_DATE"]);
    expect(codes(await cmd(rate({ rate: "0.72", from: "2026-06-01" })))).toEqual(["MILEAGE_RATE_DATE"]);
    expect(codes(await cmd(withdraw("2026-12-15", "Wrong rate")))).toEqual(["MILEAGE_RATE_IN_FORCE"]);
    // Another unit or currency is a series of its own.
    expect((await cmd(rate({ unit: "km", rate: "0.41", from: "2026-06-01" }))).status).toBe("done");
    expect((await cmd(rate({ currency: "EUR", rate: "0.60", from: "2026-06-01" }))).status).toBe("done");
    expect(standingMileageRates(store.mileageRates(US)).filter((r) => r.unit === "mi" && r.currency === "USD").map((r) => r.rate)).toEqual(["0.655", "0.7"]);
  });

  it("lets a rate not yet in force be withdrawn or replaced, with a reason, so a mistyped date never blocks later rates (S6)", async () => {
    const { store, cmd } = world();
    await cmd(rate());
    // Typed 2072 for 2027. Only rates in force hold back a new one, so 2027 still goes in.
    await cmd(rate({ rate: "0.70", from: "2072-01-01" }));
    expect((await cmd(rate({ rate: "0.70", from: "2027-01-01" }))).status).toBe("done");
    expect(codes(await cmd(withdraw("2072-01-01", "  ")))).toEqual(["REASON_REQUIRED"]);
    expect((await cmd(withdraw("2072-01-01", "Typed 2072 for 2027"))).status).toBe("done");
    expect(codes(await cmd(withdraw("2072-01-01", "Again")))).toEqual(["MILEAGE_RATE_UNKNOWN"]);
    expect(codes(await cmd(withdraw("2026-01-01", "Too low")))).toEqual(["MILEAGE_RATE_IN_FORCE"]);
    // A rate for the same day replaces one not yet in force, and says why.
    expect(codes(await cmd(rate({ rate: "0.725", from: "2027-01-01" })))).toEqual(["REASON_REQUIRED"]);
    expect((await cmd(rate({ rate: "0.725", from: "2027-01-01" }, "Typed 0.70 for 0.725"))).status).toBe("done");
    expect(standingMileageRates(store.mileageRates(US)).map((r) => [r.from, r.rate])).toEqual([["2026-01-01", "0.655"], ["2027-01-01", "0.725"]]);
    // Nothing recorded is changed: each replacement or withdrawal is the date's next revision.
    expect(store.mileageRates(US).map((r) => [r.from, r.revision, r.rate ?? null, r.reason ?? null])).toEqual([
      ["2026-01-01", 1, "0.655", null],
      ["2027-01-01", 1, "0.7", null], ["2027-01-01", 2, "0.725", "Typed 0.70 for 0.725"],
      ["2072-01-01", 1, "0.7", null], ["2072-01-01", 2, null, "Typed 2072 for 2027"],
    ]);
    expect(store.allAuditEntries().filter((e) => e.command === "mileageRate.withdraw").map((e) => e.newValue)).toEqual([
      { entityId: US, unit: "mi", currency: "USD", from: "2072-01-01", revision: 2, reason: "Typed 2072 for 2027" },
    ]);
  });

  it("refuses a reason either store couldn't keep, as a receipt is checked (S9)", async () => {
    const { store, cmd } = world();
    await cmd(rate());
    await cmd(rate({ rate: "0.70", from: "2027-01-01" }));
    for (const reason of ["Typo\u0000", "Typo \ud800", "\udc00 typo", "Typed 0.70\nfor 0.725", "x".repeat(501)]) {
      expect(codes(await cmd(rate({ rate: "0.725", from: "2027-01-01" }, reason)))).toEqual(["REASON_INVALID"]);
      expect(codes(await cmd(withdraw("2027-01-01", reason)))).toEqual(["REASON_INVALID"]);
      // Even where no reason is needed, one given must be text that can be kept.
      expect(codes(await cmd(rate({ rate: "0.73", from: "2027-06-01" }, reason)))).toEqual(["REASON_INVALID"]);
    }
    // Text beyond the basic plane is kept whole, and up to 500 characters.
    expect((await cmd(rate({ rate: "0.725", from: "2027-01-01" }, "Typed 0.70 for 0.725 \u{1F697}"))).status).toBe("done");
    expect((await cmd(withdraw("2027-01-01", "y".repeat(500)))).status).toBe("done");
    expect(store.mileageRates(US).filter((r) => r.from === "2027-01-01").map((r) => r.reason ?? null)).toEqual([null, "Typed 0.70 for 0.725 \u{1F697}", "y".repeat(500)]);
  });

  it("refuses a bad rate, unit, date, currency or entity", async () => {
    const { store, cmd } = world();
    for (const r of ["0", "-0.5", "abc", "0.1234567890123"]) expect(codes(await cmd(rate({ rate: r })))).toEqual(["MILEAGE_RATE_INVALID"]);
    expect(codes(await cmd(rate({ unit: "miles" as never })))).toEqual(["MILEAGE_RATE_INVALID"]);
    expect(codes(await cmd(rate({ from: "2026-02-30" })))).toEqual(["MILEAGE_RATE_INVALID"]);
    expect(codes(await cmd(rate({ currency: "XYZ" })))).toEqual(["CURRENCY_UNKNOWN"]);
    expect(codes(await cmd(rate({ entityId: "entity-none" })))).toEqual(["ENTITY_UNKNOWN"]);
    expect(store.mileageRates(US)).toEqual([]);
  });

  it("needs the manage_rates role, and an AI agent only proposes", async () => {
    const { store, cmd } = world();
    expect(codes(await cmd(rate(), CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await cmd(rate(), BOT))).toEqual(["AI_PROPOSE_ONLY"]);
    store.addPrincipal({ id: "p-rates", kind: "person", name: "Rates clerk", roles: ["manage_rates"] });
    expect((await cmd(rate({ from: "2027-01-01" }), "p-rates")).status).toBe("done");
    expect(codes(await cmd(withdraw("2027-01-01", "Typo"), CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect((await cmd(withdraw("2027-01-01", "Typo"), "p-rates")).status).toBe("done");
  });
});

describe("an employee is a party whose role posts to employee claims (DOC-1, DOC-15)", () => {
  const employee = (controlAccountId: string, extra: Partial<PartyRole> = {}, id = ANN): SetupCommand => ({
    type: "party.create", party: { id, name: "Ann Lee", roles: [{ role: "employee", controlAccountId, termsDays: 14, ...extra }] },
  });
  const signIn = (extra: Partial<PartyRole>): SetupCommand => ({
    type: "party.update", partyId: ANN, changes: { roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, ...extra }] },
  });

  it("needs the employee claims account, which no customer or supplier role may use", async () => {
    const { store, cmd } = world();
    expect(codes(await cmd(employee(A.receivables)))).toEqual(["PARTY_INVALID"]);
    expect(codes(await cmd({ type: "party.create", party: { id: "party-x", name: "X", roles: [{ role: "customer", controlAccountId: CLAIMS, termsDays: 30 }] } }))).toEqual(["PARTY_INVALID"]);
    expect(codes(await cmd({ type: "party.create", party: { id: "party-y", name: "Y", roles: [{ role: "supplier", controlAccountId: CLAIMS, termsDays: 30 }] } }))).toEqual(["PARTY_INVALID"]);
    expect((await cmd(employee(CLAIMS))).status).toBe("done");
    expect(store.party(ANN)!.roles).toEqual([{ role: "employee", controlAccountId: CLAIMS, termsDays: 14 }]);
  });

  it("says whether the employee signs in: as a person of this organization, or not at all, on the employee role only", async () => {
    const { store, cmd } = world();
    expect(codes(await cmd(employee(CLAIMS, { principalId: BOT })))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await cmd(employee(CLAIMS, { principalId: "p-nobody" })))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await cmd(employee(CLAIMS, { principalId: CONTROLLER, noSignIn: true })))).toEqual(["PARTY_INVALID"]);
    // "No login" is true or left out, never false, so both stores read back the same role.
    expect(codes(await cmd(employee(CLAIMS, { noSignIn: false as never })))).toEqual(["PARTY_INVALID"]);
    for (const extra of [{ principalId: CONTROLLER }, { noSignIn: true as const }]) {
      expect(codes(await cmd({ type: "party.create", party: { id: "party-x", name: "X", roles: [{ role: "customer", controlAccountId: A.receivables, termsDays: 30, ...extra }] } }))).toEqual(["PARTY_INVALID"]);
    }
    expect((await cmd(employee(CLAIMS, { principalId: CONTROLLER }))).status).toBe("done");
    expect(store.party(ANN)!.roles[0]!.principalId).toBe(CONTROLLER);
    const entry = store.allAuditEntries().at(-1)!;
    expect((entry.newValue as { roles: unknown[] }).roles).toEqual([{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, principalId: CONTROLLER }]);
  });

  it("is recorded by someone else who manages access, never by the person it names (S3)", async () => {
    const { store, cmd } = world();
    store.addPrincipal({ id: "p-parties", kind: "person", name: "Parties clerk", roles: ["manage_parties"] });
    store.addPrincipal({ id: "p-access", kind: "person", name: "Access admin", roles: ["manage_parties", "manage_access"] });
    store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["approve_journals", "manage_parties", "manage_access"] });
    store.addPrincipal({ id: "p-ann-api", kind: "api_client", name: "Ann's script", ownerPrincipalId: CONTROLLER, roles: ["manage_parties", "manage_access"] });
    // The parties clerk adds an employee, but whether they sign in is for someone who manages access.
    expect((await cmd(employee(CLAIMS), "p-parties")).status).toBe("done");
    expect(codes(await cmd(signIn({ noSignIn: true }), "p-parties"))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await cmd(employee(CLAIMS, { noSignIn: true }, "party-ann-2"), "p-parties"))).toEqual(["NOT_AUTHORIZED"]);
    expect((await cmd(signIn({ principalId: CONTROLLER }), "p-access")).status).toBe("done");
    // The person named can't unlink, relink or drop the role, before or after; nor can a login they own.
    for (const change of [signIn({ noSignIn: true }), signIn({ principalId: "p-access" }), { type: "party.update", partyId: ANN, changes: { roles: [] } } as SetupCommand]) {
      expect(codes(await cmd(change, CONTROLLER))).toEqual(["SELF_APPROVAL"]);
      expect(codes(await cmd(change, "p-ann-api"))).toEqual(["SELF_APPROVAL"]);
    }
    expect(codes(await cmd(employee(CLAIMS, { principalId: "p-access" }, "party-ann-2"), "p-access"))).toEqual(["SELF_APPROVAL"]);
    // Anything else on her record she may change.
    expect((await cmd(signIn({ principalId: CONTROLLER, termsDays: 30 }), CONTROLLER)).status).toBe("done");
    expect(store.party(ANN)!.roles[0]).toMatchObject({ principalId: CONTROLLER, termsDays: 30 });
  });
});

describe("the sign-in is recorded with its own command (S8)", () => {
  const setSignIn = (signIn: { principalId?: string; noSignIn?: true }, partyId = ANN, expectedVersion?: number): SetupCommand => ({
    type: "party.setSignIn", partyId, ...signIn, expectedVersion,
  });

  it("needs manage_access alone, is audited, and is never done by the person named or a login they own", async () => {
    const { store, cmd } = world();
    store.addPrincipal({ id: "p-parties", kind: "person", name: "Parties clerk", roles: ["manage_parties"] });
    store.addPrincipal({ id: "p-access", kind: "person", name: "Access manager", roles: ["manage_access"] });
    store.addPrincipal({ id: "p-ann", kind: "person", name: "Ann Lee", roles: ["manage_access", "approve_journals"] });
    store.addPrincipal({ id: "p-ann-api", kind: "api_client", name: "Ann's script", ownerPrincipalId: "p-ann", roles: ["manage_access"] });
    // The parties clerk adds Ann, and the access manager, who can't edit parties, records her login.
    expect((await cmd({ type: "party.create", party: { id: ANN, name: "Ann Lee", roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14 }] } }, "p-parties")).status).toBe("done");
    expect(codes(await cmd(setSignIn({ noSignIn: true }), "p-parties"))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await cmd({ type: "party.update", partyId: ANN, expectedVersion: 1, changes: { roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, noSignIn: true }] } }, "p-access"))).toEqual(["NOT_AUTHORIZED"]);
    expect((await cmd(setSignIn({ principalId: "p-ann" }), "p-access")).status).toBe("done");
    expect([store.party(ANN)!.version, store.party(ANN)!.roles]).toEqual([2, [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, principalId: "p-ann" }]]);
    const entry = store.allAuditEntries().at(-1)!;
    expect([entry.command, entry.principalId, entry.targetType, entry.targetId, entry.oldValue, entry.newValue]).toEqual([
      "party.setSignIn", "p-access", "party", ANN, { principalId: null, noSignIn: false }, { principalId: "p-ann", noSignIn: false },
    ]);
    expect(verifyAuditChains(store.allAuditEntries(), store.auditChainHeads()).ok).toBe(true);
    // Ann manages access, but can't unlink herself, mark herself "no login" or move the link; nor can her script.
    for (const change of [setSignIn({}), setSignIn({ noSignIn: true }), setSignIn({ principalId: "p-access" })]) {
      expect(codes(await cmd(change, "p-ann"))).toEqual(["SELF_APPROVAL"]);
      expect(codes(await cmd(change, "p-ann-api"))).toEqual(["SELF_APPROVAL"]);
    }
    // Nor can she link herself to another employee record.
    expect((await cmd({ type: "party.create", party: { id: BOB, name: "Bob Ray", roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14 }] } }, "p-parties")).status).toBe("done");
    expect(codes(await cmd(setSignIn({ principalId: "p-ann" }, BOB), "p-ann"))).toEqual(["SELF_APPROVAL"]);
    // An admin clears it: the sign-in is unknown again.
    expect((await cmd(setSignIn({}), MICHAEL)).status).toBe("done");
    expect(store.party(ANN)!.roles).toEqual([{ role: "employee", controlAccountId: CLAIMS, termsDays: 14 }]);
    expect(store.allAuditEntries().at(-1)!.newValue).toEqual({ principalId: null, noSignIn: false });
    // A parties clerk's change built on an older version of the party is refused, so it can't undo the sign-in.
    expect(codes(await cmd({ type: "party.update", partyId: ANN, expectedVersion: 2, changes: { roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 30 }] } }, "p-parties"))).toEqual(["VERSION_STALE"]);
  });

  it("refuses what isn't a sign-in", async () => {
    const { store, cmd } = world();
    store.addPrincipal({ id: "p-access", kind: "person", name: "Access manager", roles: ["manage_access"] });
    store.addPrincipal({ id: "p-ann-api", kind: "api_client", name: "Ann's script", roles: [] });
    await cmd({ type: "party.create", party: { id: ANN, name: "Ann Lee", roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14 }] } });
    await cmd({ type: "party.create", party: { id: "party-acme", name: "Acme", roles: [{ role: "customer", controlAccountId: A.receivables, termsDays: 30 }] } });
    expect(codes(await cmd(setSignIn({}), "p-access"))).toEqual(["SIGN_IN_UNCHANGED"]);
    expect(codes(await cmd(setSignIn({ principalId: CONTROLLER, noSignIn: true }), "p-access"))).toEqual(["PARTY_INVALID"]);
    expect(codes(await cmd(setSignIn({ noSignIn: false as never }), "p-access"))).toEqual(["PARTY_INVALID"]);
    expect(codes(await cmd(setSignIn({ principalId: "p-ann-api" }), "p-access"))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await cmd(setSignIn({ principalId: "p-nobody" }), "p-access"))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await cmd(setSignIn({ noSignIn: true }, "party-none"), "p-access"))).toEqual(["PARTY_UNKNOWN"]);
    expect(codes(await cmd(setSignIn({ noSignIn: true }, "party-acme"), "p-access"))).toEqual(["PARTY_INVALID"]);
    expect(codes(await cmd(setSignIn({ noSignIn: true }, ANN, 7), "p-access"))).toEqual(["VERSION_STALE"]);
    expect(codes(await cmd(setSignIn({ noSignIn: true }), CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await cmd(setSignIn({ noSignIn: true }), BOT))).toEqual(["AI_PROPOSE_ONLY"]);
    expect((await cmd(setSignIn({ noSignIn: true }, ANN, 1), "p-access")).status).toBe("done");
    expect(store.party(ANN)!.roles).toEqual([{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, noSignIn: true }]);
  });
});

describe("nobody posts or approves an entry on their own records (CTL-4, DOC-15)", () => {
  /** Ann's claims, of 10.00 each. Ann signs in as the controller; Bob has no login. */
  async function claimWorld() {
    const w = world();
    const create = async (command: SetupCommand) => expect((await w.cmd(command)).status).toBe("done");
    await create({ type: "party.create", party: { id: ANN, name: "Ann Lee", roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, principalId: CONTROLLER }] } });
    await create({ type: "party.create", party: { id: BOB, name: "Bob Ray", roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, noSignIn: true }] } });
    const claim = (key: string, principalId: string, partyId = ANN): PostingRequest => ({
      mode: "post", key, principalId, source: { type: "import" }, module: "payables",
      openItems: [{ id: `item-${key}`, entityId: US, partyId, controlAccountId: CLAIMS, subledger: EMPLOYEE_CLAIMS_SUBLEDGER, currency: "USD", openedOn: "2026-12-03" }],
      journals: [{ entityId: US, effectiveDate: "2026-12-03", lines: [
        { accountId: CLAIMS, amount: -1000n, partyId, subledgerRecordId: `item-${key}` },
        { accountId: A.supplies, amount: 1000n },
      ] }],
    });
    /** Pays 10.00 against an item, with the party the caller puts on the line. */
    const pay = (key: string, principalId: string, itemId: string, partyId: string | undefined): PostingRequest => ({
      mode: "post", key, principalId, source: { type: "payment" }, module: "payables",
      journals: [{ entityId: US, effectiveDate: "2026-12-04", lines: [
        { accountId: CLAIMS, amount: 1000n, partyId, subledgerRecordId: itemId },
        { accountId: A.cash, amount: -1000n },
      ] }],
    });
    return { ...w, claim, pay };
  }

  it("refuses the employee's own direct posting, and anyone else's goes through", async () => {
    const { store, engine, claim } = await claimWorld();
    expect(codes(await engine.submit(claim("own", CONTROLLER)))).toEqual(["SELF_APPROVAL"]);
    expect(store.allJournals()).toHaveLength(0);
    expect((await engine.submit(claim("other", MICHAEL))).status).toBe("posted");
  });

  it("refuses a control line that doesn't carry its item's party, and judges by the item's party (B1)", async () => {
    const { store, engine, claim, pay } = await claimWorld();
    expect((await engine.submit(claim("open", MICHAEL))).status).toBe("posted");
    // Ann's login leaves the party off, or names Bob: the item is still Ann's.
    expect(codes(await engine.submit(pay("bare", CONTROLLER, "item-open", undefined)))).toEqual(["SUBLEDGER_MISMATCH", "SELF_APPROVAL"]);
    expect(codes(await engine.submit(pay("bob", CONTROLLER, "item-open", BOB)))).toEqual(["SUBLEDGER_MISMATCH", "SELF_APPROVAL"]);
    // Anyone's line must carry the item's party.
    expect(codes(await engine.submit(pay("bare-michael", MICHAEL, "item-open", undefined)))).toEqual(["SUBLEDGER_MISMATCH"]);
    expect((await engine.submit(pay("right", MICHAEL, "item-open", ANN))).status).toBe("posted");
    expect(store.allJournals()).toHaveLength(2);
  });

  it("refuses Ann's release of an agent's proposal that names Bob but moves her item (B1)", async () => {
    const { store, engine, claim, pay } = await claimWorld();
    expect((await engine.submit(claim("open", MICHAEL))).status).toBe("posted");
    const p = await engine.submit(pay("agent", BOT, "item-open", BOB));
    if (p.status !== "proposed") throw new Error(JSON.stringify(p));
    expect(codes(await engine.approve(p.proposalId, CONTROLLER)).sort()).toEqual(["SELF_APPROVAL", "SUBLEDGER_MISMATCH"]);
    // Nobody can release it: its line doesn't carry its item's party.
    store.addPrincipal({ id: "p-second", kind: "person", name: "Second approver", roles: ["approve_journals"] });
    expect(codes(await engine.approve(p.proposalId, "p-second"))).toEqual(["SUBLEDGER_MISMATCH"]);
    expect(store.allJournals()).toHaveLength(1);
  });

  it("counts a login the employee owns as the employee (S1)", async () => {
    const { store, engine, claim } = await claimWorld();
    store.addPrincipal({ id: "p-ann-api", kind: "api_client", name: "Ann's script", ownerPrincipalId: CONTROLLER, roles: [] });
    expect(codes(await engine.submit(claim("api", "p-ann-api")))).toEqual(["SELF_APPROVAL"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("refuses the employee as the approver of someone else's proposal", async () => {
    const { store, engine, claim } = await claimWorld();
    const p = await engine.submit({ ...claim("bot", BOT), mode: "propose" });
    if (p.status !== "proposed") throw new Error(JSON.stringify(p));
    expect(codes(await engine.approve(p.proposalId, CONTROLLER))).toEqual(["SELF_APPROVAL"]);
    const proposal = (await store.loadProposal(p.proposalId))!;
    expect(approverProblems(store, proposal, CONTROLLER).map((e) => e.code)).toEqual(["SELF_APPROVAL"]);
    store.addPrincipal({ id: "p-second", kind: "person", name: "Second approver", roles: ["approve_journals"] });
    expect((await engine.approve(p.proposalId, "p-second")).status).toBe("posted");
  });

  it("counts only lines that move what is owed: one with no transaction amount, such as a revaluation's, isn't the employee's act (S5)", async () => {
    const { store, claim } = await claimWorld();
    const request = claim("reval", BOT);
    const revaluing = { proposedBy: BOT, request: { ...request, openItems: [], journals: [{ entityId: US, effectiveDate: "2026-12-31", lines: [
      { accountId: CLAIMS, amount: 0n, functionalAmount: -25n, partyId: ANN, subledgerRecordId: "item-open" },
      { accountId: A.realizedFx, amount: 0n, functionalAmount: 25n },
    ] }] } } as unknown as Proposal;
    expect(approverProblems(store, revaluing, CONTROLLER)).toEqual([]);
    const paying = { proposedBy: BOT, request: { ...request, openItems: [], journals: [{ entityId: US, effectiveDate: "2026-12-31", lines: [
      { accountId: CLAIMS, amount: 1000n, partyId: ANN, subledgerRecordId: "item-open" },
      { accountId: A.cash, amount: -1000n },
    ] }] } } as unknown as Proposal;
    expect(approverProblems(store, paying, CONTROLLER).map((e) => e.code)).toEqual(["SELF_APPROVAL"]);
  });

  it("lets the employee run revaluation over their own foreign-currency claim, and still refuses them paying it (S5, with #103)", async () => {
    const { store, engine } = await claimWorld();
    // Ann signs in as the controller, who also closes periods. Her claim is EUR 1,000.00 in the UK entity, at 0.8350.
    const UNREALIZED = "acct-7910";
    store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["approve_journals", "close_periods"] });
    store.addAccount({ id: UNREALIZED, code: "7910", name: "Unrealized currency gains and losses", type: "expense", statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1 });
    store.addEntity({ ...store.entity(UK)!, unrealizedFxAccountId: UNREALIZED });
    store.setPeriodStatus(UK, "cal:2027:1", "open");
    store.addRate({ from: "EUR", to: "GBP", date: "2026-12-31", type: "daily", rate: "0.8420", source: "test" });
    const eur = (rate: string) => ({ currency: "EUR", rate, partyId: ANN, subledgerRecordId: "item-eur" });
    expect((await engine.submit(post("eur", [journal([line(CLAIMS, -100000n, eur("0.8350")), line(A.supplies, 100000n, { currency: "EUR", rate: "0.8350" })], { entityId: UK })], {
      source: { type: "import" }, module: "payables",
      openItems: [{ id: "item-eur", entityId: UK, partyId: ANN, controlAccountId: CLAIMS, subledger: EMPLOYEE_CLAIMS_SUBLEDGER, currency: "EUR", openedOn: "2026-12-03" }],
    }))).status).toBe("posted");
    // December's revaluation, run by Ann's own login, posts: its line on her claim moves no euros, only 7.00 of home currency.
    const run = await new RevaluationService(store, engine).revalueOpenItems({ key: "dec", principalId: CONTROLLER, entityId: UK, periodId: DEC });
    if (run.status !== "posted") throw new Error(JSON.stringify(run));
    const revalued = store.journal(run.journalIds[0]!)!.lines.find((l) => l.subledgerRecordId === "item-eur")!;
    expect([revalued.txAmount, revalued.functionalAmount, revalued.partyId]).toEqual([0n, -700n, ANN]);
    // Paying her claim is still someone else's to do.
    expect(codes(await engine.submit(post("pay-eur", [journal([line(CLAIMS, 100000n, eur("0.8420")), line(A.eurBank, -100000n, { currency: "EUR", rate: "0.8420" })], { entityId: UK, effectiveDate: "2026-12-31" })], {
      principalId: CONTROLLER, source: { type: "payment" }, module: "payables",
    })))).toEqual(["SELF_APPROVAL"]);
  });

  /** A sale of 10.00 to a party as a customer, on receivables. */
  const sale = (key: string, principalId: string, partyId: string): PostingRequest => ({
    mode: "post", key, principalId, source: { type: "import" }, module: "receivables",
    openItems: [{ id: `item-${key}`, entityId: US, partyId, controlAccountId: A.receivables, subledger: "receivables", currency: "USD", openedOn: "2026-12-03" }],
    journals: [{ entityId: US, effectiveDate: "2026-12-03", lines: [
      { accountId: A.receivables, amount: 1000n, partyId, subledgerRecordId: `item-${key}` },
      { accountId: A.sales, amount: -1000n },
    ] }],
  });

  it("holds back an employee's claims while nobody has recorded whether they sign in, and nothing else of theirs (decision 1)", async () => {
    const { store, engine, claim, pay, cmd } = await claimWorld();
    expect((await cmd({ type: "party.create", party: { id: "party-cy", name: "Cy Park", roles: [
      { role: "customer", controlAccountId: A.receivables, termsDays: 30 }, { role: "employee", controlAccountId: CLAIMS, termsDays: 14 },
    ] } })).status).toBe("done");
    const r = await engine.submit(claim("cy", MICHAEL, "party-cy"));
    expect(r.status === "refused" && r.errors.map((e) => [e.code, e.message])).toEqual([[
      "EMPLOYEE_SIGN_IN_UNKNOWN", "Cy Park's employee role doesn't say whether they sign in; record their login, or that they have none, before any claim of theirs is approved, paid or changed",
    ]]);
    // Only the claims subledger waits: a sale to Cy as a customer posts.
    expect((await engine.submit(sale("cy-sale", MICHAEL, "party-cy"))).status).toBe("posted");
    expect((await cmd({ type: "party.setSignIn", partyId: "party-cy", noSignIn: true })).status).toBe("done");
    expect((await engine.submit(claim("cy", MICHAEL, "party-cy"))).status).toBe("posted");
    // Cleared again, the claim's payment waits too.
    expect((await cmd({ type: "party.setSignIn", partyId: "party-cy" })).status).toBe("done");
    expect(codes(await engine.submit(pay("cy-pay", MICHAEL, "item-cy", "party-cy")))).toEqual(["EMPLOYEE_SIGN_IN_UNKNOWN"]);
    expect(store.allJournals()).toHaveLength(2);
  });

  it("keeps the rule for a known login on every control account: Ann can't post a sale to herself as a customer", async () => {
    const { store, engine, cmd } = await claimWorld();
    expect((await cmd({ type: "party.update", partyId: ANN, expectedVersion: 1, changes: { roles: [
      { role: "employee", controlAccountId: CLAIMS, termsDays: 14, principalId: CONTROLLER }, { role: "customer", controlAccountId: A.receivables, termsDays: 30 },
    ] } })).status).toBe("done");
    expect(codes(await engine.submit(sale("own", CONTROLLER, ANN)))).toEqual(["SELF_APPROVAL"]);
    expect((await engine.submit(sale("other", MICHAEL, ANN))).status).toBe("posted");
    expect(store.allJournals()).toHaveLength(1);
  });

  const link = (principalId?: string): SetupCommand => ({
    type: "party.update", partyId: ANN,
    changes: { roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, ...(principalId ? { principalId } : { noSignIn: true }) }] },
  });

  it("checks a direct posting again under the locks: the poster became the employee while it was validated", async () => {
    const { store, engine, claim, cmd } = await claimWorld();
    expect((await cmd(link())).status).toBe("done");
    const commit = store.commit.bind(store);
    let raced = false;
    store.commit = async (plan, work) => {
      if (!raced) {
        raced = true;
        expect((await cmd(link(CONTROLLER))).status).toBe("done");
      }
      return commit(plan, work);
    };
    expect(codes(await engine.submit(claim("raced", CONTROLLER)))).toEqual(["SELF_APPROVAL"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("checks the link again under the locks: the approver became the employee while the release was validated", async () => {
    const { store, engine, claim, cmd } = await claimWorld();
    expect((await cmd(link())).status).toBe("done");
    const p = await engine.submit({ ...claim("bot", BOT), mode: "propose" });
    if (p.status !== "proposed") throw new Error(JSON.stringify(p));
    const commit = store.commit.bind(store);
    let raced = false;
    store.commit = async (plan, work) => {
      if (!raced) {
        raced = true;
        expect((await cmd(link(CONTROLLER))).status).toBe("done");
      }
      return commit(plan, work);
    };
    expect(codes(await engine.approve(p.proposalId, CONTROLLER))).toEqual(["SELF_APPROVAL"]);
    expect(store.allJournals()).toHaveLength(0);
  });
});
