// A settlement that a correction applied again, released or corrected later (review of #72; #36 M2).
import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, BADDEBT, BOTH, DEPOSITS, DISCOUNTS, FX, dueOnPayment, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const net = (w: World, accountId: string, entity = US) => { const r = trialBalance(w.store, { entityIds: [entity] }).find((x) => x.accountId === accountId); return r ? r.debit - r.credit : 0n; };
function tiesOut(w: World): void {
  for (const entity of [US, UK]) for (const accountId of [A.receivables, DEPOSITS]) {
    const open = w.store.allOpenItems().filter((i) => i.controlAccountId === accountId && i.entityId === entity).reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
    expect([accountId, entity, open]).toEqual([accountId, entity, net(w, accountId, entity)]);
  }
  expect(checkInvariants(w.store)).toEqual([]);
}
async function liveOn(w: World, item: string) {
  const all = await w.docs.settlementsFor(item);
  const released = new Set(all.flatMap((x) => (x.releasesSettlementId ? [x.releasesSettlementId] : [])));
  return all.filter((x) => !x.releasesSettlementId && !released.has(x.id));
}
/** An untaxed invoice for `amount`, approved; `fix` corrects it to another amount, date, account or party. */
async function plain(w: World, amount: string, entityId = US, currency?: string, documentDate = "2026-12-03") {
  const req = (unitPrice: string, extra: { documentDate?: string; partyId?: string; accountId?: string } = {}) => ({
    header: { entityId, partyId: extra.partyId ?? ACME, documentDate: extra.documentDate ?? documentDate, currency },
    lines: [{ accountId: extra.accountId ?? A.software, description: "Work", quantity: "1", unitPrice }],
  });
  const d = saved(await w.draft("invoice", "sales", req(amount)));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
  let version = 1;
  const fix = (unitPrice: string, extra: { documentDate?: string; partyId?: string; accountId?: string } = {}) =>
    w.service.correct({ documentId: d.documentId, expectedVersion: version++, kind: "invoice", direction: "sales", principalId: MICHAEL, ...req(unitPrice, extra) });
  return { id: d.documentId, item, fix };
}
const receipt = (w: World, key: string, item: string, amount: string, extra: { discount?: string; entityId?: string; currency?: string; date?: string } = {}) => w.payments.record({
  key, principalId: MICHAEL, entityId: extra.entityId ?? US, partyId: ACME, role: "customer", direction: "in", date: extra.date ?? "2026-12-05", currency: extra.currency ?? "USD", amount,
  via: { accountId: extra.currency === "EUR" ? A.eurBank : A.cash }, applications: [{ itemId: item, amount, discount: extra.discount }], discountAccountId: extra.discount ? DISCOUNTS : undefined,
});
const TAX = "acct-2200", VAT = "acct-2250", PENDING = "acct-2251";

