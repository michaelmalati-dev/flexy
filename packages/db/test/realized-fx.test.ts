// The entity's realized currency gain and loss account on Postgres (#62;
// LED-9): stored by migration 0019, set by commands, and required for a
// settlement's currency difference as in memory.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, type PostingResult, type SettlementType } from "@flexy/ledger";
import { DocumentService, PaymentService } from "@flexy/documents";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult | { status: string; errors?: { code: string }[] }): string[] {
  return r.status === "refused" ? (r as { errors: { code: string }[] }).errors.map((e) => e.code) : [];
}

async function customer(o: Org): Promise<string> {
  const party = randomUUID();
  const r = await o.commands.execute({ key: "party", principalId: o.ids.michael!, command: { type: "party.create", party: { id: party, name: "Acme", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } } });
  expect(r.status).toBe("done");
  return party;
}

/** Settles `target` (EUR 100.00 at 0.8350) with a new EUR receipt at 0.8333; the 0.17 loss posts to `account`. */
function settle(o: Org, key: string, party: string, target: string | undefined, account: string, type: SettlementType = "cash") {
  const i = o.ids;
  const item = (id: string) => ({ id, entityId: i.uk!, partyId: party, controlAccountId: i.receivables!, subledger: "receivables", currency: "EUR", openedOn: "2026-12-01" });
  const d = target ?? randomUUID(), c = randomUUID();
  const ar = (amount: bigint, itemId: string, extra: object = {}) => ({ accountId: i.receivables!, amount, currency: "EUR", partyId: party, subledgerRecordId: itemId, ...extra });
  const opening = target ? [] : [{ entityId: i.uk!, effectiveDate: "2026-12-03", lines: [ar(10000n, d), { accountId: i.software!, amount: -10000n, currency: "EUR" }] }];
  return o.engine.submit({
    mode: "post", key, principalId: i.controller!, source: { type: "money.in" }, openItems: target ? [item(c)] : [item(d), item(c)],
    settlements: [{ id: randomUUID(), entityId: i.uk!, type, debitItemId: d, creditItemId: c, amount: 10000n, functionalAmount: 8333n, date: "2026-12-03", differenceJournal: opening.length + 1 }],
    journals: [
      ...opening,
      { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [{ accountId: i.eurBank!, amount: 10000n, currency: "EUR", rate: "0.8333" }, ar(-10000n, c, { rate: "0.8333" })] },
      { entityId: i.uk!, effectiveDate: "2026-12-03", type: "settlement", lines: [{ accountId: account, amount: 0n, functionalAmount: 17n, partyId: party }, ar(0n, d, { functionalAmount: -17n })] },
    ],
  });
}

