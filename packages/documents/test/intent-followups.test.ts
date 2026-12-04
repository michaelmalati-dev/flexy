// Follow-ups to intent-based replay (#61, LED-12). A retry that means the
// same thing replays even when it is written differently ("500.00" and
// "500", a default left out and the default spelled out). Two tabs racing on
// one document: the loser is told the document changed. A words-only
// correction is a keyed commit like any other, so its retry replays.

import { describe, expect, it } from "vitest";
import { checkInvariants } from "@flexy/ledger";
import type { DocumentResult, MoneyResult, SaveDraftRequest } from "../src";
import { A, CLERK, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, FEES, RECEIPTS_TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const refusal = (r: DocumentResult | MoneyResult) => (r.status === "refused" ? r.errors.map((e) => [e.code, e.message]) : [[r.status]]);

const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03", dueDate: "2027-01-02" };
const line = (unitPrice: string, quantity: string | undefined = "1") => ({ accountId: A.software, description: "Work", quantity, unitPrice });

async function invoice(w: World, unitPrice = "500.00") {
  const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line(unitPrice)] }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  return { id: d.documentId, item: (await w.docs.openItemsFor(d.documentId))[0]!.item.id };
}
const edit = (id: string, extra: Partial<SaveDraftRequest> = {}): SaveDraftRequest =>
  ({ documentId: id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("500.00")], ...extra });

/** Runs `twin` once, inside the next ledger commit, before that commit's work: after the loser's own checks. */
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

describe("canonical intents: the same request written differently replays (#61)", () => {
  it("record: 500.00 retried as 500, with the applications' amounts and an empty list of applications", async () => {
    const w = await world();
    const inv = await invoice(w);
    const receive = (amount: string, applied: string) => w.payments.record({
      key: "pay", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount,
      via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: applied }],
    });
    const first = posted(await receive("500.00", "500.00"));
    expect(await receive("500", "500.0")).toEqual(first);
    expect(w.store.allSettlements()).toHaveLength(1);

    const onAccount = (applications: [] | undefined) => w.payments.record({
      key: "on-account", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "10",
      via: { accountId: A.cash }, applications,
    });
    expect(await onAccount([])).toEqual(posted(await onAccount(undefined)));
    // Another amount under the same key is still another request.
    expect(refusal(await receive("500.01", "500.00")).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });

  it("apply: no type retried as type cash; another type is another request", async () => {
    const w = await world();
    const inv = await invoice(w);
    const money = posted(await w.payments.record({
      key: "pay", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "500.00", via: { accountId: A.cash },
    })).itemIds[0]!;
    const apply = (amount: string, type?: "cash" | "credit_note") => w.payments.apply({ key: "apply", principalId: MICHAEL, targetItemId: inv.item, sourceItemId: money, amount, date: "2026-12-06", type });
    const first = posted(await apply("500.00"));
    expect(await apply("500", "cash")).toEqual(first);
    expect(refusal(await apply("500.00", "credit_note")).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });

  it("payout: bank amount and fees written with other zeros", async () => {
    const w = await world();
    const inv = await invoice(w);
    const card = posted(await w.payments.record({
      key: "card", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "500.00",
      via: { accountId: RECEIPTS_TRANSIT }, applications: [{ itemId: inv.item, amount: "500.00" }],
    }));
    const payout = (bankAmount: string, fees: string) => w.payments.payout({ key: "po", principalId: MICHAEL, entityId: US, itemIds: [card.itemIds[1]!], bankAccountId: A.cash, bankAmount, fees, feeAccountId: FEES, date: "2026-12-06" });
    const first = posted(await payout("490.00", "10.00"));
    expect(await payout("490", "10")).toEqual(first);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("correction: unit price 400.00 retried as 400, quantity 1 left out, tax mode spelled out", async () => {
    const w = await world();
    const inv = await invoice(w);
    const first = saved(await w.service.correct(edit(inv.id, { lines: [line("400.00")] })));
    const retry = await w.service.correct(edit(inv.id, { lines: [line("400", undefined)], header: { ...header, taxMode: "exclusive" } }));
    expect(saved(retry).record).toEqual(first.record);
    expect(first.record).toMatchObject({ currentVersion: 2, eventCount: 2 });
    // A different edit of the same version is still told the document changed.
    expect(refusal(await w.service.correct(edit(inv.id, { lines: [line("300.00")] }))).map((e) => e[0])).toEqual(["VERSION_STALE"]);
  });
});

describe("two tabs racing on one document: the loser is told the document changed (#61)", () => {
  const STALE = [["VERSION_STALE", "The document changed since you opened it"]];

  it("two different corrections of the same version", async () => {
    const w = await world();
    const inv = await invoice(w);
    interleave(w, () => w.service.correct(edit(inv.id, { lines: [line("90.00")] })));
    expect(refusal(await w.service.correct(edit(inv.id, { lines: [line("80.00")] })))).toEqual(STALE);
    expect((await w.docs.loadVersion(inv.id, 2))!.subtotal).toBe(9000n);
    expect((await w.docs.loadDocument(inv.id))!).toMatchObject({ currentVersion: 2, eventCount: 2 });
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("two people approving the same draft: one posting, and the second person is told", async () => {
    const w = await world();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("100.00")] }));
    interleave(w, () => w.service.approve(d.documentId, 1, MICHAEL));
    expect(refusal(await w.service.approve(d.documentId, 1, CLERK))).toEqual(STALE);
    expect(w.store.allJournals()).toHaveLength(1);
    expect((await w.docs.loadDocument(d.documentId))!).toMatchObject({ status: "approved", number: "INV-000001", eventCount: 1 });
  });

  it("two people voiding at once: the second is told, and nothing is reversed twice", async () => {
    const w = await world();
    const inv = await invoice(w);
    interleave(w, () => w.service.void(inv.id, 1, MICHAEL));
    expect(refusal(await w.service.void(inv.id, 1, CLERK))).toEqual(STALE);
    expect(w.store.allJournals()).toHaveLength(2);
  });

  it("a key held by a waiting proposal is still a conflict: the document hasn't changed", async () => {
    const w = await world();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("100.00")] }));
    expect((await w.service.approve(d.documentId, 1, "p-bot")).status).toBe("proposed");
    expect(refusal(await w.service.approve(d.documentId, 1, CLERK)).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });
});