async function taxWorld() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(show(r)); };
  for (const [id, code, name] of [[TAX, "2200", "Sales tax payable"], [VAT, "2250", "VAT payable"], [PENDING, "2251", "VAT not yet due"]] as const) {
    await run({ type: "account.create", account: { id, code, name, type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  }
  await run({ type: "taxCode.create", code: "SALES", name: "Sales tax", kind: "taxable", components: [{ id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.10" }] }] });
  await run({ type: "taxCode.create", code: "VAT_CASH", name: "VAT, cash accounting", kind: "taxable", components: [{ id: "vat", name: "VAT", authority: "HMRC", accountId: VAT, rates: [{ from: "2026-01-01", rate: "0.2" }] }] });
  // Cash accounting: VAT falls due on payment, by the registration (LED-15).
  await dueOnPayment(w, "HMRC", PENDING);
  const lines = (unitPrice: string, taxCode: string) => [{ accountId: A.software, description: "Work", quantity: "1", unitPrice, taxCode }];
  const invoice = async (unitPrice: string, taxCode: string, documentDate: string) => {
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate }, lines: lines(unitPrice, taxCode) }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    return { id: d.documentId, item: (await w.docs.openItemsFor(d.documentId))[0]!.item.id };
  };
  const correct = (id: string, version: number, unitPrice: string, taxCode: string, documentDate: string, partyId = ACME) => w.service.correct({
    documentId: id, expectedVersion: version, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { entityId: US, partyId, documentDate }, lines: lines(unitPrice, taxCode) });
  const live = async (item: string) => {
    const all = await w.docs.settlementsFor(item);
    const released = new Set(all.flatMap((x) => (x.releasesSettlementId ? [x.releasesSettlementId] : [])));
    return all.filter((x) => !x.releasesSettlementId && !released.has(x.id));
  };
  return { ...w, invoice, correct, live };
}

describe("a write-off that a correction applied again (review of #72)", () => {
  it("1a. releasing a write-off that a correction applied again leaves the invoice's income and tax alone", async () => {
    const w = await taxWorld();
    const inv = await w.invoice("100.00", "SALES", "2026-12-03"); // 110.00 with tax
    posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: inv.item, amount: "110.00", accountId: BADDEBT, type: "write_off", date: "2026-12-07", reason: "Gone away" }));
    saved(await w.correct(inv.id, 1, "100.00", "SALES", "2026-12-04")); // a date change: the write-off is released and applied again
    const [writeOff] = await w.live(inv.item);
    posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: writeOff!.id, date: "2026-12-09" }));
    // On this branch: [0, 0, 0, 0], the document still approved and "paid".
    expect([net(w, A.receivables), net(w, A.software), net(w, TAX), net(w, BADDEBT)]).toEqual([11000n, -10000n, -1000n, 0n]);
  });

  it("1b. a later correction that drops such a write-off still posts", async () => {
    const w = await taxWorld();
    const inv = await w.invoice("100.00", "SALES", "2026-12-03");
    posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: inv.item, amount: "110.00", accountId: BADDEBT, type: "write_off", date: "2026-12-07", reason: "Gone away" }));
    saved(await w.correct(inv.id, 1, "100.00", "SALES", "2026-12-04"));
    // On this branch: refused with OPEN_ITEM_PAST_ZERO. On main: saved.
    expect((await w.correct(inv.id, 2, "100.00", "SALES", "2026-12-04", BOTH)).status).toBe("saved");
  });

  it("2. tax due on payment: half paid, half written off, corrected down to what was paid", async () => {
    const w = await taxWorld();
    const inv = await w.invoice("1000.00", "VAT_CASH", "2026-12-02"); // 1,200.00 with 200.00 of VAT not yet due
    posted(await w.payments.record({ key: "p", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-10", currency: "USD", amount: "600.00", via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: "600.00" }] }));
    posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: inv.item, amount: "600.00", accountId: BADDEBT, type: "write_off", date: "2026-12-15", reason: "Customer closed" }));
    saved(await w.correct(inv.id, 1, "500.00", "VAT_CASH", "2026-12-02")); // now 600.00, all of it paid in cash
    // On this branch: [-10000, 0, 0, 0]: the 100.00 of VAT stays "not yet due" on a fully paid invoice.
    expect([net(w, PENDING), net(w, VAT), net(w, BADDEBT), net(w, A.receivables)]).toEqual([0n, -10000n, 0n, 0n]);
  });
});

