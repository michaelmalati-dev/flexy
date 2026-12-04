// The entity's realized currency gain and loss account on Postgres (#62;
// LED-9): stored by migration 0019, set by commands, and required for a
// settlement's currency difference as in memory.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { PostingResult, SettlementType } from "@flexy/ledger";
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
    });

    it("reads an entity from before the migration as having none, and refuses its currency differences with a code", async () => {
      const o = await newOrg(db.pool);
      const party = await customer(o);
      // As a row written before migration 0019 looks: no account. (The owner role may update setup rows.)
      await db.pool.query("update entity set realized_fx_account_id = null where id = $1", [o.ids.uk]);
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

    it("refuses a currency difference on any other account; a deposit may use the document's own income account", async () => {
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
      expect((await settle(o, "dep-income", party, item, o.ids.software!, "deposit")).status).toBe("posted");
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
      const { rows } = await db.pool.query("select sum(functional_amount)::text as v from journal_line where org_id = $1 and account_id = $2", [o.orgId, o.ids.fx]);
      expect(rows[0]!.v).toBe("170");
    });
  });
}