describe("words-only corrections replay (#61)", () => {
  const words = (id: string, memo: string) => edit(id, { header: { ...header, memo } });

  it("a retry gets the same answer, and nothing posts", async () => {
    const w = await world();
    const inv = await invoice(w);
    const journals = w.store.allJournals().length;
    const first = saved(await w.service.correct(words(inv.id, "Net 30, as agreed")));
    expect(first).toMatchObject({ version: 2, current: { header: { memo: "Net 30, as agreed" } } });
    const retry = saved(await w.service.correct(words(inv.id, "Net 30, as agreed")));
    expect(retry.record).toEqual(first.record);
    expect(retry.current).toEqual(first.current);
    expect(w.store.allJournals()).toHaveLength(journals);
    expect((await w.docs.loadVersion(inv.id, 3))).toBeUndefined();
    // Other words for the same version: the document changed.
    expect(refusal(await w.service.correct(words(inv.id, "Net 45"))).map((e) => e[0])).toEqual(["VERSION_STALE"]);
    // The document still unapproves and corrects from where the words left it.
    saved(await w.service.correct(edit(inv.id, { expectedVersion: 2, lines: [line("450.00")] })));
    expect(w.store.itemBalance(inv.item).tx).toBe(45000n);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("raced twins: both get the one new version", async () => {
    const w = await world();
    const inv = await invoice(w);
    let first: DocumentResult | undefined;
    interleave(w, async () => (first = await w.service.correct(words(inv.id, "Thanks"))));
    const second = saved(await w.service.correct(words(inv.id, "Thanks")));
    expect(second.record).toEqual(saved(first!).record);
    expect(second.record.currentVersion).toBe(2);
  });

  it("words on a document in a closed period still save: nothing posts", async () => {
    const w = await world();
    const inv = await invoice(w);
    w.store.setPeriodStatus(US, "cal:2026:12", "closed");
    expect(saved(await w.service.correct(words(inv.id, "Filed"))).version).toBe(2);
  });
});