describe("more of the same: part paid, tax due on payment, and other shapes (review of #72)", () => {
  it("1c. part paid and part written off, date corrected, then the write-off released: only the write-off comes back", async () => {
    const w = await taxWorld();
    const inv = await w.invoice("100.00", "SALES", "2026-12-03");
    posted(await receipt(w, "p1", inv.item, "60.00"));
    posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: inv.item, amount: "50.00", accountId: BADDEBT, type: "write_off", date: "2026-12-07", reason: "Dispute" }));
    saved(await w.correct(inv.id, 1, "100.00", "SALES", "2026-12-04"));
    const wo = (await w.live(inv.item)).find((x) => x.type === "write_off")!;
    posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: wo.id, date: "2026-12-09" }));
    expect([net(w, A.receivables), net(w, A.software), net(w, TAX), net(w, BADDEBT)]).toEqual([5000n, -10000n, -1000n, 0n]);
    expect((await w.service.settlementState(inv.id))!.state).toBe("part_paid");
    tiesOut(w);
  });

  it("1d. with tax due on payment, the income account changed, then the write-off released", async () => {
    const w = await taxWorld();
    const inv = await w.invoice("1000.00", "VAT_CASH", "2026-12-02");
    posted(await receipt(w, "p1", inv.item, "600.00", { date: "2026-12-10" }));
    posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: inv.item, amount: "600.00", accountId: BADDEBT, type: "write_off", date: "2026-12-15", reason: "Customer closed" }));
    saved(await w.service.correct({ documentId: inv.id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: US, partyId: ACME, documentDate: "2026-12-02" }, lines: [{ accountId: A.sales, description: "Work", quantity: "1", unitPrice: "1000.00", taxCode: "VAT_CASH" }] }));
    const wo = (await w.live(inv.item)).find((x) => x.type === "write_off")!;
    posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: wo.id, date: "2026-12-18" }));
    // The invoice's income and its 200.00 of VAT stand; the bad debt is gone and 600.00 is owed again.
    expect([net(w, A.sales), net(w, PENDING) + net(w, VAT), net(w, BADDEBT), net(w, A.receivables)]).toEqual([-100000n, -20000n, 0n, 60000n]);
    tiesOut(w);
  });

  it("1e. a EUR taxed invoice, part written off, amount corrected, then the write-off released: what is owed stays owed", async () => {
    const w = await taxWorld();
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: "2026-12-03", currency: "EUR" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "100.00", taxCode: "SALES" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    posted(await w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: item, amount: "50.00", accountId: BADDEBT, type: "write_off", date: "2026-12-07", reason: "Dispute" }));
    saved(await w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: UK, partyId: ACME, documentDate: "2026-12-03", currency: "EUR" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "90.00", taxCode: "SALES" }] }));
    const [wo] = await liveOn(w, item);
    posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: wo!.id, date: "2026-12-09" }));
    // EUR 99.00 at 0.8350.
    expect([w.store.itemBalance(item), net(w, BADDEBT, UK)]).toEqual([{ tx: 9900n, functional: 8267n }, 0n]);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("unpaid");
    tiesOut(w);
  });
});

describe("one discount item with two settlements (review of #72, S5)", () => {
  /** A 7.50 discount of which a correction kept 2.50; the invoice back at 375.00 and the other 5.00 applied again. */
  async function twoOnOne() {
    const w = await world();
    const inv = await plain(w, "375.00");
    const r = posted(await receipt(w, "r", inv.item, "367.50", { discount: "7.50" }));
    saved(await inv.fix("370.00"));
    saved(await inv.fix("375.00"));
    posted(await w.payments.apply({ key: "reuse", principalId: MICHAEL, targetItemId: inv.item, sourceItemId: r.itemIds[1]!, amount: "5.00", date: "2026-12-06", type: "discount" }));
    const live = await liveOn(w, r.itemIds[1]!);
    expect(live.map((x) => x.amount)).toEqual([250n, 500n]);
    return { w, inv, discountItem: r.itemIds[1]!, live };
  }

  it("released one at a time: the discount's journal stays while the other settlement still uses it, and reverses with the last", async () => {
    const { w, inv, discountItem, live } = await twoOnOne();
    posted(await w.payments.release({ key: "first", principalId: MICHAEL, settlementId: live[0]!.id, date: "2026-12-09" }));
    expect([net(w, DISCOUNTS), w.store.itemBalance(discountItem).tx, w.store.itemBalance(inv.item).tx]).toEqual([750n, -250n, 250n]);
    tiesOut(w);
    posted(await w.payments.release({ key: "last", principalId: MICHAEL, settlementId: live[1]!.id, date: "2026-12-10" }));
    expect([net(w, DISCOUNTS), w.store.itemBalance(discountItem).tx, w.store.itemBalance(inv.item).tx]).toEqual([0n, 0n, 750n]);
    tiesOut(w);
  });

  it("released together by a party change: the discount's journal reverses once", async () => {
    const { w, inv, discountItem } = await twoOnOne();
    saved(await inv.fix("375.00", { partyId: BOTH }));
    expect([net(w, DISCOUNTS), w.store.itemBalance(discountItem)]).toEqual([0n, { tx: 0n, functional: 0n }]);
    tiesOut(w);
  });
});

