// #53 on Postgres: money-moving calls with different keys racing on one item.
// The twin commits inside the loser's store.commit, before the loser takes its
// locks, and the engine refuses the loser because it would take the item past zero.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, type SetupCommand } from "@flexy/ledger";
import { DocumentService, PaymentService, type MoneyResult } from "@flexy/documents";
import type { SqlPool } from "../src";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

type Ids = Record<"ap" | "acme" | "paperco" | "transit" | "cardTransit" | "fx" | "deposits", string>;

async function world(o: Org, pool: SqlPool) {
  const ids: Ids = { ap: randomUUID(), acme: randomUUID(), paperco: randomUUID(), transit: randomUUID(), cardTransit: randomUUID(), fx: randomUUID(), deposits: randomUUID() };
  let n = 0;
  const run = async (command: SetupCommand) => {
    const r = await o.commands.execute({ key: `races-${n++}`, principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  const acct = (id: string, code: string, type: "asset" | "liability" | "expense", extra: object = {}) =>
    run({ type: "account.create", account: { id, code, name: `Account ${code}`, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } });
  await acct(ids.ap, "2000", "liability", { controlSubledger: "payables" });
  await acct(ids.transit, "1050", "asset", { controlSubledger: "payments_in_transit" });
  await acct(ids.cardTransit, "1060", "asset", { controlSubledger: "receipts_in_transit" });
  await acct(ids.fx, "7900", "expense");
  await acct(ids.deposits, "2300", "liability", { controlSubledger: "customer_deposits" });
  await run({ type: "party.create", party: { id: ids.acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
  await run({ type: "party.create", party: { id: ids.paperco, name: "PaperCo", roles: [{ role: "supplier", controlAccountId: ids.ap, termsDays: 15 }] } });
  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine, { now: () => "2026-12-03T20:00:00.000Z", realizedFxAccountId: ids.fx });
  const payments = new PaymentService(docs, o.engine, { realizedFxAccountId: ids.fx });
  const money = (key: string, direction: "in" | "out", via: string, amount: string, applications: { itemId: string; amount: string }[] = []) => payments.record({
    key, principalId: o.ids.michael!, entityId: o.ids.us!, partyId: direction === "in" ? ids.acme : ids.paperco, role: direction === "in" ? "customer" : "supplier",
    direction, date: "2026-12-05", currency: "USD", amount, via: { accountId: via }, applications,
  });
  /** Runs `twin` once, inside the next ledger commit, before it takes its locks. */
  const interleave = (twin: () => Promise<{ status: string }>) => {
    const commit = o.store.commit.bind(o.store);
    let raced = false;
    o.store.commit = async (plan, work) => {
      if (!raced) {
        raced = true;
        const r = await twin();
        expect(r.status === "posted" || r.status === "saved").toBe(true);
      }
      return commit(plan, work);
    };
  };
  const balance = async (itemId: string) => (await docs.openItems({ ids: [itemId] }))[0]!.open;
  const invoice = async (amount: string) => {
    const header = { entityId: o.ids.us!, partyId: ids.acme, documentDate: "2026-12-03" };
    const lines = [{ accountId: o.ids.software!, description: "Fee", quantity: "1", unitPrice: amount }];
    const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header, lines });
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
    return { id: d.documentId, item: (await docs.openItemsFor(d.documentId))[0]!.item.id, header, lines };
  };
  return { ids, docs, service, payments, money, interleave, balance, invoice };
}

function codes(r: { status: string; errors?: readonly { code: string }[] }): string[] {
  return r.status === "refused" ? (r.errors ?? []).map((e) => e.code) : [];
}
function itemsOf(r: MoneyResult): string[] {
  if (r.status !== "posted") throw new Error(`expected posted, got ${JSON.stringify(r)}`);
  return r.itemIds;
}

if (!DATABASE_URL) {
  describe("Postgres item races", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: racing money movements on one item (#53)", () => {
    it("two clears of one transit item: the second is refused", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const t = itemsOf(await w.money("pay", "out", w.ids.transit, "50.00"))[1]!;
      const clear = (key: string) => w.payments.clear({ key, principalId: o.ids.michael!, itemId: t, bankAccountId: o.ids.cash!, bankAmount: "50.00", date: "2026-12-06" });
      w.interleave(() => clear("bank-a"));
      expect(codes(await clear("bank-b"))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
      expect(await w.balance(t)).toBe(0n);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("two chargebacks of one unapplied receipt: the second is refused", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const receipt = itemsOf(await w.money("card", "in", w.ids.cardTransit, "500.00"))[0]!;
      const chargeback = (key: string) => w.payments.chargeback({ key, principalId: o.ids.michael!, receiptItemId: receipt, transitAccountId: w.ids.cardTransit, date: "2026-12-20" });
      w.interleave(() => chargeback("cb-a"));
      expect(codes(await chargeback("cb-b"))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
      expect(await w.balance(receipt)).toBe(0n);
    });

    it("two payouts of one transit item: the second is refused", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const t = itemsOf(await w.money("card", "in", w.ids.cardTransit, "100.00"))[1]!;
      const payout = (key: string) => w.payments.payout({ key, principalId: o.ids.michael!, entityId: o.ids.us!, itemIds: [t], bankAccountId: o.ids.cash!, bankAmount: "100.00", date: "2026-12-07" });
      w.interleave(() => payout("po-a"));
      expect(codes(await payout("po-b"))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
      expect(await w.balance(t)).toBe(0n);
    });

    it("unapprove racing a payment: whichever commits second is refused, both orders", async () => {
      for (const first of ["payment", "unapprove"] as const) {
        const o = await newOrg(db.pool);
        const w = await world(o, db.pool);
        const d = await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: w.ids.acme, documentDate: "2026-12-03" }, lines: [{ accountId: o.ids.software!, description: "Fee", quantity: "1", unitPrice: "375.00" }] });
        if (d.status !== "saved") throw new Error(JSON.stringify(d));
        expect((await w.service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
        const inv = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
        const pay = () => w.money("pay", "in", o.ids.cash!, "375.00", [{ itemId: inv, amount: "375.00" }]);
        const unapprove = () => w.service.unapprove(d.documentId, 1, o.ids.michael!);
        if (first === "payment") {
          w.interleave(pay);
          expect(codes(await unapprove())).toEqual(["OPEN_ITEM_PAST_ZERO"]);
          expect((await w.service.settlementState(d.documentId))!.state).toBe("paid");
        } else {
          w.interleave(unapprove);
          // This order was already refused before #53, by the settlement check under the lock.
          expect(codes(await pay())).toEqual(["SETTLEMENT_EXCEEDS_OPEN", "OPEN_ITEM_PAST_ZERO"]);
          expect((await w.docs.settlementsFor(inv))).toHaveLength(0);
        }
        expect(await w.balance(inv)).toBe(0n);
        expect(checkInvariants(await o.store.reader())).toEqual([]);
      }
    });

    it("two deposit applications that together exceed the deposit: the second is refused", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const dep = itemsOf(await w.payments.record({
        key: "dep", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: w.ids.acme, role: "customer", direction: "in", date: "2026-12-02",
        currency: "USD", amount: "500.00", via: { accountId: o.ids.cash! }, depositAccountId: w.ids.deposits,
      }))[0]!;
      const [a, b] = [await w.invoice("375.00"), await w.invoice("375.00")];
      const apply = (key: string, target: string) => w.payments.applyDeposit({ key, principalId: o.ids.michael!, depositItemId: dep, targetItemId: target, amount: "375.00", date: "2026-12-05" });
      w.interleave(() => apply("apply-a", a.item));
      expect(codes(await apply("apply-b", b.item))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
      expect(await w.balance(dep)).toBe(-12500n);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("a correction down to 200.00 racing a payment of 375.00, payment first: the correction is refused", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const inv = await w.invoice("375.00");
      w.interleave(() => w.money("pay", "in", o.ids.cash!, "375.00", [{ itemId: inv.item, amount: "375.00" }]));
      const r = await w.service.correct({
        documentId: inv.id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: inv.header,
        lines: [{ ...inv.lines[0]!, unitPrice: "200.00" }],
      });
      expect(codes(r)).toEqual(["OPEN_ITEM_PAST_ZERO"]);
      expect(await w.balance(inv.item)).toBe(0n);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("reads an item's opening as the memory store does: the first line with an amount, across journals", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const id = randomUUID();
      const item = { id, entityId: o.ids.us!, partyId: w.ids.acme, controlAccountId: o.ids.receivables!, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" };
      const post = (key: string, amount: bigint, extra: object = {}) => o.engine.submit({
        mode: "post", key, principalId: o.ids.michael!, source: { type: "test" }, ...extra,
        journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [
          { accountId: o.ids.receivables!, amount, subledgerRecordId: id, partyId: w.ids.acme }, { accountId: o.ids.software!, amount: -amount }] }],
      });
      expect((await post("zero", 0n, { openItems: [item] })).status).toBe("posted");
      expect((await post("credit", -300n)).status).toBe("posted");
      expect((await post("debit", 100n)).status).toBe("posted");
      const opening = await o.store.commit({ entityIds: [], keys: [], journalIds: [], openItemIds: [id] }, (tx) => tx.itemOpening(id));
      expect(opening).toBe(-300n);
      expect(codes(await post("flip", 500n))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
    });
  });
}
