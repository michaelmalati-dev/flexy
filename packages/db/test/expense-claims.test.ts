// Expense claims on Postgres (DOC-15). Mileage rates and the employee's
// sign-in round-trip as audited setup; a claim posts to the cent, exactly as
// in the memory store, and its own employee can't approve it; it is repaid in
// two parts; and the claims account ties to its open items.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { CommandEngine, checkInvariants, standingMileageRates, verifyAuditChains, type CommandResult, type PostingResult, type SetupCommand } from "@flexy/ledger";
import { DocumentService, PaymentService, type DocumentResult, type DraftLineInput, type MoneyRequest, type MoneyResult } from "@flexy/documents";
import { PgDocumentStore, type SqlPool } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, taxSetup, type Org } from "./support";

function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(show(r));
  return r;
}
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(show(r));
  return r;
}
function codes(r: DocumentResult | MoneyResult | PostingResult | CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function show(x: unknown): string {
  return JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
}

/** The claims' clock: rates are dated against it, and a trip can't be approved before it happens. */
const NOW = "2026-12-31T20:00:00.000Z";

/** The memory tests' claims setup, with IDs of its own: Ann signs in and holds the approval role; Bob has no login. */
async function claims(o: Org, pool: SqlPool) {
  const c = {
    claims: randomUUID(), lodging: randomUUID(), fares: randomUUID(), mileage: randomUUID(), vatIn: randomUUID(),
    ann: randomUUID(), bob: randomUUID(), annLogin: randomUUID(),
  };
  let n = 0;
  const commands = new CommandEngine(o.store, { now: () => NOW });
  const run = (command: SetupCommand, principalId = o.ids.michael!) => commands.execute({ key: `claims-${n++}`, principalId, command });
  const must = async (command: SetupCommand) => {
    const r = await run(command);
    if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`);
  };
  const account = (id: string, code: string, name: string, type: "expense" | "asset" | "liability" = "expense", extra: object = {}) =>
    must({ type: "account.create", account: { id, code, name, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } });
  await must({ type: "principal.create", principal: { id: c.annLogin, kind: "person", name: "Ann Lee", roles: ["approve_journals"] } });
  await account(c.claims, "2150", "Employee claims payable", "liability", { controlSubledger: "employee_claims" });
  await account(c.lodging, "6420", "Lodging");
  await account(c.fares, "6430", "Fares");
  await account(c.mileage, "6410", "Mileage");
  await account(c.vatIn, "1500", "VAT recoverable", "asset");
  await must({ type: "party.create", party: { id: c.ann, name: "Ann Lee", roles: [{ role: "employee", controlAccountId: c.claims, termsDays: 14, principalId: c.annLogin }] } });
  await must({ type: "party.create", party: { id: c.bob, name: "Bob Ray", roles: [{ role: "employee", controlAccountId: c.claims, termsDays: 14, noSignIn: true }] } });
  await taxSetup(o);
  await must({ type: "taxCode.create", code: "VAT20", name: "VAT 20%", kind: "taxable", components: [
    { id: "vat", name: "VAT", authority: "HMRC", accountId: c.vatIn, rates: [{ from: "2020-01-01", rate: "0.20" }] }] });
  await must({ type: "mileageRate.add", rate: { entityId: o.ids.us!, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01" } });
  await must({ type: "mileageRate.add", rate: { entityId: o.ids.us!, unit: "mi", currency: "USD", rate: "0.70", from: "2026-12-15" } });

  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine, { now: () => NOW });
  const payments = new PaymentService(docs, o.engine);
  const lines: DraftLineInput[] = [
    { accountId: c.lodging, description: "Hotel, two nights", quantity: "2", unitPrice: "119.99", taxCode: "VAT20", receipt: "att-hotel-0412" },
    { accountId: c.fares, description: "Taxi to the airport", quantity: "1", unitPrice: "23.45", receipt: "att-taxi-0413" },
    { accountId: c.mileage, description: "Client visit", quantity: "123.4", mileage: { unit: "mi", tripDate: "2026-12-10" } },
  ];
  const claim = (l: DraftLineInput[] = lines, partyId = c.ann) => service.saveDraft({
    kind: "expense_claim", direction: "purchase", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId, documentDate: "2026-12-18" }, lines: l,
  });
  const itemOf = async (documentId: string) => (await docs.openItemsFor(documentId))[0]!.item.id;
  const pay = (key: string, amount: string, itemId: string, extra: Partial<MoneyRequest> = {}) => payments.record({
    key, principalId: o.ids.michael!, entityId: o.ids.us!, partyId: c.ann, role: "employee", direction: "out", date: "2026-12-22", currency: "USD", amount,
    via: { accountId: o.ids.cash! }, applications: [{ itemId, amount }], ...extra,
  });
  /** The claims account equals the open home-currency value of its items (CLS-11). */
  const tiesOut = async () => {
    const items = (await docs.openItems({ entityId: o.ids.us! })).filter((i) => i.item.controlAccountId === c.claims);
    expect(items.reduce((t, i) => t + i.openFunctional, 0n)).toBe(await docs.accountBalance(o.ids.us!, c.claims));
    expect(checkInvariants(await o.store.reader())).toEqual([]);
  };
  return { ...c, run, must, docs, service, payments, lines, claim, itemOf, pay, tiesOut };
}

if (!DATABASE_URL) {
  describe("Expense claims on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: expense claims (DOC-15)", () => {
    it("keeps mileage rates and the employee's sign-in as audited setup, as the memory store does", async () => {
      const o = await newOrg(db.pool);
      const c = await claims(o, db.pool);
      const s = await o.store.setup();
      expect(s.mileageRates(o.ids.us!)).toEqual([
        { entityId: o.ids.us!, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01", revision: 1 },
        { entityId: o.ids.us!, unit: "mi", currency: "USD", rate: "0.7", from: "2026-12-15", revision: 1 },
      ]);
      expect(s.mileageRates(o.ids.uk!)).toEqual([]);
      expect(s.party(c.ann)!.roles).toEqual([{ role: "employee", controlAccountId: c.claims, termsDays: 14, principalId: c.annLogin }]);
      expect(s.party(c.bob)!.roles).toEqual([{ role: "employee", controlAccountId: c.claims, termsDays: 14, noSignIn: true }]);
      // An access manager, who can't edit parties, records a sign-in with its own command, and clears it (S8).
      const access = randomUUID(), cy = randomUUID();
      await c.must({ type: "principal.create", principal: { id: access, kind: "person", name: "Access manager", roles: ["manage_access"] } });
      await c.must({ type: "party.create", party: { id: cy, name: "Cy Park", roles: [{ role: "employee", controlAccountId: c.claims, termsDays: 14 }] } });
      const signIn = (extra: { principalId?: string; noSignIn?: true }) => c.run({ type: "party.setSignIn", partyId: cy, ...extra }, access);
      expect((await signIn({ noSignIn: true })).status).toBe("done");
      expect((await o.store.setup()).party(cy)!.roles).toEqual([{ role: "employee", controlAccountId: c.claims, termsDays: 14, noSignIn: true }]);
      expect((await signIn({ principalId: c.annLogin })).status).toBe("done");
      expect((await o.store.setup()).party(cy)!).toMatchObject({ version: 3, roles: [{ role: "employee", controlAccountId: c.claims, termsDays: 14, principalId: c.annLogin }] });
      expect((await signIn({})).status).toBe("done");
      expect((await o.store.setup()).party(cy)!.roles).toEqual([{ role: "employee", controlAccountId: c.claims, termsDays: 14 }]);
      expect((await o.store.loadAuditEntries()).filter((e) => e.command === "party.setSignIn").map((e) => [e.principalId, e.oldValue, e.newValue])).toEqual([
        [access, { principalId: null, noSignIn: false }, { principalId: null, noSignIn: true }],
        [access, { principalId: null, noSignIn: true }, { principalId: c.annLogin, noSignIn: false }],
        [access, { principalId: c.annLogin, noSignIn: false }, { principalId: null, noSignIn: false }],
      ]);
      // A rate in force is never changed: a change is a rate from a later date.
      expect(codes(await c.run({ type: "mileageRate.add", rate: { entityId: o.ids.us!, unit: "mi", currency: "USD", rate: "0.66", from: "2026-06-01" } }))).toEqual(["MILEAGE_RATE_DATE"]);
      // One not yet in force is replaced, or withdrawn, with a reason, as a new revision.
      const add = (rate: string, from: string, reason?: string): SetupCommand => ({ type: "mileageRate.add", rate: { entityId: o.ids.us!, unit: "mi", currency: "USD", rate, from }, reason });
      await c.must(add("0.70", "2072-01-01"));
      await c.must(add("0.70", "2027-01-01"));
      await c.must(add("0.725", "2027-01-01", "Typed 0.70 for 0.725"));
      await c.must({ type: "mileageRate.withdraw", entityId: o.ids.us!, unit: "mi", currency: "USD", from: "2072-01-01", reason: "Typed 2072 for 2027" });
      const after = await o.store.setup();
      // Every revision reads back with its reason, as the commands wrote it; the latest on each date stands.
      expect(after.mileageRates(o.ids.us!).map((r) => [r.from, r.revision, r.rate ?? null, r.reason ?? null])).toEqual([
        ["2026-01-01", 1, "0.655", null], ["2026-12-15", 1, "0.7", null], ["2027-01-01", 1, "0.7", null],
        ["2027-01-01", 2, "0.725", "Typed 0.70 for 0.725"], ["2072-01-01", 1, "0.7", null], ["2072-01-01", 2, null, "Typed 2072 for 2027"],
      ]);
      expect(standingMileageRates(after.mileageRates(o.ids.us!)).map((r) => [r.from, r.rate])).toEqual([["2026-01-01", "0.655"], ["2026-12-15", "0.7"], ["2027-01-01", "0.725"]]);
      const { entries: audit, heads } = await o.store.loadAuditChains();
      expect(audit.filter((e) => e.command === "mileageRate.add").map((e) => e.newValue).slice(0, 2)).toEqual([
        { entityId: o.ids.us!, unit: "mi", currency: "USD", rate: "0.655", from: "2026-01-01", revision: 1 },
        { entityId: o.ids.us!, unit: "mi", currency: "USD", rate: "0.7", from: "2026-12-15", revision: 1 },
      ]);
      expect(verifyAuditChains(audit, heads).ok).toBe(true);
      const { rows } = await db.owner.query(
        "select valid_from::text, revision, rate::text, reason from mileage_rate where org_id = $1 order by valid_from, revision", [o.orgId]);
      expect(rows).toEqual([
        { valid_from: "2026-01-01", revision: 1, rate: "0.655000000000", reason: null },
        { valid_from: "2026-12-15", revision: 1, rate: "0.700000000000", reason: null },
        { valid_from: "2027-01-01", revision: 1, rate: "0.700000000000", reason: null },
        { valid_from: "2027-01-01", revision: 2, rate: "0.725000000000", reason: "Typed 0.70 for 0.725" },
        { valid_from: "2072-01-01", revision: 1, rate: "0.700000000000", reason: null },
        { valid_from: "2072-01-01", revision: 2, rate: null, reason: "Typed 2072 for 2027" },
      ]);
      // A reason Postgres couldn't keep is refused with a code, as on the memory store, and nothing is written (S9).
      for (const reason of ["Typo\u0000", "Typo \ud800"]) {
        expect(codes(await c.run(add("0.73", "2027-01-01", reason)))).toEqual(["REASON_INVALID"]);
        expect(codes(await c.run({ type: "mileageRate.withdraw", entityId: o.ids.us!, unit: "mi", currency: "USD", from: "2027-01-01", reason }))).toEqual(["REASON_INVALID"]);
      }
      expect((await db.owner.query("select count(*)::int as n from mileage_rate where org_id = $1", [o.orgId])).rows).toEqual([{ n: 6 }]);
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads).ok).toBe(true);
    });

    it("posts a claim to the cent, with its receipts and distance, and refuses its own employee's approval", async () => {
      const o = await newOrg(db.pool);
      const c = await claims(o, db.pool);
      const d = saved(await c.claim());
      const v = (await c.docs.loadVersion(d.documentId, 1))!;
      expect(v.lines.map((l) => [l.quantity, l.unitPrice, l.amount, l.receipt ?? null, l.mileage ?? null])).toEqual([
        ["2", "119.99", 23998n, "att-hotel-0412", null],
        ["1", "23.45", 2345n, "att-taxi-0413", null],
        ["123.4", "0.655", 8083n, null, { unit: "mi", tripDate: "2026-12-10" }],
      ]);
      expect(codes(await c.service.approve(d.documentId, 1, c.annLogin))).toEqual(["SELF_APPROVAL"]);
      const a = saved(await c.service.approve(d.documentId, 1, o.ids.controller!));
      expect(a.record.number).toBe("EXP-000001");
      const j = (await c.docs.loadJournal(a.record.journalIds[0]!))!;
      expect(j.lines.map((l) => [l.accountId, l.functionalAmount, l.quantity ?? null, l.quantityScale ?? null, l.unit ?? null])).toEqual([
        [c.claims, -39226n, null, null, null], [c.lodging, 23998n, null, null, null], [c.fares, 2345n, null, null, null],
        [c.mileage, 8083n, 12340n, 2, "mi"], [c.vatIn, 4800n, null, null, null],
      ]);
      expect(j.lines[0]).toMatchObject({ partyId: c.ann, subledgerKind: "employee_claims" });
      const items = await c.docs.openItemsFor(d.documentId);
      expect(items.map((i) => [i.item.subledger, i.item.partyId, i.item.dueDate, i.original, i.open])).toEqual([["employee_claims", c.ann, "2027-01-01", -39226n, -39226n]]);
      // An AI agent's approval of another claim waits; Ann can't release it either.
      const other = saved(await c.claim(c.lines.slice(1, 2)));
      const p = await c.service.approve(other.documentId, 1, o.ids.bot!);
      if (p.status !== "proposed") throw new Error(show(p));
      expect(codes(await o.engine.approve(p.proposalId, c.annLogin))).toEqual(["SELF_APPROVAL"]);
      expect((await o.engine.approve(p.proposalId, o.ids.controller!)).status).toBe("posted");
      await c.tiesOut();
    });

    it("repays a claim in two parts, refuses another employee's payment, and unapproves and voids cleanly", async () => {
      const o = await newOrg(db.pool);
      const c = await claims(o, db.pool);
      const d = saved(await c.claim());
      saved(await c.service.approve(d.documentId, 1, o.ids.controller!));
      const item = await c.itemOf(d.documentId);
      expect(codes(await c.pay("to-bob", "10.00", item, { partyId: c.bob }))).toEqual(["SETTLEMENT_INVALID"]);
      expect(codes(await c.pay("own", "10.00", item, { principalId: c.annLogin }))).toEqual(["SELF_APPROVAL"]);
      posted(await c.pay("pay-1", "200.00", item));
      expect((await c.service.settlementState(d.documentId))!.state).toBe("part_paid");
      posted(await c.pay("pay-2", "192.26", item));
      expect((await c.service.settlementState(d.documentId))!.state).toBe("paid");
      expect(await c.docs.accountBalance(o.ids.us!, c.claims)).toBe(0n);
      await c.tiesOut();

      // Another claim, unapproved and voided: the distance and every amount come back to nil.
      const e = saved(await c.claim());
      saved(await c.service.approve(e.documentId, 1, o.ids.controller!));
      saved(await c.service.unapprove(e.documentId, 1, o.ids.controller!));
      saved(await c.service.approve(e.documentId, 1, o.ids.controller!));
      expect(saved(await c.service.void(e.documentId, 1, o.ids.controller!)).record).toMatchObject({ status: "voided", number: "EXP-000002" });
      const { rows } = await db.owner.query(
        `select coalesce(sum(quantity), 0)::text as miles, coalesce(sum(functional_amount), 0)::text as amount
           from journal_line where org_id = $1 and account_id = $2`, [o.orgId, c.mileage]);
      expect(rows).toEqual([{ miles: "12340", amount: "8083" }]);
      await c.tiesOut();
    });

    it("refuses a line that leaves off its item's party, Ann's own correction of her claim, and her release of its payment (B1, B2, S2)", async () => {
      const o = await newOrg(db.pool);
      const c = await claims(o, db.pool);
      const d = saved(await c.claim(c.lines.slice(1, 2)));
      saved(await c.service.approve(d.documentId, 1, o.ids.controller!));
      const item = await c.itemOf(d.documentId);
      // Ann pays her own claim with a line that names her item and no party.
      const bare = await o.engine.submit({ mode: "post", key: "bare", principalId: c.annLogin, source: { type: "payment" }, module: "payables", journals: [{
        entityId: o.ids.us!, effectiveDate: "2026-12-22", lines: [
          { accountId: c.claims, amount: 2345n, subledgerRecordId: item }, { accountId: o.ids.cash!, amount: -2345n }] }] });
      expect(codes(bare)).toEqual(["SUBLEDGER_MISMATCH", "SELF_APPROVAL"]);
      // A new receipt posts nothing, and it is still hers to leave alone.
      const correct = (principalId: string, receipt: string) => c.service.correct({
        documentId: d.documentId, expectedVersion: 1, kind: "expense_claim", direction: "purchase", principalId,
        header: { entityId: o.ids.us!, partyId: c.ann, documentDate: "2026-12-18" }, lines: [{ ...c.lines[1]!, receipt }],
      });
      expect(codes(await correct(c.annLogin, "att-some-other-receipt"))).toEqual(["SELF_APPROVAL"]);
      expect(saved(await correct(o.ids.controller!, "att-taxi-0413-v2")).current.lines[0]!.receipt).toBe("att-taxi-0413-v2");
      const paid = posted(await c.pay("pay", "23.45", item));
      const release = (key: string, principalId: string) => c.payments.release({ key, principalId, settlementId: paid.settlementIds[0]!, date: "2026-12-23" });
      expect(codes(await release("own", c.annLogin))).toEqual(["SELF_APPROVAL"]);
      expect((await c.service.settlementState(d.documentId))!.state).toBe("paid");
      posted(await release("other", o.ids.michael!));
      expect((await c.service.settlementState(d.documentId))!.state).toBe("unpaid");
      await c.tiesOut();
    });

    it("holds back only claims while an employee's sign-in is unknown, and keeps the rule for a known login on receivables (decision 1)", async () => {
      const o = await newOrg(db.pool);
      const c = await claims(o, db.pool);
      const cy = randomUUID();
      const customer = { role: "customer" as const, controlAccountId: o.ids.receivables!, termsDays: 30 };
      await c.must({ type: "party.create", party: { id: cy, name: "Cy Park", roles: [customer, { role: "employee", controlAccountId: c.claims, termsDays: 14 }] } });
      /** A sale of 10.00 to a customer, straight through the engine. */
      const sale = (key: string, principalId: string, partyId: string) => {
        const id = randomUUID();
        return o.engine.submit({
          mode: "post", key, principalId, source: { type: "import" }, module: "receivables",
          openItems: [{ id, entityId: o.ids.us!, partyId, controlAccountId: o.ids.receivables!, subledger: "receivables", currency: "USD", openedOn: "2026-12-03" }],
          journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [
            { accountId: o.ids.receivables!, amount: 1000n, partyId, subledgerRecordId: id }, { accountId: o.ids.software!, amount: -1000n }] }],
        });
      };
      expect((await sale("cy-sale", o.ids.michael!, cy)).status).toBe("posted");
      const d = saved(await c.claim(c.lines.slice(1, 2), cy));
      expect(codes(await c.service.approve(d.documentId, 1, o.ids.controller!))).toEqual(["EMPLOYEE_SIGN_IN_UNKNOWN"]);
      await c.must({ type: "party.setSignIn", partyId: cy, noSignIn: true });
      saved(await c.service.approve(d.documentId, 1, o.ids.controller!));
      const paid = posted(await c.pay("cy-pay", "23.45", await c.itemOf(d.documentId), { partyId: cy }));
      // Cleared again: releasing the payment waits, as the claim's items are on the claims account.
      await c.must({ type: "party.setSignIn", partyId: cy });
      expect(codes(await c.payments.release({ key: "cy-release", principalId: o.ids.michael!, settlementId: paid.settlementIds[0]!, date: "2026-12-23" }))).toEqual(["EMPLOYEE_SIGN_IN_UNKNOWN"]);
      expect((await c.service.settlementState(d.documentId))!.state).toBe("paid");
      // Ann, a customer too, can't post a sale to herself; someone else can.
      await c.must({ type: "party.update", partyId: c.ann, changes: { roles: [{ role: "employee", controlAccountId: c.claims, termsDays: 14, principalId: c.annLogin }, customer] } });
      expect(codes(await sale("ann-own", c.annLogin, c.ann))).toEqual(["SELF_APPROVAL"]);
      expect((await sale("ann", o.ids.michael!, c.ann)).status).toBe("posted");
      await c.tiesOut();
    });

    it("refuses a mileage line with no rate, and approves a draft only at the rate in force", async () => {
      const o = await newOrg(db.pool);
      const c = await claims(o, db.pool);
      const late = { ...c.lines[2]!, mileage: { unit: "mi" as const, tripDate: "2026-12-20" } };
      const none = await c.claim([{ ...late, mileage: { unit: "km", tripDate: "2026-12-20" } }]);
      expect(none.status === "refused" && none.errors.map((e) => [e.code, e.line])).toEqual([["MILEAGE_RATE_MISSING", 1]]);
      const first = saved(await c.claim([late]));
      saved(await c.service.approve(first.documentId, 1, o.ids.controller!));
      const waiting = saved(await c.claim([late]));
      await c.must({ type: "mileageRate.add", rate: { entityId: o.ids.us!, unit: "mi", currency: "USD", rate: "0.72", from: "2026-12-16" } });
      expect(codes(await c.service.approve(waiting.documentId, 1, o.ids.controller!))).toEqual(["MILEAGE_RATE_CHANGED"]);
      const again = saved(await c.service.saveDraft({
        documentId: waiting.documentId, expectedVersion: 1, kind: "expense_claim", direction: "purchase", principalId: o.ids.michael!,
        header: { entityId: o.ids.us!, partyId: c.ann, documentDate: "2026-12-18" }, lines: [late],
      }));
      expect(again.current.lines.map((l) => [l.unitPrice, l.amount])).toEqual([["0.72", 8885n]]);
      saved(await c.service.approve(waiting.documentId, 2, o.ids.controller!));
      // The claim approved first keeps 0.70.
      expect(await c.docs.accountBalance(o.ids.us!, c.mileage)).toBe(8638n + 8885n);
      await c.tiesOut();
    });
  });
}