describe("what a correction says and keeps (review of #72, S3, S4, S7)", () => {
  it("S4. a deposit application kept in part: the rest is a credit with the party, and the words say so", async () => {
    const w = await world();
    const dep = posted(await w.payments.record({ key: "d1", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-02", currency: "USD", amount: "500.00", via: { accountId: A.cash }, depositAccountId: DEPOSITS }));
    const inv = await plain(w, "2000.00", US, undefined, "2026-12-05");
    posted(await w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "500.00", date: "2026-12-05" }));
    const req = { documentId: inv.id, expectedVersion: 1, kind: "invoice" as const, direction: "sales" as const, principalId: MICHAEL,
      header: { entityId: US, partyId: ACME, documentDate: "2026-12-05" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "300.00" }] };
    const preview = await w.service.previewCorrection(req);
    if (preview.status !== "preview") throw new Error(show(preview));
    expect(preview.sentences.join(" ")).toContain("200.00 USD of the 2026-12-05 deposit applied becomes a credit with Acme Corp.");
    saved(await w.service.correct(req));
    // True to the words: the 200.00 is a credit on receivables, not back in customer deposits.
    expect([net(w, DEPOSITS), net(w, A.receivables)]).toEqual([0n, -20000n]);
    // Given way in full, it does go back to the deposit.
    const again = { ...req, expectedVersion: 2, header: { ...req.header, partyId: BOTH } };
    const p2 = await w.service.previewCorrection(again);
    if (p2.status !== "preview") throw new Error(show(p2));
    expect(p2.sentences.join(" ")).toContain("goes back to the deposit");
  });

  it("S3. a foreign amount correction keeps a deposit's rate gap on the invoice's income (decision 5)", async () => {
    const w = await world();
    const dep = posted(await w.payments.record({ key: "d1", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-02", currency: "EUR", amount: "1000.00", via: { accountId: A.eurBank }, depositAccountId: DEPOSITS }));
    const inv = await plain(w, "2000.00", UK, "EUR", "2026-12-15");
    posted(await w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "1000.00", date: "2026-12-15" }));
    expect(net(w, FX, UK)).toBe(0n);
    saved(await inv.fix("1900.00"));
    expect(net(w, FX, UK)).toBe(0n);
    // EUR 1,900.00 at 0.8333, plus the 1.70 the deposit's own rate adds.
    expect(net(w, A.software, UK)).toBe(-158327n - 170n);
    tiesOut(w);
  });

  it("S3. an amount correction that also moves the income account takes the deposit's rate gap with it", async () => {
    const w = await world();
    const dep = posted(await w.payments.record({ key: "d1", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-02", currency: "EUR", amount: "1000.00", via: { accountId: A.eurBank }, depositAccountId: DEPOSITS }));
    const inv = await plain(w, "2000.00", UK, "EUR", "2026-12-15");
    posted(await w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "1000.00", date: "2026-12-15" }));
    saved(await inv.fix("1900.00", { accountId: A.sales }));
    expect([net(w, FX, UK), net(w, A.software, UK), net(w, A.sales, UK)]).toEqual([0n, 0n, -158327n - 170n]);
    tiesOut(w);
  });

  it("S3. a deposit that came first, at the document's rate: a date correction puts the new gap on income too", async () => {
    const w = await world();
    const dep = posted(await w.payments.record({ key: "d1", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-02", currency: "EUR", amount: "1000.00", via: { accountId: A.eurBank }, depositAccountId: DEPOSITS }));
    const inv = await plain(w, "2000.00", UK, "EUR", "2026-12-05");
    posted(await w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: inv.item, amount: "1000.00", date: "2026-12-05" }));
    expect([net(w, FX, UK), net(w, A.software, UK)]).toEqual([0n, -167000n]); // both at 0.8350: no gap
    saved(await inv.fix("2000.00", { documentDate: "2026-12-16" })); // now at 0.8333
    // EUR 2,000.00 at 0.8333, plus the 1.70 the deposit's own rate adds to the covered half.
    expect([net(w, FX, UK), net(w, A.software, UK)]).toEqual([0n, -166660n - 170n]);
    tiesOut(w);
  });

  it("S7. a payment whose discount a correction applied again still takes its discount with it", async () => {
    const w = await world();
    const inv = await plain(w, "375.00", UK, "EUR");
    posted(await receipt(w, "r", inv.item, "367.50", { discount: "7.50", entityId: UK, currency: "EUR", date: "2026-12-16" }));
    saved(await inv.fix("380.00")); // a foreign amount change applies both again, under new IDs
    const cash = (await liveOn(w, inv.item)).find((x) => x.type === "cash")!;
    const bounce = posted(await w.payments.release({ key: "bounce", principalId: MICHAEL, settlementId: cash.id, date: "2026-12-20" }));
    expect(bounce.settlementIds).toHaveLength(2);
    expect([w.store.itemBalance(inv.item).tx, net(w, DISCOUNTS, UK)]).toEqual([38000n, 0n]);
    tiesOut(w);
  });
});

describe("a correction never leaves home-currency value on a closed item (review of #72, S1)", () => {
  it("a coding change on a paid EUR invoice, after a rate was added for an earlier day", async () => {
    const w = await world();
    const inv = await plain(w, "1000.00", UK, "EUR", "2026-12-10"); // posted at the Dec 1 rate, 0.8350
    posted(await receipt(w, "pay", inv.item, "1000.00", { entityId: UK, currency: "EUR", date: "2026-12-16" }));
    expect((await w.cmd({ type: "rate.add", rate: { from: "EUR", to: "GBP", date: "2026-12-08", type: "daily", rate: "0.8400", source: "test" } })).status).toBe("done");
    saved(await inv.fix("1000.00", { accountId: A.sales }));
    expect(w.store.itemBalance(inv.item)).toEqual({ tx: 0n, functional: 0n });
    // The replacement is at 0.8400 (GBP 840.00); the receipt was worth 833.30.
    expect([net(w, A.sales, UK), net(w, FX, UK)]).toEqual([-84000n, 670n]);
    tiesOut(w);
  });
});

describe("a currency difference on the other item, and a backdated document (round 2 of #72)", () => {
  /** A EUR document in the UK entity, approved; `fix` corrects it. */
  async function eurDoc(w: World, kind: "invoice" | "credit_note", date: string, price: string) {
    const req = (unitPrice: string, extra: { documentDate?: string; accountId?: string } = {}) => ({
      header: { entityId: UK, partyId: ACME, documentDate: extra.documentDate ?? date, currency: "EUR" },
      lines: [{ accountId: extra.accountId ?? A.software, description: "Work", quantity: "1", unitPrice }],
    });
    const d = saved(await w.draft(kind, "sales", req(price)));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    let version = 1;
    const fix = (unitPrice: string, extra: { documentDate?: string; accountId?: string } = {}) =>
      w.service.correct({ documentId: d.documentId, expectedVersion: version++, kind, direction: "sales", principalId: MICHAEL, ...req(unitPrice, extra) });
    return { item: (await w.docs.openItemsFor(d.documentId))[0]!.item.id, fix };
  }

  // A credit note of Dec 16 (0.8333) applied to an invoice of Dec 3 (0.8350): the 0.17 difference sits on the invoice.
  for (const [change, price, extra, invoice, credit] of [
    ["up", "110.00", {}, { tx: 90000n, functional: 75150n }, { tx: -1000n, functional: -833n }],
    ["down", "90.00", {}, { tx: 91000n, functional: 75985n }, { tx: 0n, functional: 0n }],
    ["date", "100.00", { documentDate: "2026-12-17" }, { tx: 90000n, functional: 75150n }, { tx: 0n, functional: 0n }],
    ["coding", "100.00", { accountId: A.sales }, { tx: 90000n, functional: 75150n }, { tx: 0n, functional: 0n }],
  ] as const) {
    it(`an applied EUR credit note corrected (${change}): both items end at their own rates`, async () => {
      const w = await world();
      const inv = await eurDoc(w, "invoice", "2026-12-03", "1000.00");
      const cn = await eurDoc(w, "credit_note", "2026-12-16", "100.00");
      posted(await w.payments.apply({ key: "a", principalId: MICHAEL, targetItemId: inv.item, sourceItemId: cn.item, amount: "100.00", date: "2026-12-16", type: "credit_note" }));
      // The coding change follows a rate added for the credit note's day, so its replacement converts to another value.
      if (change === "coding") expect((await w.cmd({ type: "rate.add", rate: { from: "EUR", to: "GBP", date: "2026-12-16", type: "daily", rate: "0.8380", source: "test" } })).status).toBe("done");
      saved(await cn.fix(price, extra));
      expect([w.store.itemBalance(inv.item), w.store.itemBalance(cn.item)]).toEqual([invoice, credit]);
      tiesOut(w);
    });
  }

  it("a receipt applied as the target, then the invoice's amount corrected", async () => {
    const w = await world();
    const inv = await eurDoc(w, "invoice", "2026-12-03", "1000.00");
    const r = posted(await w.payments.record({ key: "r", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-16", currency: "EUR", amount: "1000.00", via: { accountId: A.eurBank } }));
    posted(await w.payments.apply({ key: "a", principalId: MICHAEL, targetItemId: r.itemIds[0]!, sourceItemId: inv.item, amount: "1000.00", date: "2026-12-16" }));
    saved(await inv.fix("1100.00"));
    expect([w.store.itemBalance(inv.item), w.store.itemBalance(r.itemIds[0]!)]).toEqual([{ tx: 10000n, functional: 8350n }, { tx: 0n, functional: 0n }]);
    tiesOut(w);
  });

  for (const second of ["amount", "date"] as const) {
    it(`a backdated invoice paid in between, then its ${second} corrected: the settlement isn't dated before the invoice's item`, async () => {
      const w = await world();
      const inv = await eurDoc(w, "invoice", "2026-12-10", "1000.00");
      saved(await inv.fix("1000.00", { documentDate: "2026-12-03" })); // the item keeps Dec 10
      const r = posted(await w.payments.record({ key: "r", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "EUR", amount: "400.00", via: { accountId: A.eurBank } }));
      posted(await w.payments.apply({ key: "a", principalId: MICHAEL, targetItemId: inv.item, sourceItemId: r.itemIds[0]!, amount: "400.00", date: "2026-12-05" }));
      saved(await (second === "amount" ? inv.fix("1100.00", { documentDate: "2026-12-03" }) : inv.fix("1000.00", { documentDate: "2026-12-04" })));
      expect(w.store.itemBalance(inv.item).tx).toBe(second === "amount" ? 70000n : 60000n);
      tiesOut(w);
    });
  }
});
