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

type Ids = Record<"ap" | "acme" | "paperco" | "transit" | "cardTransit" | "fx", string>;

async function world(o: Org, pool: SqlPool) {
  const ids: Ids = { ap: randomUUID(), acme: randomUUID(), paperco: randomUUID(), transit: randomUUID(), cardTransit: randomUUID(), fx: randomUUID() };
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
  return { ids, docs, service, payments, money, interleave, balance };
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
          expect(codes(await pay())).not.toEqual([]);
          expect((await w.docs.settlementsFor(inv))).toHaveLength(0);
        }
        expect(await w.balance(inv)).toBe(0n);
        expect(checkInvariants(await o.store.reader())).toEqual([]);
      }
    });
  });
}