if (!DATABASE_URL) {
  describe("Postgres realized currency account", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres realized currency account (#62)", () => {
    it("stores the account from entity.create, changes it with entity.update, and leaves the rest of the entity alone", async () => {
      const o = await newOrg(db.pool);
      const before = (await o.store.setup()).entity(o.ids.uk!)!;
      expect(before.realizedFxAccountId).toBe(o.ids.fx);
      const bad = await o.commands.execute({ key: "bad", principalId: o.ids.michael!, command: { type: "entity.update", entityId: o.ids.uk!, changes: { realizedFxAccountId: o.ids.receivables! } } });
      expect(codes(bad)).toEqual(["ACCOUNT_INVALID"]);
      const r = await o.commands.execute({ key: "set", principalId: o.ids.michael!, command: { type: "entity.update", entityId: o.ids.uk!, changes: { realizedFxAccountId: o.ids.supplies!, name: "UK Limited" } } });
      expect(r.status).toBe("done");
      expect((await o.store.setup()).entity(o.ids.uk!)).toEqual({ ...before, name: "UK Limited", realizedFxAccountId: o.ids.supplies });
      expect((await o.store.setup()).entity(o.ids.us!)!.realizedFxAccountId).toBe(o.ids.fx);
      // The rounding account is written too.
      const round = await o.commands.execute({ key: "round", principalId: o.ids.michael!, command: { type: "entity.update", entityId: o.ids.uk!, changes: { roundingAccountId: o.ids.software! } } });
      expect(round.status).toBe("done");
      expect((await o.store.setup()).entity(o.ids.uk!)!.roundingAccountId).toBe(o.ids.software);
    });

    it("changes nothing else and creates nothing: other fields are refused with a code (review of #83)", async () => {
      const o = await newOrg(db.pool);
      const row = async () => (await db.owner.query("select code, name, kind, functional_currency, fiscal_calendar_id from entity where org_id = $1 order by code", [o.orgId])).rows;
      const before = await row();
      const fixed = await o.commands.execute({ key: "fixed", principalId: o.ids.michael!, command: { type: "entity.update", entityId: o.ids.us!, changes: { functionalCurrency: "EUR", kind: "elimination" } as never } });
      expect(codes(fixed)).toEqual(["ENTITY_FIELD_FIXED"]);
      const twin = await o.commands.execute({ key: "twin", principalId: o.ids.michael!, command: { type: "entity.update", entityId: o.ids.us!, changes: { id: randomUUID(), code: "XX", name: "New" } as never } });
      expect(codes(twin)).toEqual(["ENTITY_FIELD_FIXED"]);
      expect(await row()).toEqual(before);
      const { rows } = await db.owner.query("select count(*)::int as n from audit_log where org_id = $1 and command = 'entity.update'", [o.orgId]);
      expect(rows[0]!.n).toBe(0);
    });

    it("reads an entity from before the migration as having none, and refuses its currency differences with a code", async () => {
      const o = await newOrg(db.pool);
      const party = await customer(o);
      // As a row written before migration 0019 looks: no account. (The owner role may update setup rows.)
      await db.owner.query("update entity set realized_fx_account_id = null where id = $1", [o.ids.uk]);
      expect((await o.store.setup()).entity(o.ids.uk!)!.realizedFxAccountId).toBeUndefined();
      expect(codes(await settle(o, "none", party, undefined, o.ids.fx!))).toEqual(["REALIZED_FX_ACCOUNT_MISSING"]);
      const set = await o.commands.execute({ key: "set", principalId: o.ids.michael!, command: { type: "entity.update", entityId: o.ids.uk!, changes: { realizedFxAccountId: o.ids.fx! } } });
      expect(set.status).toBe("done");
      expect((await settle(o, "now", party, undefined, o.ids.fx!)).status).toBe("posted");
      // Cleared again by a command, it is refused again.
      const clear = await o.commands.execute({ key: "clear", principalId: o.ids.michael!, command: { type: "entity.update", entityId: o.ids.uk!, changes: { realizedFxAccountId: undefined } } });
      expect(clear.status).toBe("done");
      expect(codes(await settle(o, "cleared", party, undefined, o.ids.fx!))).toEqual(["REALIZED_FX_ACCOUNT_MISSING"]);
    });

    it("refuses a currency difference on any other account, also when the settlement only says it is a deposit", async () => {
      const o = await newOrg(db.pool);
      const party = await customer(o);
      expect(codes(await settle(o, "supplies", party, undefined, o.ids.supplies!))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
      expect(codes(await settle(o, "dep-no-doc", party, undefined, o.ids.software!, "deposit"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
      // A real invoice whose income is on Software.
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const inv = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: party, documentDate: "2026-12-01", currency: "EUR" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "100.00" }] });
      if (inv.status !== "saved") throw new Error(JSON.stringify(inv));
      expect((await service.approve(inv.documentId, 1, o.ids.michael!)).status).toBe("saved");
      const item = (await docs.openItemsFor(inv.documentId))[0]!.item.id;
      expect(codes(await settle(o, "dep-supplies", party, item, o.ids.supplies!, "deposit"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
      expect(codes(await settle(o, "cash-income", party, item, o.ids.software!, "cash"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
      // A receipt from the bank is no deposit, whatever the settlement calls itself (review of #83).
      expect(codes(await settle(o, "dep-income", party, item, o.ids.software!, "deposit"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
      expect((await settle(o, "dep-fx", party, item, o.ids.fx!, "deposit")).status).toBe("posted");
    });

    it("a deposit paid first adjusts the invoice's income, and keeps doing so when a correction applies it again", async () => {
      const o = await newOrg(db.pool);
      const party = await customer(o);
      const deposits = randomUUID();
      const acct = await o.commands.execute({ key: "deposits", principalId: o.ids.michael!, command: { type: "account.create", account: { id: deposits, code: "2300", name: "Customer deposits", type: "liability", controlSubledger: "customer_deposits", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } } });
      expect(acct.status).toBe("done");
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const dep = await payments.record({ key: "dep", principalId: o.ids.michael!, entityId: o.ids.uk!, partyId: party, role: "customer", direction: "in", date: "2026-12-02", currency: "EUR", amount: "1000.00", via: { accountId: o.ids.eurBank! }, depositAccountId: deposits });
      if (dep.status !== "posted") throw new Error(JSON.stringify(dep));
      const lines = (unitPrice: string) => [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice }];
      const inv = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: party, documentDate: "2026-12-15", currency: "EUR" }, lines: lines("2000.00") });
      if (inv.status !== "saved") throw new Error(JSON.stringify(inv));
      await service.approve(inv.documentId, 1, o.ids.michael!);
      const item = (await docs.openItemsFor(inv.documentId))[0]!.item.id;
      const applied = await payments.applyDeposit({ key: "apply", principalId: o.ids.michael!, depositItemId: dep.itemIds[0]!, targetItemId: item, amount: "1000.00", date: "2026-12-15" });
      expect(applied.status).toBe("posted");
      const net = async (account: string) => (await db.owner.query("select coalesce(sum(functional_amount), 0)::text as v from journal_line where org_id = $1 and account_id = $2", [o.orgId, account])).rows[0]!.v;
      expect([await net(o.ids.software!), await net(o.ids.fx!)]).toEqual(["-166830", "0"]);
      // The engine finds the deposit behind the applied item in the ledger, not in the request.
      const fixed = await service.correct({ documentId: inv.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: party, documentDate: "2026-12-15", currency: "EUR" }, lines: lines("1900.00") });
      expect(fixed.status).toBe("saved");
      expect([await net(o.ids.software!), await net(o.ids.fx!)]).toEqual(["-158497", "0"]);
    });

    it("charges back a euro receipt that was its settlement's target: it ends at nil and the invoice reopens (review of #83)", async () => {
      const o = await newOrg(db.pool);
      const party = await customer(o);
      const transit = randomUUID();
      const acct = await o.commands.execute({ key: "transit", principalId: o.ids.michael!, command: { type: "account.create", account: { id: transit, code: "1060", name: "Receipts in transit", type: "asset", controlSubledger: "receipts_in_transit", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } } });
      expect(acct.status).toBe("done");
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const inv = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: party, documentDate: "2026-12-03", currency: "EUR" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "1000.00" }] });
      if (inv.status !== "saved") throw new Error(JSON.stringify(inv));
      await service.approve(inv.documentId, 1, o.ids.michael!);
      const item = (await docs.openItemsFor(inv.documentId))[0]!.item.id;
      const r = await payments.record({ key: "card", principalId: o.ids.michael!, entityId: o.ids.uk!, partyId: party, role: "customer", direction: "in", date: "2026-12-16", currency: "EUR", amount: "1000.00", via: { accountId: transit, amount: "833.30" } });
      if (r.status !== "posted") throw new Error(JSON.stringify(r));
      expect((await payments.apply({ key: "a", principalId: o.ids.michael!, targetItemId: r.itemIds[0]!, sourceItemId: item, amount: "1000.00", date: "2026-12-16" })).status).toBe("posted");
      const cb = await payments.chargeback({ key: "cb", principalId: o.ids.michael!, receiptItemId: r.itemIds[0]!, transitAccountId: transit, date: "2026-12-20" });
      expect(codes(cb)).toEqual([]);
      const balance = async (id: string) => (await docs.openItems({ ids: [id] })).map((b) => [b.open, b.openFunctional])[0];
      expect([await balance(r.itemIds[0]!), await balance(item)]).toEqual([[0n, 0n], [100000n, 83500n]]);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("a bill moved onto receivables in one request is no deposit in the next: its gap can't go to income (round 2 of #83)", async () => {
      const o = await newOrg(db.pool);
      const i = o.ids;
      const ap = randomUUID(), party = randomUUID();
      expect((await o.commands.execute({ key: "ap", principalId: i.michael!, command: { type: "account.create", account: { id: ap, code: "2000", name: "Accounts payable", type: "liability", controlSubledger: "payables", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } } })).status).toBe("done");
      expect((await o.commands.execute({ key: "party", principalId: i.michael!, command: { type: "party.create", party: { id: party, name: "Northwind", roles: [{ role: "customer", controlAccountId: i.receivables!, termsDays: 30 }, { role: "supplier", controlAccountId: ap, termsDays: 30 }] } } })).status).toBe("done");
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const doc = async (direction: "sales" | "purchase", date: string, account: string) => {
        const d = await service.saveDraft({ kind: "invoice", direction, principalId: i.michael!, header: { entityId: i.uk!, partyId: party, documentDate: date, currency: "EUR" }, lines: [{ accountId: account, description: "Work", quantity: "1", unitPrice: "1000.00" }] });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        expect((await service.approve(d.documentId, 1, i.michael!)).status).toBe("saved");
        return (await docs.openItemsFor(d.documentId))[0]!.item.id;
      };
      const bill = await doc("purchase", "2026-12-01", i.supplies!);
      const inv = await doc("sales", "2026-12-15", i.software!);
      const moved = randomUUID();
      const move = await o.engine.submit({
        mode: "post", key: "move", principalId: i.michael!, source: { type: "settlement.deposit" },
        openItems: [{ id: moved, entityId: i.uk!, partyId: party, controlAccountId: i.receivables!, subledger: "receivables", currency: "EUR", openedOn: "2026-12-15", kind: "deposit_applied" }],
        journals: [{ entityId: i.uk!, effectiveDate: "2026-12-15", lines: [
          { accountId: ap, amount: 100000n, currency: "EUR", rate: "0.835", partyId: party, subledgerRecordId: bill },
          { accountId: i.receivables!, amount: -100000n, currency: "EUR", rate: "0.835", partyId: party, subledgerRecordId: moved }] }],
      });
      expect(codes(move)).toEqual([]);
      // The engine reads the journal that opened the moved item from the ledger: the bill's, on payables.
      const settle = (key: string, account: string) => o.engine.submit({
        mode: "post", key, principalId: i.michael!, source: { type: "settlement.deposit" },
        journals: [{ entityId: i.uk!, effectiveDate: "2026-12-15", type: "settlement", lines: [
          { accountId: account, amount: 0n, functionalAmount: -170n, partyId: party },
          { accountId: i.receivables!, amount: 0n, currency: "EUR", functionalAmount: 170n, partyId: party, subledgerRecordId: inv }] }],
        settlements: [{ id: randomUUID(), entityId: i.uk!, type: "deposit", debitItemId: inv, creditItemId: moved, amount: 100000n, functionalAmount: 83500n, date: "2026-12-15", differenceJournal: 0 }],
      });
      expect(codes(await settle("income", i.software!))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
      expect(codes(await settle("fx", i.fx!))).toEqual([]);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("pays a euro invoice through PaymentService with no account option: the loss lands on the entity's account", async () => {
      const o = await newOrg(db.pool);
      const party = await customer(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const payments = new PaymentService(docs, o.engine);
      const inv = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.uk!, partyId: party, documentDate: "2026-12-01", currency: "EUR" }, lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "1000.00" }] });
      if (inv.status !== "saved") throw new Error(JSON.stringify(inv));
      await service.approve(inv.documentId, 1, o.ids.michael!);
      const item = (await docs.openItemsFor(inv.documentId))[0]!.item.id;
      const paid = await payments.record({ key: "pay", principalId: o.ids.michael!, entityId: o.ids.uk!, partyId: party, role: "customer", direction: "in", date: "2026-12-16", currency: "EUR", amount: "1000.00", via: { accountId: o.ids.eurBank! }, applications: [{ itemId: item, amount: "1000.00" }] });
      expect(paid.status).toBe("posted");
      const { rows } = await db.owner.query("select sum(functional_amount)::text as v from journal_line where org_id = $1 and account_id = $2", [o.orgId, o.ids.fx]);
      expect(rows[0]!.v).toBe("170");
    });
  });
}
