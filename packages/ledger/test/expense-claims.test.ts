// Expense claims in the ledger (DOC-15, DOC-1, CTL-4, CTL-6): dated mileage
// rates as audited setup, the employee claims control account an employee's
// role posts to, and the rule that nobody posts or approves their own claims.

import { describe, expect, it } from "vitest";
import {
  CommandEngine, EMPLOYEE_CLAIMS_SUBLEDGER, approverProblems, verifyAuditChains,
  type CommandResult, type MileageRate, type PostingRequest, type PostingResult, type Proposal, type SetupCommand,
} from "../src";
import { A, BOT, CLERK, CONTROLLER, MICHAEL, UK, US, setup } from "./fixtures";

const CLAIMS = "acct-2150";
const ANN = "party-ann";

function world() {
  const { store, engine } = setup();
  store.addAccount({
    id: CLAIMS, code: "2150", name: "Employee claims payable", type: "liability", statistical: false, activeFrom: "1900-01-01",
    dimensionRules: {}, controlSubledger: EMPLOYEE_CLAIMS_SUBLEDGER, version: 1,
  });
  const commands = new CommandEngine(store);
  let n = 0;
  const cmd = (command: SetupCommand, principalId = MICHAEL) => commands.execute({ key: `k${n++}`, principalId, command });
  return { store, engine, cmd };
}

