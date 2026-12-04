// Bank-detail changes (CTL-7, AI-4, DOC-9): a request asked by one principal,
// decided by a different person after a call-back to a number the party had on
// file before it was asked; dated versions that never change; and a payment
// hold from the moment a change is asked until it is decided.

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  bankDetailsAt, CommandEngine, isIban, isRoutingNumber, maskPaymentDetails, paymentHoldOf, verifyAuditChains,
  type BankAccount, type CommandResult, type PaymentDetails, type PostingResult, type SetupCommand,
} from "../src";
import { A, BOT, CLERK, MICHAEL, US, journal, line, post, setup } from "./fixtures";

const AP = "acct-2000";
const SUPPLIER = "party-supplier";
const ANNA = "p-anna", BEN = "p-ben", APP = "p-app";
const JO = "4b1f3a7e-0000-4000-8000-000000000001", SAM = "4b1f3a7e-0000-4000-8000-000000000002";
const JO_PHONE = "+1 (918) 555-0100";

const usAccount: BankAccount = { accountName: "Supplier Inc", country: "US", routingNumber: "021000021", accountNumber: "123456789", accountType: "checking" };
const newAccount: BankAccount = { accountName: "Supplier Inc", country: "US", routingNumber: "011000015", accountNumber: "987654321", accountType: "checking" };
const gbIban: BankAccount = { accountName: "Supplier Ltd", country: "GB", iban: "GB82 WEST 1234 5698 7654 32", bic: "NWBKGB2L" };

