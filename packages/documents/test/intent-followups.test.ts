// Follow-ups to intent-based replay (#61, LED-12). A retry that means the
// same thing replays even when it is written differently ("500.00" and
// "500", a default left out and the default spelled out). Two tabs racing on
// one document: the loser is told the document changed. A words-only
// correction is a keyed commit like any other, so its retry replays.

import { describe, expect, it } from "vitest";
import { checkInvariants, verifyAuditChains } from "@flexy/ledger";
import type { DocumentResult, MoneyResult, SaveDraftRequest } from "../src";
import { A, BOT, CLERK, CONTROLLER, DEPT, MICHAEL, OPS_DEPT, SALES_DEPT, US } from "../../ledger/test/fixtures";
import { ACME, CONSULT, DISCOUNTS, FEES, PAPERCO, RECEIPTS_TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const refusal = (r: DocumentResult | MoneyResult) => (r.status === "refused" ? r.errors.map((e) => [e.code, e.message]) : [[r.status]]);

const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03", dueDate: "2027-01-02" };
const line = (unitPrice: string) => ({ accountId: A.software, description: "Work", quantity: "1", unitPrice });
/** The same line with the quantity really left out. */
const noQuantity = (unitPrice: string) => ({ accountId: A.software, description: "Work", unitPrice });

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
    const retry = await w.service.correct(edit(inv.id, { lines: [noQuantity("400")], header: { ...header, taxMode: "exclusive" } }));
    expect("quantity" in noQuantity("400")).toBe(false);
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

  it("a key held by a waiting proposal is still a conflict for another agent: the document hasn't changed", async () => {
    const w = await world();
    w.store.addPrincipal({ id: "p-bot-2", kind: "ai_agent", name: "Reconciler", ownerPrincipalId: CLERK, roles: [] });
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("100.00")] }));
    expect((await w.service.approve(d.documentId, 1, BOT)).status).toBe("proposed");
    expect(refusal(await w.service.approve(d.documentId, 1, "p-bot-2")).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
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

describe("canonical intents: each default and each money field (#61, review of #67)", () => {
  const stale = (r: DocumentResult) => refusal(r).map((e) => e[0]);

  it("correction: dimensions left out are no dimensions, and a typed dimension is another edit", async () => {
    const w = await world();
    const inv = await invoice(w);
    // ACME's default department fills in either way; the edit itself is the same.
    const first = saved(await w.service.correct(edit(inv.id, { lines: [{ ...line("400.00"), dimensions: {} }] })));
    expect(saved(await w.service.correct(edit(inv.id, { lines: [line("400.00")] }))).record).toEqual(first.record);
    expect(first.current.lines[0]!.dimensions).toEqual({ [DEPT]: SALES_DEPT });
    expect(stale(await w.service.correct(edit(inv.id, { lines: [{ ...line("400.00"), dimensions: { [DEPT]: OPS_DEPT } }] })))).toEqual(["VERSION_STALE"]);
  });

  it("correction: a blank tax code, account or price is one left out", async () => {
    const w = await world();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [{ itemId: CONSULT, quantity: "3" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const change = (l: SaveDraftRequest["lines"][number]) => w.service.correct(edit(d.documentId, { lines: [l] }));
    const first = saved(await change({ itemId: CONSULT, quantity: "4" }));
    expect(saved(await change({ itemId: CONSULT, quantity: "4.0", accountId: "", description: "", unitPrice: "", taxCode: "" })).record).toEqual(first.record);
    expect(first.current.subtotal).toBe(50000n);
  });

  it("correction: the words of a line are part of the edit, so other words don't replay it", async () => {
    const w = await world();
    const inv = await invoice(w);
    const describe = (description: string) => w.service.correct(edit(inv.id, { lines: [{ ...line("500.00"), description }] }));
    const first = saved(await describe("Design work"));
    expect(first.current.lines[0]!.description).toBe("Design work");
    expect(saved(await describe("Design work")).record).toEqual(first.record);
    expect(stale(await describe("Build work"))).toEqual(["VERSION_STALE"]);
    expect((await w.docs.loadVersion(inv.id, 2))!.lines[0]!.description).toBe("Design work");
  });

  it("correction of a transfer: the header amounts written with other zeros", async () => {
    const w = await world();
    const SAVINGS = "acct-1020";
    const made = await w.cmd({ type: "account.create", account: { id: SAVINGS, code: "1020", name: "Savings", type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    expect(made.status).toBe("done");
    const transfer = (amount: string, extra: Partial<SaveDraftRequest> = {}): SaveDraftRequest => ({
      kind: "transfer", direction: "purchase", principalId: MICHAEL, lines: [],
      header: { entityId: US, documentDate: "2026-12-03", bankAccountId: A.cash, toBankAccountId: SAVINGS, amount }, ...extra,
    });
    const d = saved(await w.service.saveDraft(transfer("500.00")));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const first = saved(await w.service.correct(transfer("600.00", { documentId: d.documentId, expectedVersion: 1 })));
    expect(saved(await w.service.correct(transfer("600", { documentId: d.documentId, expectedVersion: 1 }))).record).toEqual(first.record);
    expect(stale(await w.service.correct(transfer("601", { documentId: d.documentId, expectedVersion: 1 })))).toEqual(["VERSION_STALE"]);
  });

  it("record: a discount written with other zeros; another discount is another request", async () => {
    const w = await world();
    const inv = await invoice(w);
    const receive = (discount: string) => w.payments.record({
      key: "disc", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "490.00",
      via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: "490.00", discount }], discountAccountId: DISCOUNTS,
    });
    const first = posted(await receive("10.00"));
    expect(await receive("10")).toEqual(first);
    expect(refusal(await receive("9.00")).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });

  it("chargeback: a fee written with other zeros, and no fee as a fee of 0; payout: no fees as fees of 0", async () => {
    const w = await world();
    const card = async (key: string) => {
      const inv = await invoice(w);
      return posted(await w.payments.record({
        key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "500.00",
        via: { accountId: RECEIPTS_TRANSIT }, applications: [{ itemId: inv.item, amount: "500.00" }],
      }));
    };
    const [a, b, c] = [await card("c1"), await card("c2"), await card("c3")];
    const chargeback = (key: string, receipt: string, fee?: string) => w.payments.chargeback({ key, principalId: MICHAEL, receiptItemId: receipt, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20", fee, feeAccountId: FEES });
    const first = posted(await chargeback("cb", a.itemIds[0]!, "15.00"));
    expect(await chargeback("cb", a.itemIds[0]!, "15")).toEqual(first);
    expect(refusal(await chargeback("cb", a.itemIds[0]!, "16")).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
    const free = posted(await chargeback("cb-free", b.itemIds[0]!));
    expect(await chargeback("cb-free", b.itemIds[0]!, "0")).toEqual(free);

    const payout = (fees?: string) => w.payments.payout({ key: "po", principalId: MICHAEL, entityId: US, itemIds: [c.itemIds[1]!], bankAccountId: A.cash, bankAmount: "500.00", fees, date: "2026-12-06" });
    const paid = posted(await payout());
    expect(await payout("0.00")).toEqual(paid);
    // A malformed number is hashed as sent: it never matches a good one, not even a zero.
    for (const bad of ["abc", "0.", "+0", "0e0", ""]) expect([bad, refusal(await payout(bad)).map((e) => e[0])]).toEqual([bad, ["IDEMPOTENCY_CONFLICT"]]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("a currency with no decimals: a JPY receipt of 500 retried as 500.00", async () => {
    const w = await world();
    const receive = (amount: string) => w.payments.record({
      key: "yen", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "JPY", amount,
      via: { accountId: A.cash, amount: "3.30" },
    });
    const first = posted(await receive("500"));
    expect(await receive("500.00")).toEqual(first);
    expect(await receive("0500")).toEqual(first);
    expect(refusal(await receive("500.5")).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(w.store.itemBalance(first.itemIds[0]!).tx).toBe(-500n);
  });

  it("a currency with three decimals: a BHD receipt of 1.5 retried as 1.500; a fourth decimal is another request", async () => {
    const w = await world();
    w.store.addCurrency({ code: "BHD", minorScale: 3 });
    w.store.addRate({ from: "BHD", to: "USD", date: "2026-12-01", type: "daily", rate: "2.65", source: "test" });
    const receive = (amount: string) => w.payments.record({
      key: "dinar", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "BHD", amount,
      via: { accountId: A.cash, amount: "3.98" },
    });
    const first = posted(await receive("1.5"));
    expect(await receive("1.500")).toEqual(first);
    expect(await receive("01.50")).toEqual(first);
    expect(refusal(await receive("1.501")).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(refusal(await receive("1.5001")).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(w.store.itemBalance(first.itemIds[0]!).tx).toBe(-1500n);
  });

  it("negative zero is zero: a fee of -0.00 replays a fee of 0, and a line priced -0 replays one priced 0", async () => {
    const w = await world();
    const inv = await invoice(w);
    const receipt = posted(await w.payments.record({
      key: "card", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "500.00",
      via: { accountId: RECEIPTS_TRANSIT }, applications: [{ itemId: inv.item, amount: "500.00" }],
    }));
    const payout = (fees?: string) => w.payments.payout({ key: "po", principalId: MICHAEL, entityId: US, itemIds: [receipt.itemIds[1]!], bankAmount: "500.00", bankAccountId: A.cash, fees, date: "2026-12-06" });
    const paid = posted(await payout("0"));
    expect(await payout("-0.00")).toEqual(paid);
    expect(await payout("-0")).toEqual(paid);

    const other = await invoice(w);
    const withFree = (price: string) => w.service.correct(edit(other.id, { lines: [line("500.00"), { ...line(price), description: "Free extra" }] }));
    const first = saved(await withFree("0"));
    expect(saved(await withFree("-0.00")).record).toEqual(first.record);
    expect(saved(await withFree("-0")).record).toEqual(first.record);
  });
});

describe("races between two different events of one document (review of #67, B1)", () => {
  const STALE = [["VERSION_STALE", "The document changed since you opened it"]];
  type Event = (w: World, id: string, who: string) => Promise<DocumentResult>;
  const EVENTS: Record<string, Event> = {
    void: (w, id, who) => w.service.void(id, 1, who),
    unapprove: (w, id, who) => w.service.unapprove(id, 1, who),
    words: (w, id, who) => w.service.correct(edit(id, { principalId: who, header: { ...header, memo: `memo by ${who}` } })),
    amount: (w, id, who) => w.service.correct(edit(id, { principalId: who, lines: [line(who === MICHAEL ? "90.00" : "80.00")] })),
    coding: (w, id, who) => w.service.correct(edit(id, { principalId: who, lines: [{ ...line("500.00"), accountId: who === MICHAEL ? A.supplies : A.rent, dimensions: { [DEPT]: OPS_DEPT } }] })),
  };
  /** Runs `twin` once, after the loser's own reads and before the engine looks at its request. */
  function beforeEngine(w: World, twin: () => Promise<{ status: string }>) {
    const submit = w.engine.submit.bind(w.engine);
    let raced = false;
    w.engine.submit = async (req) => {
      if (!raced && req.mode !== "validate") { raced = true; expect((await twin()).status).toBe("saved"); }
      return submit(req);
    };
  }

  for (const [loser, lose] of Object.entries(EVENTS)) for (const [winner, win] of Object.entries(EVENTS)) {
    it(`${winner} lands first; ${loser} by someone else is told the document changed, at both points`, async () => {
      for (const hook of [beforeEngine, interleave]) {
        const w = await world();
        const inv = await invoice(w);
        hook(w, () => win(w, inv.id, MICHAEL));
        expect([hook.name, refusal(await lose(w, inv.id, CLERK))]).toEqual([hook.name, STALE]);
        // Exactly one event landed.
        expect((await w.docs.loadDocument(inv.id))!.eventCount).toBe(2);
        expect(checkInvariants(w.store)).toEqual([]);
      }
    });
  }

  it("a refusal on a document that has not moved keeps the engine's own code", async () => {
    const w = await world();
    const inv = await invoice(w);
    w.store.setPeriodStatus(US, "cal:2026:12", "closed");
    expect(refusal(await w.service.void(inv.id, 1, MICHAEL)).map((e) => e[0])).toEqual(["PERIOD_CLOSED"]);
  });

  // One test for each thing that can move: the event count, the version, the status.
  it("moved by its event count alone: unapproved and approved again by someone else", async () => {
    const w = await world();
    const inv = await invoice(w);
    interleave(w, async () => {
      saved(await w.service.unapprove(inv.id, 1, MICHAEL));
      return w.service.approve(inv.id, 1, MICHAEL);
    });
    expect(refusal(await w.service.void(inv.id, 1, CLERK))).toEqual(STALE);
    expect(await w.docs.loadDocument(inv.id)).toMatchObject({ status: "approved", currentVersion: 1, eventCount: 3 });
  });

  it("moved by its version alone: a draft saved again while it was being approved", async () => {
    const w = await world();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("100.00")] }));
    interleave(w, () => w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("120.00")] }));
    expect(refusal(await w.service.approve(d.documentId, 1, CLERK))).toEqual(STALE);
    expect(await w.docs.loadDocument(d.documentId)).toMatchObject({ status: "draft", currentVersion: 2, eventCount: 0 });
    expect(w.store.allJournals()).toHaveLength(0);
  });

  it("moved by its status alone: a draft submitted while it was being approved", async () => {
    const w = await world();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("100.00")] }));
    interleave(w, () => w.service.submit(d.documentId, 1));
    expect(refusal(await w.service.approve(d.documentId, 1, CLERK))).toEqual(STALE);
    expect(await w.docs.loadDocument(d.documentId)).toMatchObject({ status: "submitted", currentVersion: 1, eventCount: 0 });
  });
});

describe("an AI agent's words-only correction waits for a person, and a person's correction wins (review of #67, S2)", () => {
  const words = (id: string, who: string, memo: string) => edit(id, { principalId: who, header: { ...header, memo } });
  const proposalOf = (r: DocumentResult) => { if (r.status !== "proposed") throw new Error(show(r)); return r.proposalId; };

  it("the agent's memo edit is proposed, saves nothing, and saves when a person approves it", async () => {
    const w = await world();
    const inv = await invoice(w);
    const proposalId = proposalOf(await w.service.correct(words(inv.id, BOT, "Agent memo")));
    expect(await w.docs.loadDocument(inv.id)).toMatchObject({ currentVersion: 1, eventCount: 1 });
    // The same proposal again is the same proposal.
    expect(proposalOf(await w.service.correct(words(inv.id, BOT, "Agent memo")))).toBe(proposalId);
    // The agent's owner can't release it; another person can.
    expect((await w.engine.approve(proposalId, MICHAEL)).status).toBe("refused");
    expect((await w.engine.approve(proposalId, CONTROLLER)).status).toBe("posted");
    expect(await w.docs.loadDocument(inv.id)).toMatchObject({ status: "approved", currentVersion: 2, eventCount: 2 });
    expect((await w.docs.loadVersion(inv.id, 2))!).toMatchObject({ subtotal: 50000n, header: { memo: "Agent memo" } });
    expect(w.store.allJournals()).toHaveLength(1);
  });

  for (const [name, change] of [
    ["memo", (id: string) => words(id, MICHAEL, "Michael's memo")],
    ["amount", (id: string) => edit(id, { lines: [line("450.00")] })],
  ] as const) {
    it(`a person's ${name} correction goes ahead, and the agent's waiting proposal goes back to it`, async () => {
      const w = await world();
      const inv = await invoice(w);
      const proposalId = proposalOf(await w.service.correct(words(inv.id, BOT, "Agent memo")));
      const r = saved(await w.service.correct(change(inv.id)));
      expect(r.record).toMatchObject({ currentVersion: 2, eventCount: 2 });
      expect((await w.store.loadProposal(proposalId))!.status).toBe("returned");
      // It can no longer be approved, and the person's retry still replays.
      const late = await w.engine.approve(proposalId, CONTROLLER);
      expect(late.status === "refused" && late.errors.map((e) => e.code)).toEqual(["PROPOSAL_NOT_WAITING"]);
      expect(saved(await w.service.correct(change(inv.id))).record).toEqual(r.record);
      expect((await w.docs.loadVersion(inv.id, 2))!.header.memo).toBe(name === "memo" ? "Michael's memo" : undefined);
      // The agent proposes again on the new version.
      const again = proposalOf(await w.service.correct({ ...words(inv.id, BOT, "Agent memo"), expectedVersion: 2, lines: (name === "amount" ? [line("450.00")] : [line("500.00")]) }));
      expect(again).not.toBe(proposalId);
      expect((await w.engine.approve(again, CONTROLLER)).status).toBe("posted");
      expect((await w.docs.loadVersion(inv.id, 3))!.header.memo).toBe("Agent memo");
      expect(checkInvariants(w.store)).toEqual([]);
    });
  }

  it("a refused person's correction leaves the agent's proposal waiting", async () => {
    const w = await world();
    const inv = await invoice(w);
    const proposalId = proposalOf(await w.service.correct(words(inv.id, BOT, "Agent memo")));
    w.store.setPeriodStatus(US, "cal:2026:12", "closed");
    expect(refusal(await w.service.correct(edit(inv.id, { lines: [line("450.00")] }))).map((e) => e[0])).toEqual(["PERIOD_CLOSED"]);
    expect((await w.store.loadProposal(proposalId))!.status).toBe("waiting");
  });

  it("an agent's other correction doesn't displace its waiting proposal", async () => {
    const w = await world();
    const inv = await invoice(w);
    const proposalId = proposalOf(await w.service.correct(words(inv.id, BOT, "Agent memo")));
    expect(refusal(await w.service.correct(words(inv.id, BOT, "Another memo"))).map((e) => e[0])).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect((await w.store.loadProposal(proposalId))!.status).toBe("waiting");
  });
});

describe("a person's approve, void or unapprove wins over an AI agent's waiting proposal too (review of #67, round 2)", () => {
  const proposalOf = (r: DocumentResult) => { if (r.status !== "proposed") throw new Error(show(r)); return r.proposalId; };
  const returnedFor = (w: World, key: string) => w.store.loadCommand("natural", `proposal.return:${key}`);

  for (const edited of [false, true]) {
    it(edited
      ? "an agent proposes approving a draft that is then edited: a person approves the new version, and the proposal goes back"
      : "an agent proposes approving a draft: a person approves it directly, and the proposal goes back", async () => {
      const w = await world();
      const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("100.00")] }));
      const proposalId = proposalOf(await w.service.approve(d.documentId, 1, BOT));
      const version = edited
        ? saved(await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("120.00")] })).version
        : 1;
      const r = saved(await w.service.approve(d.documentId, version, CLERK));
      expect(r.record).toMatchObject({ status: "approved", number: "INV-000001", currentVersion: version, eventCount: 1 });
      expect(w.store.journal(r.record.journalIds[0]!)!.postedBy).toBe(CLERK);
      expect((await w.store.loadProposal(proposalId))!.status).toBe("returned");
      expect(await returnedFor(w, `doc:${d.documentId}:0:approve`)).toMatchObject({ principalId: CLERK, targetId: proposalId });
      // The agent's proposal can't be released now, and the person's retry replays.
      const late = await w.engine.approve(proposalId, CONTROLLER);
      expect(late.status === "refused" && late.errors.map((e) => e.code)).toEqual(["PROPOSAL_NOT_WAITING"]);
      expect(saved(await w.service.approve(d.documentId, version, CLERK)).record).toEqual(r.record);
      expect(w.store.allJournals()).toHaveLength(1);
      expect(checkInvariants(w.store)).toEqual([]);
    });
  }

  for (const event of ["void", "unapprove"] as const) {
    it(`an agent proposes to ${event} a document: a person's own ${event} goes ahead, and the proposal goes back`, async () => {
      const w = await world();
      const inv = await invoice(w);
      const proposalId = proposalOf(await w.service[event](inv.id, 1, BOT));
      const r = saved(await w.service[event](inv.id, 1, MICHAEL));
      expect(r.record).toMatchObject({ status: event === "void" ? "voided" : "draft", eventCount: 2 });
      expect((await w.store.loadProposal(proposalId))!.status).toBe("returned");
      expect(await returnedFor(w, `doc:${inv.id}:1:${event}`)).toMatchObject({ principalId: MICHAEL, targetId: proposalId });
      expect(w.store.allJournals()).toHaveLength(2);
      expect(verifyAuditChains(w.store.allAuditEntries(), w.store.auditChainHeads())).toMatchObject({ ok: true });
      expect(checkInvariants(w.store)).toEqual([]);
    });
  }

  it("spend money: a person's correction returns an agent's waiting proposal", async () => {
    const w = await world();
    const spend = (principalId: string, unitPrice: string, memo?: string, extra: Partial<SaveDraftRequest> = {}): SaveDraftRequest => ({
      kind: "cash", direction: "purchase", principalId,
      header: { entityId: US, documentDate: "2026-12-03", partyId: PAPERCO, bankAccountId: A.cash, reference: "Card", memo },
      lines: [{ accountId: A.supplies, description: "Paper", quantity: "1", unitPrice }], ...extra,
    });
    const d = saved(await w.service.saveDraft(spend(MICHAEL, "100.00")));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const proposalId = proposalOf(await w.service.correct(spend(BOT, "100.00", "Agent memo", { documentId: d.documentId, expectedVersion: 1 })));
    const r = saved(await w.service.correct(spend(MICHAEL, "90.00", undefined, { documentId: d.documentId, expectedVersion: 1 })));
    expect(r.record).toMatchObject({ currentVersion: 2, eventCount: 2 });
    expect((await w.store.loadProposal(proposalId))!.status).toBe("returned");
    expect(await returnedFor(w, `doc:${d.documentId}:1:correct`)).toMatchObject({ principalId: MICHAEL, targetId: proposalId });
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("an agent's proposal that lands while a person's correction is checked is returned: the person isn't refused", async () => {
    const w = await world();
    const inv = await invoice(w);
    const load = w.store.loadProposalByKey.bind(w.store);
    let raced = false;
    let agent: DocumentResult | undefined;
    // The agent's proposal commits just after the person's first read of the key.
    w.store.loadProposalByKey = async (scope: string, key: string) => {
      const before = await load(scope, key);
      if (!raced && key === `doc:${inv.id}:1:correct`) {
        raced = true;
        agent = await w.service.correct(edit(inv.id, { principalId: BOT, header: { ...header, memo: "Agent memo" } }));
      }
      return before;
    };
    const r = saved(await w.service.correct(edit(inv.id, { lines: [line("450.00")] })));
    expect(r.record).toMatchObject({ currentVersion: 2, eventCount: 2 });
    expect((await w.store.loadProposal(proposalOf(agent!)))!.status).toBe("returned");
    expect(checkInvariants(w.store)).toEqual([]);
  });
});