function codes(r: CommandResult | PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

const rate = (r: Partial<MileageRate> = {}): SetupCommand => ({
  type: "mileageRate.add", rate: { entityId: US, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01", ...r },
});

describe("mileage rates are dated setup, kept through audited commands (DOC-15, CTL-6)", () => {
  it("keeps each entity's rates per unit and currency, oldest first, with the rate in its shortest form", async () => {
    const { store, cmd } = world();
    expect((await cmd(rate())).status).toBe("done");
    expect((await cmd(rate({ rate: "0.7000", from: "2026-12-15" }))).status).toBe("done");
    expect((await cmd(rate({ entityId: UK, unit: "km", currency: "GBP", rate: "0.28", from: "2026-04-06" }))).status).toBe("done");
    expect(store.mileageRates(US)).toEqual([
      { entityId: US, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01" },
      { entityId: US, unit: "mi", currency: "USD", rate: "0.7", from: "2026-12-15" },
    ]);
    expect(store.mileageRates(UK).map((r) => [r.unit, r.currency, r.rate])).toEqual([["km", "GBP", "0.28"]]);
    const audit = store.allAuditEntries().filter((e) => e.command === "mileageRate.add");
    expect(audit.map((e) => [e.targetType, e.principalId, e.newValue])).toEqual([
      ["mileageRate", MICHAEL, { entityId: US, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01" }],
      ["mileageRate", MICHAEL, { entityId: US, unit: "mi", currency: "USD", rate: "0.7", from: "2026-12-15" }],
      ["mileageRate", MICHAEL, { entityId: UK, unit: "km", currency: "GBP", rate: "0.28", from: "2026-04-06" }],
    ]);
    expect(verifyAuditChains(store.allAuditEntries()).ok).toBe(true);
  });

  it("never edits a rate: a change is a new rate from a later date", async () => {
    const { store, cmd } = world();
    await cmd(rate());
    await cmd(rate({ rate: "0.70", from: "2026-12-15" }));
    expect(codes(await cmd(rate({ rate: "0.72", from: "2026-12-15" })))).toEqual(["MILEAGE_RATE_DATE"]);
    expect(codes(await cmd(rate({ rate: "0.72", from: "2026-06-01" })))).toEqual(["MILEAGE_RATE_DATE"]);
    // Another unit or currency is a series of its own.
    expect((await cmd(rate({ unit: "km", rate: "0.41", from: "2026-06-01" }))).status).toBe("done");
    expect((await cmd(rate({ currency: "EUR", rate: "0.60", from: "2026-06-01" }))).status).toBe("done");
    expect(store.mileageRates(US).filter((r) => r.unit === "mi" && r.currency === "USD").map((r) => r.rate)).toEqual(["0.655", "0.7"]);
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
    expect((await cmd(rate(), "p-rates")).status).toBe("done");
  });
});

describe("an employee is a party whose role posts to employee claims (DOC-1, DOC-15)", () => {
  const employee = (controlAccountId: string, extra: object = {}): SetupCommand => ({
    type: "party.create", party: { id: ANN, name: "Ann Lee", roles: [{ role: "employee", controlAccountId, termsDays: 14, ...extra }] },
  });

  it("needs the employee claims account, which no customer or supplier role may use", async () => {
    const { store, cmd } = world();
    expect(codes(await cmd(employee(A.receivables)))).toEqual(["PARTY_INVALID"]);
    expect(codes(await cmd({ type: "party.create", party: { id: "party-x", name: "X", roles: [{ role: "customer", controlAccountId: CLAIMS, termsDays: 30 }] } }))).toEqual(["PARTY_INVALID"]);
    expect(codes(await cmd({ type: "party.create", party: { id: "party-y", name: "Y", roles: [{ role: "supplier", controlAccountId: CLAIMS, termsDays: 30 }] } }))).toEqual(["PARTY_INVALID"]);
    expect((await cmd(employee(CLAIMS))).status).toBe("done");
    expect(store.party(ANN)!.roles).toEqual([{ role: "employee", controlAccountId: CLAIMS, termsDays: 14 }]);
  });

  it("may name the person who signs in as the employee: a person, on the employee role only", async () => {
    const { store, cmd } = world();
    expect(codes(await cmd(employee(CLAIMS, { principalId: BOT })))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await cmd(employee(CLAIMS, { principalId: "p-nobody" })))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await cmd({ type: "party.create", party: { id: "party-x", name: "X", roles: [{ role: "customer", controlAccountId: A.receivables, termsDays: 30, principalId: CONTROLLER }] } }))).toEqual(["PARTY_INVALID"]);
    expect((await cmd(employee(CLAIMS, { principalId: CONTROLLER }))).status).toBe("done");
    expect(store.party(ANN)!.roles[0]!.principalId).toBe(CONTROLLER);
    const entry = store.allAuditEntries().at(-1)!;
    expect((entry.newValue as { roles: unknown[] }).roles).toEqual([{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, principalId: CONTROLLER }]);
  });
});

describe("nobody posts or approves an entry to their own claims (CTL-4, DOC-15)", () => {
  /** Ann's claim of 10.00: credit her claims item, debit supplies. Ann signs in as the controller. */
  async function claimWorld() {
    const w = world();
    expect((await w.cmd({ type: "party.create", party: { id: ANN, name: "Ann Lee", roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, principalId: CONTROLLER }] } })).status).toBe("done");
    const request = (key: string, principalId: string): PostingRequest => ({
      mode: "post", key, principalId, source: { type: "import" }, module: "payables",
      openItems: [{ id: `item-${key}`, entityId: US, partyId: ANN, controlAccountId: CLAIMS, subledger: EMPLOYEE_CLAIMS_SUBLEDGER, currency: "USD", openedOn: "2026-12-03" }],
      journals: [{ entityId: US, effectiveDate: "2026-12-03", lines: [
        { accountId: CLAIMS, amount: -1000n, partyId: ANN, subledgerRecordId: `item-${key}` },
        { accountId: A.supplies, amount: 1000n },
      ] }],
    });
    return { ...w, request };
  }

  it("refuses the employee's own direct posting, and anyone else's goes through", async () => {
    const { store, engine, request } = await claimWorld();
    expect(codes(await engine.submit(request("own", CONTROLLER)))).toEqual(["SELF_APPROVAL"]);
    expect(store.allJournals()).toHaveLength(0);
    expect((await engine.submit(request("other", MICHAEL))).status).toBe("posted");
  });

  it("refuses the employee as the approver of someone else's proposal, under the locks too", async () => {
    const { store, engine, request } = await claimWorld();
    const p = await engine.submit({ ...request("bot", BOT), mode: "propose" });
    if (p.status !== "proposed") throw new Error(JSON.stringify(p));
    expect(codes(await engine.approve(p.proposalId, CONTROLLER))).toEqual(["SELF_APPROVAL"]);
    const proposal = (await store.loadProposal(p.proposalId))!;
    expect(approverProblems(store, proposal, CONTROLLER).map((e) => e.code)).toEqual(["SELF_APPROVAL"]);
    // Without the link, the same person could release it.
    const unlinked = { ...proposal, request: { ...proposal.request, journals: proposal.request.journals.map((j) => ({ ...j, lines: j.lines.map((l) => ({ ...l, partyId: undefined })) })) } } as Proposal;
    expect(approverProblems(store, unlinked, CONTROLLER)).toEqual([]);
    store.addPrincipal({ id: "p-second", kind: "person", name: "Second approver", roles: ["approve_journals"] });
    expect((await engine.approve(p.proposalId, "p-second")).status).toBe("posted");
  });

  it("checks a direct posting again under the locks: the poster became the employee while it was validated", async () => {
    const { store, engine, request, cmd } = await claimWorld();
    const role = (principalId?: string) => ({ type: "party.update" as const, partyId: ANN, changes: { roles: [{ role: "employee" as const, controlAccountId: CLAIMS, termsDays: 14, principalId }] } });
    expect((await cmd(role())).status).toBe("done");
    const commit = store.commit.bind(store);
    let raced = false;
    store.commit = async (plan, work) => {
      if (!raced) {
        raced = true;
        expect((await cmd(role(CONTROLLER))).status).toBe("done");
      }
      return commit(plan, work);
    };
    expect(codes(await engine.submit(request("raced", CONTROLLER)))).toEqual(["SELF_APPROVAL"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("checks the link again under the locks: the approver became the employee while the release was validated", async () => {
    const { store, engine, request, cmd } = await claimWorld();
    expect((await cmd({ type: "party.update", partyId: ANN, changes: { roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14 }] } })).status).toBe("done");
    const p = await engine.submit({ ...request("bot", BOT), mode: "propose" });
    if (p.status !== "proposed") throw new Error(JSON.stringify(p));
    const commit = store.commit.bind(store);
    let raced = false;
    store.commit = async (plan, work) => {
      if (!raced) {
        raced = true;
        expect((await cmd({ type: "party.update", partyId: ANN, changes: { roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 14, principalId: CONTROLLER }] } })).status).toBe("done");
      }
      return commit(plan, work);
    };
    expect(codes(await engine.approve(p.proposalId, CONTROLLER))).toEqual(["SELF_APPROVAL"]);
    expect(store.allJournals()).toHaveLength(0);
  });
});
