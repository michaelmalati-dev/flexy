// Money-moving calls with different keys racing on one item (#53): each
// passes its own pre-checks, and the engine refuses whichever commits second
// because it would take the item past zero. The twin runs inside the loser's
// store.commit, after its validation and before its locked work.

import { describe, expect, it } from "vitest";
import { checkInvariants } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, PAPERCO, RECEIPTS_TRANSIT, TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;

function codes(r: MoneyResult | DocumentResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function posted(r: MoneyResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${JSON.stringify(codes(r))}`);
  return r;
}

/** Runs `twin` once, inside the next ledger commit, before that commit's work. */
function interleave(w: World, twin: () => Promise<{ status: string }>) {
  const commit = w.store.commit.bind(w.store);
  let raced = false;
  w.store.commit = async (plan, work) => {
    if (!raced) {
      raced = true;
      const r = await twin();
      expect(r.status === "posted" || r.status === "saved").toBe(true);
    }
    return commit(plan, work);
  };
}

const money = (w: World, key: string, direction: "in" | "out", via: string, amount: string, applications: { itemId: string; amount: string }[] = []) =>
  w.payments.record({
    key, principalId: MICHAEL, entityId: US, partyId: direction === "in" ? ACME : PAPERCO, role: direction === "in" ? "customer" : "supplier",
    direction, date: "2026-12-05", currency: "USD", amount, via: { accountId: via }, applications,
  });
const transitOf = (w: World, r: { itemIds: string[] }) => r.itemIds.find((id) => w.store.openItemById(id)!.kind === "in_transit")!;

describe("racing money movements on one item (#53, memory store)", () => {
  it("two clears of one transit item: the second is refused", async () => {
    const w = await world();
    const t = transitOf(w, posted(await money(w, "pay", "out", TRANSIT, "50.00")));
    const clear = (key: string) => w.payments.clear({ key, principalId: MICHAEL, itemId: t, bankAccountId: A.cash, bankAmount: "50.00", date: "2026-12-06" });
    interleave(w, () => clear("bank-a"));
    expect(codes(await clear("bank-b"))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
    expect(w.store.itemBalance(t).tx).toBe(0n);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("two chargebacks of one unapplied receipt: the second is refused", async () => {
    const w = await world();
    const receipt = posted(await money(w, "card", "in", RECEIPTS_TRANSIT, "500.00")).itemIds[0]!;
    const chargeback = (key: string) => w.payments.chargeback({ key, principalId: MICHAEL, receiptItemId: receipt, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20" });
    interleave(w, () => chargeback("cb-a"));
    expect(codes(await chargeback("cb-b"))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
    expect(w.store.itemBalance(receipt).tx).toBe(0n);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("two payouts of one transit item: the second is refused", async () => {
    const w = await world();
    const t = transitOf(w, posted(await money(w, "card", "in", RECEIPTS_TRANSIT, "100.00")));
    const payout = (key: string) => w.payments.payout({ key, principalId: MICHAEL, entityId: US, itemIds: [t], bankAccountId: A.cash, bankAmount: "100.00", date: "2026-12-07" });
    interleave(w, () => payout("po-a"));
    expect(codes(await payout("po-b"))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
    expect(w.store.itemBalance(t).tx).toBe(0n);
  });

  it("unapprove racing a payment, payment first: the unapprove is refused and the invoice stays approved and paid", async () => {
    const w = await world();
    const d = await w.draft("invoice", "sales");
    if (d.status !== "saved") throw new Error("draft");
    expect((await w.service.approve(d.documentId, 1, MICHAEL)).status).toBe("saved");
    const inv = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    interleave(w, () => money(w, "pay", "in", A.cash, "375.00", [{ itemId: inv, amount: "375.00" }]));
    expect(codes(await w.service.unapprove(d.documentId, 1, MICHAEL))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("paid");
    expect(w.store.itemBalance(inv).tx).toBe(0n);
  });

  it("unapprove racing a payment, unapprove first: the payment is refused", async () => {
    const w = await world();
    const d = await w.draft("invoice", "sales");
    if (d.status !== "saved") throw new Error("draft");
    expect((await w.service.approve(d.documentId, 1, MICHAEL)).status).toBe("saved");
    const inv = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    interleave(w, () => w.service.unapprove(d.documentId, 1, MICHAEL));
    expect(codes(await money(w, "pay", "in", A.cash, "375.00", [{ itemId: inv, amount: "375.00" }]))).not.toEqual([]);
    expect(w.store.itemBalance(inv).tx).toBe(0n);
    expect(w.store.allSettlements()).toHaveLength(0);
  });
});
