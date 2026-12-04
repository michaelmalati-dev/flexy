// A retried request whose twin committed first replays it (LED-12). The
// services read balances and document state before they reach the engine;
// when the twin with the same key commits between those reads, the retry
// must get the twin's result, not a refusal built from the state the twin
// left behind. Each test lets the twin commit at that exact moment.

import { describe, expect, it } from "vitest";
import { checkInvariants, type SetupCommand } from "@flexy/ledger";
import { DocumentService, PaymentService, TaxReturnService, type DocumentResult, type MoneyResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, FEES, FX, PAPERCO, RECEIPTS_TRANSIT, TRANSIT, world } from "./world";
import { RacyStore } from "./racy";

const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }

async function racy() {
  const w = await world();
  const docs = new RacyStore(w.store);
  const service = new DocumentService(docs, w.engine, { now: () => "2026-12-03T20:00:00.000Z", realizedFxAccountId: FX });
  const payments = new PaymentService(docs, w.engine, { realizedFxAccountId: FX });
  /** Runs `call` twice; the first run commits just before the second one's next `read`. */
  async function twins<T>(read: "openItems" | "loadDocument" | "loadTaxReturn", call: () => Promise<T>): Promise<[T, T]> {
    let first: T | undefined;
    docs.before[read] = async () => { first = await call(); };
    const second = await call();
    if (first === undefined) throw new Error("the twin never ran");
    return [first, second];
  }
  return { ...w, docs, service, payments, twins };
}
type W = Awaited<ReturnType<typeof racy>>;

async function invoice(w: W, amount = "500.00") {
  const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header: { entityId: US, partyId: ACME, documentDate: "2026-12-01" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: amount }] }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  return { id: d.documentId, item: (await w.docs.openItemsFor(d.documentId))[0]!.item.id };
}
const receive = (w: W, key: string, amount: string, applications: { itemId: string; amount: string }[] = [], via: string = A.cash) => w.payments.record({
  key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount,
  via: { accountId: via }, applications,
});

describe("money: a retry whose twin committed first replays it", () => {
  it("record: the payment that settles an invoice in full", async () => {
    const w = await racy();
    const inv = await invoice(w);
    const [a, b] = await w.twins("openItems", () => receive(w, "pay", "500.00", [{ itemId: inv.item, amount: "500.00" }]));
    expect(b).toEqual(posted(a));
    expect(w.store.allSettlements()).toHaveLength(1);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("apply: money on account applied to an invoice", async () => {
    const w = await racy();
    const inv = await invoice(w);
    const money = posted(await receive(w, "pay", "500.00")).itemIds[0]!;
    const [a, b] = await w.twins("openItems", () => w.payments.apply({ key: "apply", principalId: MICHAEL, targetItemId: inv.item, sourceItemId: money, amount: "500.00", date: "2026-12-06" }));
    expect(b).toEqual(posted(a));
  });

  it("adjust: a write-off of what is left", async () => {
    const w = await racy();
    const inv = await invoice(w);
    const [a, b] = await w.twins("openItems", () => w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: inv.item, amount: "500.00", type: "write_off", accountId: A.supplies, reason: "Gone", date: "2026-12-06" }));
    expect(b).toEqual(posted(a));
  });

  it("payout and chargeback: a processor payout and a card chargeback", async () => {
    const w = await racy();
    const inv = await invoice(w);
    const card = posted(await receive(w, "card", "500.00", [{ itemId: inv.item, amount: "500.00" }], RECEIPTS_TRANSIT));
    const [p1, p2] = await w.twins("openItems", () => w.payments.payout({ key: "po", principalId: MICHAEL, entityId: US, itemIds: [card.itemIds[1]!], bankAccountId: A.cash, bankAmount: "490.00", fees: "10.00", feeAccountId: FEES, date: "2026-12-06" }));
    expect(p2).toEqual(posted(p1));
    const [c1, c2] = await w.twins("openItems", () => w.payments.chargeback({ key: "cb", principalId: MICHAEL, receiptItemId: card.itemIds[0]!, transitAccountId: RECEIPTS_TRANSIT, date: "2026-12-20" }));
    expect(c2).toEqual(posted(c1));
    expect(w.store.itemBalance(inv.item).tx).toBe(50000n);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("clear: a bank line, raced and retried later", async () => {
    const w = await racy();
    const refund = posted(await w.payments.record({ key: "refund", principalId: MICHAEL, entityId: US, partyId: PAPERCO, role: "supplier", direction: "out", date: "2026-12-10", currency: "USD", amount: "50.00", via: { accountId: TRANSIT } }));
    const clear = () => w.payments.clear({ key: "bank", principalId: MICHAEL, itemId: refund.itemIds[1]!, bankAccountId: A.cash, bankAmount: "50.00", date: "2026-12-11" });
    const [k1, k2] = await w.twins("openItems", clear);
    expect(k2).toEqual(posted(k1));
    expect(await clear()).toEqual(k1);

    expect(checkInvariants(w.store)).toEqual([]);
  });

  const codes = (r: MoneyResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]);

  it("refuses a key reused for something else, even when its checks would refuse it anyway", async () => {
    const w = await racy();
    const inv = await invoice(w);
    posted(await receive(w, "pay", "500.00", [{ itemId: inv.item, amount: "500.00" }]));
    expect(codes(await w.payments.adjust({ key: "pay", principalId: MICHAEL, itemId: inv.item, amount: "1.00", type: "write_off", accountId: A.supplies, reason: "x", date: "2026-12-06" }))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    // The same key with different content, including an amount that could never post: never the earlier payment.
    const other = await invoice(w, "300.00");
    expect(codes(await w.payments.record({
      key: "pay", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-07", currency: "USD", amount: "-1",
      via: { accountId: A.cash }, applications: [{ itemId: other.item, amount: "300.00" }],
    }))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(codes(await receive(w, "pay", "300.00", [{ itemId: other.item, amount: "300.00" }]))).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });

  it("refuses a write-off key reused with a different amount and no reason", async () => {
    const w = await racy();
    const inv = await invoice(w);
    posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: inv.item, amount: "10.00", type: "write_off", accountId: A.supplies, reason: "Small", date: "2026-12-06" }));
    expect(codes(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: inv.item, amount: "20.00", type: "write_off", accountId: A.supplies, reason: "", date: "2026-12-06" }))).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });
});