async function world() {
  const { store, engine } = setup();
  store
    .addPrincipal({ id: ANNA, kind: "person", name: "Anna", roles: ["manage_parties"] })
    .addPrincipal({ id: BEN, kind: "person", name: "Ben", roles: ["manage_parties"] })
    .addPrincipal({ id: APP, kind: "app", name: "Inbox", roles: ["manage_parties"] });
  // The command engine's clock: a minute later at every reading, from 20:00 on Dec 3.
  let tick = 0;
  const base = Date.UTC(2026, 11, 3, 20, 0, 0);
  const clock = () => new Date(base + tick++ * 60_000).toISOString();
  /** Half a minute before the next command's clock: a call made just before it is decided. */
  const justBefore = () => new Date(base + tick * 60_000 - 30_000).toISOString();
  const commands = new CommandEngine(store, { now: clock });
  let n = 0;
  const run = (principalId: string, command: SetupCommand, key = `c${n++}`) => commands.execute({ key, principalId, command });
  const must = async (command: SetupCommand) => {
    const r = await run(MICHAEL, command);
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await must({ type: "account.create", account: { id: AP, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
  await must({ type: "party.create", party: {
    id: SUPPLIER, name: "Supplier Inc", roles: [{ role: "supplier", controlAccountId: AP, termsDays: 30 }],
    contacts: [{ id: JO, name: "Jo Park", phone: JO_PHONE, roles: ["accounting"] }, { id: SAM, name: "Sam Ortiz", roles: [] }],
  } });
  const propose = (principalId: string, details: PaymentDetails, extra: Partial<Extract<SetupCommand, { type: "bankDetails.propose" }>> = {}) => {
    const requestId = extra.requestId ?? randomUUID();
    return run(principalId, { type: "bankDetails.propose", requestId, partyId: SUPPLIER, details, ...extra }).then((r) => ({ r, requestId }));
  };
  const approve = (principalId: string, requestId: string, extra: Partial<Extract<SetupCommand, { type: "bankDetails.decide" }>> = {}) =>
    run(principalId, {
      type: "bankDetails.decide", requestId, decision: "approve",
      callBack: { calledBy: principalId, calledAt: justBefore(), phone: "19185550100" }, ...extra,
    });
  const reject = (principalId: string, requestId: string, reason?: string) =>
    run(principalId, { type: "bankDetails.decide", requestId, decision: "reject", reason });
  return { store, engine, commands, run, must, propose, approve, reject, justBefore };
}

function codes(r: CommandResult | PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

describe("asking for a change (CTL-7)", () => {
  it("records what was asked in full, holds payment, and audits the details masked", async () => {
    const w = await world();
    const { r, requestId } = await w.propose(ANNA, { bankAccount: usAccount }, { reason: "New bank letter" });
    expect(r).toMatchObject({ status: "done", replay: false });
    const s = await w.store.setup();
    const asked = s.bankDetailsRequest(requestId)!;
    expect(asked).toMatchObject({
      partyId: SUPPLIER, state: "waiting", baseVersion: 0, proposedBy: ANNA, reason: "New bank letter",
      details: { bankAccount: { accountName: "Supplier Inc", country: "US", routingNumber: "021000021", accountNumber: "123456789", accountType: "checking" } },
      // The numbers on file when it was asked: only Jo has one.
      phonesOnFile: [{ contactId: JO, phone: JO_PHONE }],
    });
    expect(paymentHoldOf(s, SUPPLIER)).toEqual({ partyId: SUPPLIER, requestId, proposedBy: ANNA, since: asked.proposedAt });
    expect(bankDetailsAt(s, SUPPLIER)).toBeUndefined();
    const entry = w.store.allAuditEntries().find((e) => e.command === "bankDetails.propose")!;
    expect(entry).toMatchObject({ principalId: ANNA, targetType: "bankDetailsRequest", targetId: requestId });
    expect(JSON.stringify(entry.newValue)).not.toContain("123456789");
    expect(entry.newValue).toMatchObject({ details: { bankAccount: { accountNumber: "••••6789" } } });
    expect(verifyAuditChains(w.store.allAuditEntries(), w.store.auditChainHeads()).ok).toBe(true);
  });

  it("an AI agent or an app may ask: it only holds payment", async () => {
    const w = await world();
    const byBot = await w.propose(BOT, { bankAccount: usAccount });
    expect(byBot.r.status).toBe("done");
    expect(paymentHoldOf(await w.store.setup(), SUPPLIER)?.requestId).toBe(byBot.requestId);
    expect((await w.reject(MICHAEL, byBot.requestId, "Not from the supplier")).status).toBe("done");
    expect((await w.propose(APP, { bankAccount: usAccount })).r.status).toBe("done");
  });

  it("one change waits at a time, and asking for what is already on record is refused", async () => {
    const w = await world();
    const first = await w.propose(ANNA, { bankAccount: usAccount });
    const second = await w.propose(BEN, { bankAccount: newAccount });
    expect(codes(second.r)).toEqual(["BANK_CHANGE_WAITING"]);
    expect(second.r.status === "refused" && second.r.errors[0]!.message).toContain(first.requestId);
    expect((await w.approve(BEN, first.requestId)).status).toBe("done");
    expect(codes((await w.propose(BEN, { bankAccount: usAccount })).r)).toEqual(["BANK_DETAILS_UNCHANGED"]);
  });

  it("checks the account's numbers and says which field is wrong", async () => {
    const w = await world();
    const bad = async (bankAccount: object) => {
      const { r } = await w.propose(ANNA, { bankAccount: bankAccount as BankAccount });
      return r.status === "refused" ? r.errors.map((e) => `${e.code} ${e.field}`) : [];
    };
    expect(await bad({ ...usAccount, routingNumber: "021000022" })).toEqual(["BANK_DETAILS_INVALID details.bankAccount.routingNumber"]);
    expect(await bad({ ...gbIban, iban: "GB82WEST12345698765433" })).toEqual(["BANK_DETAILS_INVALID details.bankAccount.iban"]);
    expect(await bad({ ...gbIban, country: "FR" })).toEqual([
      "BANK_DETAILS_INVALID details.bankAccount.iban", "BANK_DETAILS_INVALID details.bankAccount.bic",
    ]);
    expect(await bad({ ...usAccount, accountName: " " })).toEqual(["BANK_DETAILS_INVALID details.bankAccount.accountName"]);
    expect(await bad({ ...usAccount, routingNumber: undefined })).toEqual(["BANK_DETAILS_INVALID details.bankAccount.routingNumber"]);
    expect(await bad({ ...gbIban, accountNumber: "12345678" })).toEqual(["BANK_DETAILS_INVALID details.bankAccount.iban"]);
    expect(await bad({ accountName: "X", country: "DE", accountNumber: "12345" })).toEqual(["BANK_DETAILS_INVALID details.bankAccount.bic"]);
    expect(await bad({ ...usAccount, currency: "XYZ" })).toEqual(["CURRENCY_UNKNOWN details.bankAccount.currency"]);
    expect(await bad({ ...usAccount, pin: "1234" })).toEqual(["BANK_DETAILS_INVALID details.bankAccount.pin"]);
    const none = await w.propose(ANNA, {});
    expect(none.r.status === "refused" && none.r.errors.map((e) => e.field)).toEqual(["details"]);
    expect(codes((await w.propose(ANNA, { bankAccount: usAccount }, { requestId: "not-a-uuid" })).r)).toEqual(["BANK_REQUEST_INVALID"]);
    // Nothing was asked, so nothing is held.
    expect(paymentHoldOf(await w.store.setup(), SUPPLIER)).toBeUndefined();
  });

  it("keeps identifiers in one form: capitals, no spaces or hyphens", async () => {
    const w = await world();
    const { requestId } = await w.propose(ANNA, { bankAccount: { ...gbIban, iban: "gb82 west 1234 5698 7654 32", bic: "nwbkgb2l" } });
    expect((await w.store.setup()).bankDetailsRequest(requestId)!.details.bankAccount).toEqual({
      accountName: "Supplier Ltd", country: "GB", iban: "GB82WEST12345698765432", bic: "NWBKGB2L",
    });
    expect(isIban("GB82WEST12345698765432")).toBe(true);
    expect(isRoutingNumber("021000021")).toBe(true);
  });
});

describe("deciding a change (CTL-7, AI-4)", () => {
  it("an approval by someone else, after a call-back to a number on file, makes version 1 and lifts the hold", async () => {
    const w = await world();
    const { requestId } = await w.propose(ANNA, { bankAccount: usAccount });
    const calledAt = w.justBefore();
    const r = await w.approve(BEN, requestId, {
      // The same digits as on file, however they are written.
      callBack: { calledBy: BEN, calledAt, phone: "1.918.555.0100" },
      secondFactor: { method: "face_id", verifiedAt: calledAt }, reason: "Confirmed with Jo",
    });
    expect(r, JSON.stringify(r)).toMatchObject({ status: "done", replay: false });
    const s = await w.store.setup();
    const decided = s.bankDetailsRequest(requestId)!;
    expect(decided).toMatchObject({
      state: "approved", decidedBy: BEN, decisionReason: "Confirmed with Jo",
      // The number as it was on file, and whose it is.
      callBack: { calledBy: BEN, calledAt, phone: JO_PHONE, contactId: JO },
      secondFactor: { method: "face_id", verifiedAt: calledAt },
    });
    expect(decided.decidedAt! > calledAt && decided.proposedAt < calledAt).toBe(true);
    expect(bankDetailsAt(s, SUPPLIER)).toEqual({
      partyId: SUPPLIER, version: 1, details: { bankAccount: usAccount }, requestId, proposedBy: ANNA, approvedBy: BEN,
      effectiveFrom: decided.decidedAt,
    });
    expect(paymentHoldOf(s, SUPPLIER)).toBeUndefined();
  });

  it("a second change makes version 2; version 1 stays, in effect until then", async () => {
    const w = await world();
    const one = await w.propose(ANNA, { bankAccount: usAccount });
    await w.approve(BEN, one.requestId);
    const two = await w.propose(BEN, { bankAccount: newAccount, remittanceAddress: { lines: ["PO Box 9"], city: "Tulsa", region: "OK", postalCode: "74101", country: "US" } });
    // Jo's number is still on file; the call is made after this second request.
    expect((await w.approve(ANNA, two.requestId, { callBack: { calledBy: ANNA, calledAt: w.justBefore(), phone: JO_PHONE } })).status).toBe("done");
    const s = await w.store.setup();
    const [v1, v2] = s.bankDetails(SUPPLIER).versions;
    expect([v1, v2].map((v) => [v?.version, v?.details.bankAccount?.accountNumber])).toEqual([[1, "123456789"], [2, "987654321"]]);
    expect(v2!.details.remittanceAddress).toEqual({ lines: ["PO Box 9"], city: "Tulsa", region: "OK", postalCode: "74101", country: "US" });
    expect(bankDetailsAt(s, SUPPLIER, v1!.effectiveFrom)?.version).toBe(1);
    expect(bankDetailsAt(s, SUPPLIER, v2!.effectiveFrom)?.version).toBe(2);
    expect(bankDetailsAt(s, SUPPLIER, "2026-12-03T20:00:00.000Z")).toBeUndefined();
    expect(bankDetailsAt(s, SUPPLIER)?.version).toBe(2);
  });

  it("whoever asked can't approve, nor can the person an asking agent belongs to; an agent or an app never decides", async () => {
    const w = await world();
    const byAnna = await w.propose(ANNA, { bankAccount: usAccount });
    expect(codes(await w.approve(ANNA, byAnna.requestId))).toEqual(["SELF_APPROVAL"]);
    expect(codes(await w.approve(BOT, byAnna.requestId))).toEqual(["AI_PROPOSE_ONLY"]);
    expect(codes(await w.approve(APP, byAnna.requestId))).toEqual(["NOT_AUTHORIZED"]);
    // Clerk has no manage_parties role.
    expect(codes(await w.approve(CLERK, byAnna.requestId))).toEqual(["NOT_AUTHORIZED"]);
    expect((await w.reject(ANNA, byAnna.requestId, "Withdrawn: typo")).status).toBe("done");
    // The categorizer belongs to Michael: Michael can't approve what it asked for.
    const byBot = await w.propose(BOT, { bankAccount: usAccount });
    expect(codes(await w.approve(MICHAEL, byBot.requestId))).toEqual(["SELF_APPROVAL"]);
    expect((await w.approve(BEN, byBot.requestId)).status).toBe("done");
  });

  it("an approval needs a call-back by someone other than whoever asked, after the request, to a number on file before it", async () => {
    const w = await world();
    const { requestId } = await w.propose(ANNA, { bankAccount: usAccount });
    const callBack = (x: object) => ({ callBack: { calledBy: BEN, calledAt: w.justBefore(), phone: JO_PHONE, ...x } });
    expect(codes(await w.approve(BEN, requestId, { callBack: undefined }))).toEqual(["CALL_BACK_REQUIRED"]);
    expect(codes(await w.approve(BEN, requestId, callBack({ calledBy: ANNA })))).toEqual(["SELF_APPROVAL"]);
    expect(codes(await w.approve(BEN, requestId, callBack({ calledBy: BOT })))).toEqual(["CALL_BACK_INVALID"]);
    expect(codes(await w.approve(BEN, requestId, callBack({ calledAt: "2026-12-03T19:59:00Z" })))).toEqual(["CALL_BACK_INVALID"]);
    expect(codes(await w.approve(BEN, requestId, callBack({ calledAt: "2026-12-04T09:00:00Z" })))).toEqual(["CALL_BACK_INVALID"]);
    expect(codes(await w.approve(BEN, requestId, callBack({ calledAt: "yesterday" })))).toEqual(["CALL_BACK_INVALID"]);
    expect(codes(await w.approve(BEN, requestId, callBack({ phone: "+1 918 555 0199" })))).toEqual(["CALL_BACK_NUMBER_NOT_ON_FILE"]);
    // Every digit counts: the number on file has the country code.
    expect(codes(await w.approve(BEN, requestId, callBack({ phone: "918 555 0100" })))).toEqual(["CALL_BACK_NUMBER_NOT_ON_FILE"]);
    // A number recorded after the request doesn't count, even on a contact that was there.
    await w.must({ type: "party.update", partyId: SUPPLIER, expectedVersion: 1, changes: { contacts: [
      { id: JO, name: "Jo Park", phone: JO_PHONE, roles: ["accounting"] }, { id: SAM, name: "Sam Ortiz", phone: "+1 918 555 0199", roles: [] },
    ] } });
    expect(codes(await w.approve(BEN, requestId, callBack({ phone: "+1 918 555 0199" })))).toEqual(["CALL_BACK_NUMBER_NOT_ON_FILE"]);
    expect(paymentHoldOf(await w.store.setup(), SUPPLIER)?.requestId).toBe(requestId);
    // The caller may be someone other than the approver.
    expect((await w.approve(BEN, requestId, callBack({ calledBy: MICHAEL }))).status).toBe("done");
  });

  it("a party with no number on file when the change was asked can't have it approved", async () => {
    const w = await world();
    await w.must({ type: "party.update", partyId: SUPPLIER, expectedVersion: 1, changes: { contacts: [] } });
    const { requestId } = await w.propose(ANNA, { bankAccount: usAccount });
    const r = await w.approve(BEN, requestId);
    expect(codes(r)).toEqual(["CALL_BACK_NUMBER_NOT_ON_FILE"]);
    expect(r.status === "refused" && r.errors[0]!.message).toMatch(/had no phone number on file.*reject it, record a number/);
  });

  it("a rejection says why, lifts the hold and changes nothing; a request is decided once", async () => {
    const w = await world();
    const { requestId } = await w.propose(ANNA, { bankAccount: usAccount });
    expect(codes(await w.reject(BEN, requestId))).toEqual(["REASON_REQUIRED"]);
    expect((await w.reject(BEN, requestId, "Jo says they never changed banks")).status).toBe("done");
    const s = await w.store.setup();
    expect(s.bankDetailsRequest(requestId)).toMatchObject({ state: "rejected", decidedBy: BEN, decisionReason: "Jo says they never changed banks" });
    expect(s.bankDetailsRequest(requestId)!.callBack).toBeUndefined();
    expect(paymentHoldOf(s, SUPPLIER)).toBeUndefined();
    expect(bankDetailsAt(s, SUPPLIER)).toBeUndefined();
    expect(codes(await w.approve(MICHAEL, requestId))).toEqual(["BANK_REQUEST_DECIDED"]);
    expect(codes(await w.reject(MICHAEL, requestId, "again"))).toEqual(["BANK_REQUEST_DECIDED"]);
  });

  it("a retry with the same key replays; another command under it is a conflict", async () => {
    const w = await world();
    const requestId = randomUUID();
    const command: SetupCommand = { type: "bankDetails.propose", requestId, partyId: SUPPLIER, details: { bankAccount: usAccount } };
    expect(await w.run(ANNA, command, "ask")).toMatchObject({ status: "done", replay: false });
    expect(await w.run(ANNA, command, "ask")).toMatchObject({ status: "done", replay: true });
    expect(codes(await w.run(ANNA, { ...command, details: { bankAccount: newAccount } }, "ask"))).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });
});

describe("reads for display", () => {
  it("mask account numbers and IBANs to their last four; bank codes and addresses show", () => {
    expect(maskPaymentDetails({ bankAccount: usAccount })).toEqual({ bankAccount: { ...usAccount, accountNumber: "••••6789" } });
    expect(maskPaymentDetails({ bankAccount: { ...gbIban, iban: "GB82WEST12345698765432" } }).bankAccount).toMatchObject({ iban: "GB••••5432", bic: "NWBKGB2L" });
    expect(maskPaymentDetails({ bankAccount: { ...usAccount, accountNumber: "1234" } }).bankAccount?.accountNumber).toBe("••••");
  });
});

describe("the payment hold, in the engine (CTL-7)", () => {
  /** A bill owed to the supplier, opened by a manual posting, and a payment to it. */
  async function owed(w: Awaited<ReturnType<typeof world>>) {
    const bill = { id: randomUUID(), entityId: US, partyId: SUPPLIER, controlAccountId: AP, subledger: "payables", currency: "USD", openedOn: "2026-12-03" };
    const r = await w.engine.submit(post("bill", [journal([line(A.supplies, 10000n), line(AP, -10000n, { partyId: SUPPLIER, subledgerRecordId: bill.id })])], { openItems: [bill], source: { type: "document.invoice.purchase" } }));
    if (r.status !== "posted") throw new Error(JSON.stringify(r));
    return bill;
  }
  const payment = (billId: string, key = "pay") => {
    const item = { id: randomUUID(), entityId: US, partyId: SUPPLIER, controlAccountId: AP, subledger: "payables", currency: "USD", openedOn: "2026-12-03", kind: "payment" };
    return post(key, [journal([line(AP, 10000n, { partyId: SUPPLIER, subledgerRecordId: item.id }), line(A.cash, -10000n, { partyId: SUPPLIER })])], {
      openItems: [item], paysParties: [SUPPLIER], source: { type: "money.out" },
      settlements: [{ id: randomUUID(), entityId: US, type: "cash", debitItemId: item.id, creditItemId: billId, amount: 10000n, functionalAmount: 10000n, date: "2026-12-03" }],
    });
  };

  it("refuses a payment to a held party, and a settlement of its items, naming the request; a release goes ahead", async () => {
    const w = await world();
    const bill = await owed(w);
    // A payment on account, before the hold.
    const early = payment(bill.id, "early");
    const unapplied = await w.engine.submit({ ...early, settlements: [] });
    expect(unapplied.status).toBe("posted");
    const { requestId } = await w.propose(ANNA, { bankAccount: usAccount });

    const pay = await w.engine.submit(payment(bill.id));
    expect(codes(pay)).toEqual(["PAYMENT_HOLD"]);
    expect(pay.status === "refused" && pay.errors[0]!.message).toBe(
      `Supplier Inc is on payment hold: a change to its bank details waits for a decision. Approve or reject that change (request ${requestId}) before paying or settling anything of theirs`);
    // Paying out alone, with nothing settled, is refused too.
    expect(codes(await w.engine.submit({ ...payment(bill.id, "on-account"), settlements: [] }))).toEqual(["PAYMENT_HOLD"]);
    // Settling the bill with the payment made before the hold: refused under the locks, where the items' party is read.
    const settle = await w.engine.submit(post("apply", [], { source: { type: "settlement" }, settlements: [
      { id: randomUUID(), entityId: US, type: "cash", debitItemId: early.openItems![0]!.id, creditItemId: bill.id, amount: 10000n, functionalAmount: 10000n, date: "2026-12-03" },
    ] }));
    expect(codes(settle)).toEqual(["PAYMENT_HOLD"]);
    // A bill from them still posts: the hold is on payment.
    const bill2 = { ...bill, id: randomUUID() };
    expect((await w.engine.submit(post("bill2", [journal([line(A.supplies, 500n), line(AP, -500n, { partyId: SUPPLIER, subledgerRecordId: bill2.id })])], { openItems: [bill2], source: { type: "document.invoice.purchase" } }))).status).toBe("posted");

    await w.approve(BEN, requestId);
    expect((await w.engine.submit(payment(bill.id))).status).toBe("posted");
  });

  it("a release of a settlement goes ahead while the party is held", async () => {
    const w = await world();
    const bill = await owed(w);
    const paid = payment(bill.id);
    expect((await w.engine.submit(paid)).status).toBe("posted");
    await w.propose(ANNA, { bankAccount: usAccount });
    const st = paid.settlements![0]!;
    const release = await w.engine.submit(post("release", [], { source: { type: "settlement.release" }, settlements: [
      { ...st, id: randomUUID(), amount: -st.amount, functionalAmount: -st.functionalAmount, releasesSettlementId: st.id },
    ] }));
    expect(release.status).toBe("posted");
  });

  it("refuses under the locks when the hold starts after validation", async () => {
    const w = await world();
    const bill = await owed(w);
    const commit = w.store.commit.bind(w.store);
    let asked = false;
    w.store.commit = async (plan, work) => {
      if (!asked && plan.keys.some((k) => k.key === "pay")) {
        asked = true;
        expect((await w.propose(ANNA, { bankAccount: usAccount })).r.status).toBe("done");
      }
      return commit(plan, work);
    };
    expect(codes(await w.engine.submit(payment(bill.id)))).toEqual(["PAYMENT_HOLD"]);
    expect(asked).toBe(true);
    expect(w.store.allSettlements()).toHaveLength(0);
  });

  it("an agent's payment proposed before the hold is refused when a person releases it during the hold", async () => {
    const w = await world();
    const bill = await owed(w);
    const proposed = await w.engine.submit({ ...payment(bill.id), principalId: BOT });
    if (proposed.status !== "proposed") throw new Error(JSON.stringify(proposed));
    const { requestId } = await w.propose(ANNA, { bankAccount: usAccount });
    w.store.addPrincipal({ id: "p-approver", kind: "person", name: "Approver", roles: ["approve_journals"] });
    expect(codes(await w.engine.approve(proposed.proposalId, "p-approver"))).toEqual(["PAYMENT_HOLD"]);
    await w.reject(BEN, requestId, "Phishing");
    expect((await w.engine.approve(proposed.proposalId, "p-approver")).status).toBe("posted");
  });

  it("an empty list of parties paid hashes as none", async () => {
    const w = await world();
    const bill = await owed(w);
    const r1 = await w.engine.submit(post("plain", [journal([line(A.supplies, 1n), line(A.cash, -1n)])]));
    const r2 = await w.engine.submit(post("plain", [journal([line(A.supplies, 1n), line(A.cash, -1n)])], { paysParties: [] }));
    expect(r1.status).toBe("posted");
    expect(r2).toMatchObject({ status: "posted", replay: true });
    // Naming a party is another request under the same key.
    expect(codes(await w.engine.submit(post("plain", [journal([line(A.supplies, 1n), line(A.cash, -1n)])], { paysParties: [bill.partyId] })))).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });
});
