// CTL-7 on Postgres: bank-detail requests and versions round-trip exactly as
// the memory store keeps them, a payment's commit reads its party's hold under
// the locks, and the audit chain stays whole. Nothing in the audit log or in an
// error gives back an account number. The guards themselves are in
// 057_bank_details.sql, as flexy_app.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { CommandEngine, hashOf, requestHashInput, verifyAuditChains, type BankAccount, type BankDetailsRequest, type SetupCommand } from "@flexy/ledger";
import { PaymentService } from "@flexy/documents";
import { appTransaction, loadSetup, PgDocumentStore } from "../src";
import { saveBankDetailsChange } from "../src/bank-details";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

const account: BankAccount = { accountName: "Supplier Inc", country: "US", routingNumber: "021000021", accountNumber: "123456789", accountType: "checking" };
const newer: BankAccount = { ...account, routingNumber: "011000015", accountNumber: "987654321" };

/** A supplier with a contact whose number is on file, a payables account, and two people who manage parties. */
async function supplier(o: Org) {
  const x = { ap: randomUUID(), party: randomUUID(), jo: randomUUID(), anna: randomUUID(), ben: randomUUID() };
  const commands = new CommandEngine(o.store);
  const run = async (command: SetupCommand) => {
    const r = await commands.execute({ key: randomUUID(), principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await run({ type: "principal.create", principal: { id: x.anna, kind: "person", name: "Anna", roles: ["manage_parties"] } });
  await run({ type: "principal.create", principal: { id: x.ben, kind: "person", name: "Ben", roles: ["manage_parties"] } });
  await run({ type: "account.create", account: { id: x.ap, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
  await run({ type: "party.create", party: {
    id: x.party, name: "Supplier Inc", roles: [{ role: "supplier", controlAccountId: x.ap, termsDays: 30 }],
    contacts: [{ id: x.jo, name: "Jo Park", phone: "+1 918 555 0100", roles: ["accounting"] }],
  } });
  return x;
}

/**
 * The commands a change goes through, on whichever store, with a clock that moves a minute per reading. Michael
 * first records Jo's new number, so both stores have the audit entry that says who put it on file.
 */
function changes(x: Awaited<ReturnType<typeof supplier>>, requests: { one: string; two: string }, michael: string): { principalId: string; command: SetupCommand; key: string }[] {
  return [
    { key: "phone", principalId: michael, command: { type: "party.update", partyId: x.party, expectedVersion: 1, changes: {
      contacts: [{ id: x.jo, name: "Jo Park", phone: "+1 918 555 0177", roles: ["accounting"] }] } } },
    { key: "ask-1", principalId: x.anna, command: { type: "bankDetails.propose", requestId: requests.one, partyId: x.party, details: { bankAccount: account }, reason: "New bank letter" } },
    { key: "ok-1", principalId: x.ben, command: {
      type: "bankDetails.decide", requestId: requests.one, decision: "approve",
      callBack: { calledBy: x.ben, calledAt: "2026-12-03T20:06:30Z", phone: "19185550177" }, secondFactor: { method: "face_id", verifiedAt: "2026-12-03T20:06:40Z" },
    } },
    { key: "ask-2", principalId: x.ben, command: { type: "bankDetails.propose", requestId: requests.two, partyId: x.party, details: { bankAccount: newer } } },
    { key: "no-2", principalId: x.anna, command: { type: "bankDetails.decide", requestId: requests.two, decision: "reject", reason: "Jo says no change" } },
  ];
}

function clock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 3, 20, 0, 0) + 2 * 60_000 * tick++).toISOString();
}

if (!DATABASE_URL) {
  describe("Bank details on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Bank details on Postgres (CTL-7)", () => {
    it("requests and versions read back exactly as the memory store keeps them", async () => {
      const o = await newOrg(db.pool);
      const x = await supplier(o);
      // The memory twin starts from the same setup, read from Postgres.
      const memory = await appTransaction(db.pool, o.orgId, (c) => loadSetup(c, o.orgId), { readOnly: true });
      const requests = { one: randomUUID(), two: randomUUID() };
      const pg = new CommandEngine(o.store, { now: clock() });
      const mem = new CommandEngine(memory, { now: clock() });
      for (const step of changes(x, requests, o.ids.michael!)) {
        const a = await pg.execute(step);
        const b = await mem.execute(step);
        expect([step.key, a.status, b.status]).toEqual([step.key, "done", "done"]);
      }
      const s = await o.store.setup();
      expect(s.bankDetails(x.party)).toEqual(memory.bankDetails(x.party));
      expect(s.bankDetailsRequest(requests.one)).toMatchObject({
        state: "approved", decidedBy: x.ben, callBack: { calledBy: x.ben, calledAt: "2026-12-03T20:06:30.000Z", phone: "+1 918 555 0177", contactId: x.jo },
        secondFactor: { method: "face_id", verifiedAt: "2026-12-03T20:06:40.000Z" },
        phonesOnFile: [{ contactId: x.jo, phone: "+1 918 555 0177", recordedBy: o.ids.michael, recordedAt: "2026-12-03T20:02:00.000Z" }],
      });
      expect(s.bankDetails(x.party).versions).toEqual([{
        partyId: x.party, version: 1, details: { bankAccount: account }, requestId: requests.one, proposedBy: x.anna, approvedBy: x.ben,
        effectiveFrom: s.bankDetailsRequest(requests.one)!.decidedAt,
      }]);
      expect(s.bankDetailsRequest(requests.two)).toMatchObject({ state: "rejected", decidedBy: x.anna, decisionReason: "Jo says no change" });
      // A retry replays; the audit chain is whole and keeps the numbers masked.
      expect(await pg.execute(changes(x, requests, o.ids.michael!)[1]!)).toMatchObject({ status: "done", replay: true });
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads).ok).toBe(true);
      const { rows } = await db.owner.query("select new_value::text as v from audit_log where org_id = $1 and command like 'bankDetails.%'", [o.orgId]);
      expect(rows).toHaveLength(4);
      expect(rows.map((r) => String(r.v)).join()).not.toMatch(/123456789|987654321/);
    });

    it("the stored audit row gives back no account number: its request hash is over the masked details (review of #129, B1)", async () => {
      const o = await newOrg(db.pool);
      const x = await supplier(o);
      const uk: BankAccount = { accountName: "Supplier Ltd", country: "GB", sortCode: "601613", accountNumber: "31926819" };
      const command: SetupCommand = { type: "bankDetails.propose", requestId: randomUUID(), partyId: x.party, details: { bankAccount: uk } };
      expect((await new CommandEngine(o.store).execute({ key: "ask-uk", principalId: x.anna, command })).status).toBe("done");
      const { rows: [row] } = await db.owner.query(
        "select request_hash, key_scope, target_id, new_value::text as v from audit_log where org_id = $1 and request_key = 'ask-uk'", [o.orgId]);
      expect(String(row!.v)).not.toContain("31926819");
      // The hash is taken over an input that holds the last four digits only.
      const input = requestHashInput(String(row!.key_scope), command);
      expect(JSON.stringify(input)).not.toContain("31926819");
      expect(input).toMatchObject({ command: { details: { bankAccount: { accountNumber: "••••6819", sortCode: "601613" } } } });
      expect(row!.request_hash).toBe(hashOf(input));
      // The review's attack: try every first four digits against the stored row.
      const tries = Array.from({ length: 10_000 }, (_, n) => `${String(n).padStart(4, "0")}6819`);
      const found = tries.find((candidate) => hashOf({ keyScope: String(row!.key_scope), command: { ...command, details: { bankAccount: { ...uk, accountNumber: candidate } } } }) === row!.request_hash);
      expect(found).toBeUndefined();
      // A retry with other hidden digits is still refused; the same one replays.
      const retry = (accountNumber: string) => new CommandEngine(o.store).execute({ key: "ask-uk", principalId: x.anna, command: { ...command, details: { bankAccount: { ...uk, accountNumber } } } });
      expect(await retry("31926819")).toMatchObject({ status: "done", replay: true });
      expect(await retry("99996819")).toMatchObject({ status: "refused", errors: [{ code: "IDEMPOTENCY_CONFLICT" }] });
    });

    it("a row the database refuses comes back without the row: the error holds no details (review of #129, N3)", async () => {
      const o = await newOrg(db.pool);
      const x = await supplier(o);
      const requestId = randomUUID();
      expect((await new CommandEngine(o.store, { now: () => "2026-12-03T20:00:00.000Z" }).execute({
        key: "ask", principalId: x.anna, command: { type: "bankDetails.propose", requestId, partyId: x.party, details: { bankAccount: account } },
      })).status).toBe("done");
      const asked = (await o.store.setup()).bankDetailsRequest(requestId)!;
      // A store bug, or clock skew: a call-back dated before the request. The table's check refuses it.
      const decided: BankDetailsRequest = {
        ...asked, state: "approved", decidedBy: x.ben, decidedAt: "2026-12-03T20:30:00.000Z",
        callBack: { calledBy: x.ben, calledAt: "2026-12-03T19:00:00.000Z", phone: "+1 918 555 0100", contactId: x.jo },
      };
      const refusal = (e: unknown) => {
        expect(e).toBeInstanceOf(Error);
        expect(e).toMatchObject({ code: "23514", constraint: "bank_details_request_called_between" });
        expect(JSON.stringify({ ...(e as object), message: (e as Error).message, stack: (e as Error).stack })).not.toContain("123456789");
        expect((e as { detail?: unknown }).detail).toBeUndefined();
        expect((e as Error).cause).toBeUndefined();
      };
      const save = (c: Parameters<typeof saveBankDetailsChange>[0]) => saveBankDetailsChange(c, o.orgId, { kind: "bankDetailsRequest", request: decided });
      // As flexy_app, row security keeps the row out of the error already; as a role it doesn't bind, only the store does.
      refusal(await appTransaction(db.pool, o.orgId, save).then(() => undefined, (e: unknown) => e));
      refusal(await save(db.owner).then(() => undefined, (e: unknown) => e));
    });

    it("a payment's commit reads the hold under its locks, as the memory store does", async () => {
      const o = await newOrg(db.pool);
      const x = await supplier(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const payments = new PaymentService(docs, o.engine);
      const pay = (key: string) => payments.record({
        key, principalId: o.ids.michael!, entityId: o.ids.us!, partyId: x.party, role: "supplier", direction: "out",
        date: "2026-12-03", currency: "USD", amount: "100.00", via: { accountId: o.ids.cash! },
      });
      const commands = new CommandEngine(o.store, { now: () => "2026-12-03T20:00:00.000Z" });
      const ask = await commands.execute({ key: "ask", principalId: x.anna, command: { type: "bankDetails.propose", requestId: randomUUID(), partyId: x.party, details: { bankAccount: account } } });
      expect(ask.status).toBe("done");
      const held = await pay("pay-1");
      expect(held.status === "refused" && held.errors.map((e) => e.code)).toEqual(["PAYMENT_HOLD"]);

      // A change asked after the payment was checked, before it committed: refused under the locks.
      const fresh = await newOrg(db.pool);
      const y = await supplier(fresh);
      const freshPayments = new PaymentService(new PgDocumentStore(db.pool, fresh.orgId), fresh.engine);
      const commit = fresh.store.commit.bind(fresh.store);
      let asked = false;
      fresh.store.commit = async (plan, work) => {
        if (!asked && plan.keys.some((k) => k.key === "pay-2")) {
          asked = true;
          const r = await new CommandEngine(fresh.store, { now: () => "2026-12-03T20:00:00.000Z" }).execute({
            key: "ask", principalId: y.anna, command: { type: "bankDetails.propose", requestId: randomUUID(), partyId: y.party, details: { bankAccount: account } },
          });
          expect(r.status).toBe("done");
        }
        return commit(plan, work);
      };
      const raced = await freshPayments.record({
        key: "pay-2", principalId: fresh.ids.michael!, entityId: fresh.ids.us!, partyId: y.party, role: "supplier", direction: "out",
        date: "2026-12-03", currency: "USD", amount: "100.00", via: { accountId: fresh.ids.cash! },
      });
      expect(asked).toBe(true);
      expect(raced.status === "refused" && raced.errors.map((e) => e.code)).toEqual(["PAYMENT_HOLD"]);
      const { rows } = await db.owner.query("select count(*)::int as n from journal where org_id = $1", [fresh.orgId]);
      expect(rows[0]!.n).toBe(0);
    });
  });
}