describe("tax: a retry whose twin committed first replays it", () => {
  it("remit: the remittance of a filed return", async () => {
    const w = await racy();
    const TAX = "acct-2200";
    const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(show(r)); };
    await run({ type: "account.create", account: { id: TAX, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    await run({ type: "taxCode.create", code: "SALES", name: "Sales tax", kind: "taxable", components: [{ id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header: { entityId: US, partyId: ACME, documentDate: "2026-12-02" }, lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "1000.00", taxCode: "SALES" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const returns = new TaxReturnService(w.docs, w.engine);
    const p = await returns.prepare({ entityId: US, authorities: ["State"], from: "2026-12-01", to: "2026-12-10" });
    if (p.status !== "prepared") throw new Error(show(p));
    // Filing reads nothing before the engine, so the engine's own replay answers a retry.
    const file = () => returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2026-12-11" });
    expect([(await file()).status, (await file()).status]).toEqual(["filed", "filed"]);
    const remit = () => returns.remit({ key: "remit", principalId: MICHAEL, returnId: p.id, date: "2026-12-12", viaAccountId: A.cash });
    const [r1, r2] = await w.twins("loadTaxReturn", remit);
    expect(r1.status).toBe("posted");
    expect(r2).toEqual(r1);
    expect(await remit()).toEqual(r1);
  });
});

describe("documents: a retry whose twin committed first replays it", () => {
  const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
  const lines = (unitPrice: string) => [{ accountId: A.software, description: "Work", quantity: "1", unitPrice }];

  it("approve, correct and void", async () => {
    const w = await racy();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: lines("100.00") }));
    const [a1, a2] = await w.twins("loadDocument", () => w.service.approve(d.documentId, 1, MICHAEL));
    expect([a2.status, saved(a2).record]).toEqual(["saved", saved(a1).record]);
    const change = { documentId: d.documentId, expectedVersion: 1, kind: "invoice" as const, direction: "sales" as const, principalId: MICHAEL, header, lines: lines("90.00") };
    const [c1, c2] = await w.twins("loadDocument", () => w.service.correct(change));
    expect([c2.status, saved(c2).record]).toEqual(["saved", saved(c1).record]);
    const [v1, v2] = await w.twins("loadDocument", () => w.service.void(d.documentId, 2, MICHAEL));
    expect([v2.status, saved(v2).record]).toEqual(["saved", saved(v1).record]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("two tabs correcting the same version differently: the second is told the document changed", async () => {
    const w = await racy();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: lines("100.00") }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const edit = (unitPrice: string) => ({ documentId: d.documentId, expectedVersion: 1, kind: "invoice" as const, direction: "sales" as const, principalId: MICHAEL, header, lines: lines(unitPrice) });
    saved(await w.service.correct(edit("90.00")));
    const second = await w.service.correct(edit("80.00"));
    expect(second.status === "refused" && second.errors.map((e) => e.code)).toEqual(["VERSION_STALE"]);
    expect((await w.docs.loadVersion(d.documentId, 2))!.subtotal).toBe(9000n);
  });

  it("unapprove", async () => {
    const w = await racy();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: lines("100.00") }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const [u1, u2] = await w.twins("loadDocument", () => w.service.unapprove(d.documentId, 1, MICHAEL));
    expect([u2.status, saved(u2).record]).toEqual(["saved", saved(u1).record]);
  });
});
