// Changing a posted document. Done when worked example 5 posts exactly as
// shown, each of the four kinds of change does what the design's table says,
// and random corrections leave every control account equal to its items.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance } from "@flexy/ledger";
import type { DocumentResult, MoneyResult, SaveDraftRequest } from "../src";
import { A, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, AP, BOTH, FX, PAPERCO, TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;

function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(`expected saved, got ${show(r)}`);
  return r;
}
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${show(r)}`);
  return r;
}
function show(x: unknown): string { return JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v)); }
function codes(r: DocumentResult): string[] { return r.status === "refused" ? r.errors.map((e) => e.code) : []; }
function net(w: World, accountId: string, entity = US): bigint {
  const r = trialBalance(w.store, { entityIds: [entity] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
function tiesOut(w: World): void {
  for (const entity of [US, UK]) for (const accountId of [A.receivables, AP, TRANSIT]) {
    const open = w.store.allOpenItems().filter((i) => i.controlAccountId === accountId && i.entityId === entity)
      .reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
    expect([accountId, entity, open]).toEqual([accountId, entity, net(w, accountId, entity)]);
  }
  expect(checkInvariants(w.store)).toEqual([]);
}

/** A bill of `amount` to office supplies, approved, and paid in full on Dec 5. */
async function paidBill(w: World, amount = "1000.00") {
  const header = { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03" };
  const lines = [{ accountId: A.supplies, description: "Repairs", quantity: "1", unitPrice: amount }];
  const d = saved(await w.draft("invoice", "purchase", { header, lines }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
  const pay = posted(await w.payments.record({
    key: `pay-${d.documentId}`, principalId: MICHAEL, entityId: US, partyId: PAPERCO, role: "supplier", direction: "out",
    date: "2026-12-05", currency: "USD", amount, via: { accountId: A.cash }, applications: [{ itemId: item, amount }],
  }));
  const edit = (over: Partial<SaveDraftRequest> = {}): SaveDraftRequest => ({
    documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL, header, lines, ...over,
  });
  return { id: d.documentId, item, money: pay.itemIds[0]!, edit, header, lines };
}

describe("worked example 5: a paid bill turns out to be too high", () => {
  it("previews in plain words, then reverses, replaces at 900.00 and leaves 100.00 as a credit", async () => {
    const w = await world();
    const b = await paidBill(w);
    const cashBefore = w.store.allJournals().filter((j) => j.lines.some((l) => l.accountId === A.cash)).map((j) => j.id);
    const change = b.edit({ lines: [{ ...b.lines[0]!, unitPrice: "900.00" }] });

    const preview = await w.service.previewCorrection(change);
    if (preview.status !== "preview") throw new Error(show(preview));
    expect(preview.kind).toBe("amount");
    expect(preview.sentences).toEqual([
      "Office supplies down 100.00 USD.",
      "100.00 USD of the 2026-12-05 payment becomes a credit with PaperCo.",
      "Nothing will be left open on BILL-000001.",
    ]);
    expect(w.store.allJournals().length).toBe(2); // the preview posted nothing

    const r = saved(await w.service.correct(change));
    expect(r.record).toMatchObject({ status: "approved", number: "BILL-000001", currentVersion: 2, eventCount: 2 });
    expect(r.current.subtotal).toBe(90000n);
    const [reversal, replacement] = r.record.journalIds.length === 1
      ? [w.store.allJournals().at(-2)!, w.store.journal(r.record.journalIds[0]!)!] : [undefined, undefined];
    expect(reversal!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([[AP, 100000n], [A.supplies, -100000n]]);
    expect(replacement!.lines.map((l) => [l.accountId, l.functionalAmount])).toEqual([[AP, -90000n], [A.supplies, 90000n]]);
    expect(reversal!.correctionId).toBeDefined();
    expect(reversal!.correctionId).toBe(replacement!.correctionId);
    expect([reversal!.lines[0]!.subledgerRecordId, replacement!.lines[0]!.subledgerRecordId]).toEqual([b.item, b.item]);

    expect(w.store.itemBalance(b.item).tx).toBe(0n);
    expect(w.store.itemBalance(b.money).tx).toBe(10000n); // a credit with the supplier
    expect((await w.service.settlementState(b.id))!.state).toBe("paid");
    // The payment's cash entry doesn't change.
    expect(w.store.allJournals().filter((j) => j.lines.some((l) => l.accountId === A.cash)).map((j) => j.id)).toEqual(cashBefore);
    expect([net(w, AP), net(w, A.supplies), net(w, A.cash)]).toEqual([10000n, 90000n, -100000n]);
    tiesOut(w);
  });
});

describe("the four kinds of change", () => {
  it("words: a new version, nothing posts", async () => {
    const w = await world();
    const b = await paidBill(w);
    const before = w.store.allJournals().length;
    const r = saved(await w.service.correct(b.edit({ header: { ...b.header, memo: "Per call with PaperCo", reference: "R-77" } })));
    // It counts as an event of the document (its own request key, so a retry replays), and posts no journal.
    expect([r.record.currentVersion, r.record.eventCount, w.store.allJournals().length]).toEqual([2, 2, before]);
    expect(r.record.journalIds).toEqual((await w.docs.loadDocument(b.id))!.journalIds);
    expect(r.record.journalIds).toHaveLength(1);
    expect(r.current.header.memo).toBe("Per call with PaperCo");
  });

  it("coding: both journals name the same item, and payments stay applied", async () => {
    const w = await world();
    const b = await paidBill(w, "240.00");
    const settlementsBefore = w.store.allSettlements().length;
    const preview = await w.service.previewCorrection(b.edit({ lines: [{ ...b.lines[0]!, accountId: A.software }] }));
    expect(preview.status === "preview" && preview.sentences.slice(0, 2)).toEqual(["Office supplies down 240.00 USD.", "Software up 240.00 USD."]);
    const r = saved(await w.service.correct(b.edit({ lines: [{ ...b.lines[0]!, accountId: A.software }] })));
    expect(w.store.journal(r.record.journalIds[0]!)!.lines[0]!.subledgerRecordId).toBe(b.item);
    expect(w.store.allSettlements().length).toBe(settlementsBefore);
    expect((await w.service.settlementState(b.id))!.state).toBe("paid");
    expect([net(w, A.supplies), net(w, A.software)]).toEqual([0n, 24000n]);
    tiesOut(w);
  });

  it("amount up: payments stay applied and the rest is open", async () => {
    const w = await world();
    const b = await paidBill(w);
    saved(await w.service.correct(b.edit({ lines: [{ ...b.lines[0]!, unitPrice: "1100.00" }] })));
    expect(w.store.itemBalance(b.item).tx).toBe(-10000n);
    expect((await w.service.settlementState(b.id))!.state).toBe("part_paid");
    tiesOut(w);
  });

  it("amount down with two payments: the newest gives way first", async () => {
    const w = await world();
    const inv = saved(await w.draft("invoice", "sales", { lines: [{ accountId: A.software, description: "Fee", quantity: "1", unitPrice: "1000.00" }] }));
    saved(await w.service.approve(inv.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(inv.documentId))[0]!.item.id;
    const receive = async (k: string, date: string, amount: string) => posted(await w.payments.record({
      key: k, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date, currency: "USD", amount,
      via: { accountId: A.cash }, applications: [{ itemId: item, amount }],
    })).itemIds[0]!;
    const first = await receive("r1", "2026-12-05", "600.00");
    const second = await receive("r2", "2026-12-06", "400.00");
    const v = (await w.docs.loadVersion(inv.documentId, 1))!;
    saved(await w.service.correct({
      documentId: inv.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" },
      lines: [{ accountId: A.software, description: v.lines[0]!.description, quantity: "1", unitPrice: "700.00" }],
    }));
    expect([w.store.itemBalance(first).tx, w.store.itemBalance(second).tx, w.store.itemBalance(item).tx]).toEqual([0n, -30000n, 0n]);
    tiesOut(w);
  });

  it("party: every settlement is released, the money stays with the old party, and a new item opens", async () => {
    const w = await world();
    const b = await paidBill(w, "300.00");
    const r = saved(await w.service.correct(b.edit({ header: { ...b.header, partyId: BOTH } })));
    expect(w.store.itemBalance(b.item).tx).toBe(0n);
    expect(w.store.itemBalance(b.money).tx).toBe(30000n); // PaperCo's payment is now a credit with PaperCo
    const items = await w.docs.openItemsFor(b.id);
    const current = items.find((i) => i.item.partyId === BOTH)!;
    expect([current.open, w.store.journal(r.record.journalIds[0]!)!.lines[0]!.partyId]).toEqual([-30000n, BOTH]);
    expect((await w.service.settlementState(b.id))!.state).toBe("unpaid");
    tiesOut(w);
  });

  it("date: settlements are applied again at the new rate, with the currency difference worked out afresh", async () => {
    const w = await world();
    const header = { entityId: UK, partyId: PAPERCO, documentDate: "2026-12-03", currency: "EUR" };
    const lines = [{ accountId: A.supplies, description: "Paper", quantity: "1", unitPrice: "1200.00" }];
    const d = saved(await w.draft("invoice", "purchase", { header, lines }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    posted(await w.payments.record({
      key: "eur", principalId: MICHAEL, entityId: UK, partyId: PAPERCO, role: "supplier", direction: "out", date: "2026-12-16",
      currency: "EUR", amount: "1200.00", via: { accountId: TRANSIT, amount: "1020.00" }, applications: [{ itemId: item, amount: "1200.00" }],
    }));
    expect(net(w, FX, UK)).toBe(1800n); // 1,020.00 paid less 1,002.00 booked at 0.8350
    saved(await w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL, header: { ...header, documentDate: "2026-12-15" }, lines }));
    // Booked again at 0.8333: 999.96, so the loss is now 20.04.
    expect([net(w, FX, UK), net(w, A.supplies, UK), net(w, AP, UK)]).toEqual([2004n, 99996n, 0n]);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("paid");
    tiesOut(w);
  });
});

describe("a foreign item that a correction closes holds no home-currency value (#64, CLS-11)", () => {
  it("amount down to exactly what was paid, in EUR: the payment is applied again, so no rounding is left on the item", async () => {
    const w = await world();
    const header = { entityId: UK, partyId: ACME, documentDate: "2026-12-03", currency: "EUR" };
    const line = (unitPrice: string) => [{ accountId: A.software, description: "Work", quantity: "1", unitPrice }];
    const d = saved(await w.draft("invoice", "sales", { header, lines: line("0.05") }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    // EUR 0.05 at 0.8350 is GBP 0.04; the 0.03 paid carries 0.02 of it by share but is worth 0.03 on its own.
    posted(await w.payments.record({
      key: "r", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-03", currency: "EUR", amount: "0.03",
      via: { accountId: A.eurBank }, applications: [{ itemId: item, amount: "0.03" }],
    }));
    saved(await w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: line("0.03") }));
    expect(w.store.itemBalance(item)).toEqual({ tx: 0n, functional: 0n });
    expect(net(w, FX, UK)).toBe(0n);
    tiesOut(w);
  });
});

describe("changes to tax are classed by what posts (LED-2, LED-16, DOC-3)", () => {
  const TAX = "acct-2200";
  async function taxed() {
    const w = await world();
    const ok = async (r: Promise<{ status: string }>) => { const x = await r; if (x.status !== "done") throw new Error(show(x)); };
    await ok(w.cmd({ type: "account.create", account: { id: TAX, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } }));
    await ok(w.cmd({ type: "taxCode.create", code: "SALES", name: "State and city sales tax", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] },
      { id: "city", name: "City", authority: "City", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.02" }] },
    ] }));
    return w;
  }
  const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
  const line = (unitPrice: string, taxCode: string) => ({ accountId: A.software, description: "Goods", quantity: "1", unitPrice, taxCode });

  it("a change of tax code that lowers the total below what was paid releases the excess as a credit", async () => {
    const w = await taxed();
    const d = saved(await w.draft("invoice", "sales", { header, lines: [line("100.00", "SALES")] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    const money = posted(await w.payments.record({
      key: "r", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD",
      amount: "108.25", via: { accountId: A.cash }, applications: [{ itemId: item, amount: "108.25" }],
    })).itemIds[0]!;
    const change: SaveDraftRequest = { documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [line("100.00", "OUT_OF_SCOPE")] };
    const preview = await w.service.previewCorrection(change);
    expect(preview.status === "preview" && preview.kind).toBe("amount");
    saved(await w.service.correct(change));
    // The invoice now owes 100.00 and is paid; the 8.25 excess is a credit with Acme on its payment.
    expect([w.store.itemBalance(item).tx, w.store.itemBalance(money).tx, net(w, TAX)]).toEqual([0n, -825n, 0n]);
    expect((await w.service.settlementState(d.documentId))!.state).toBe("paid");
    tiesOut(w);
  });

  it("a change of tax mode alone posts: the journal, the item and the tax follow the document", async () => {
    const w = await taxed();
    const d = saved(await w.draft("invoice", "sales", { header, lines: [line("108.25", "SALES")] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    expect([w.store.itemBalance(item).tx, net(w, TAX)]).toEqual([11719n, -894n]);
    const r = saved(await w.service.correct({
      documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { ...header, taxMode: "inclusive" }, lines: [line("108.25", "SALES")],
    }));
    expect(r.record.eventCount).toBe(2);
    expect([w.store.itemBalance(item).tx, net(w, TAX), net(w, A.software)]).toEqual([10825n, -825n, -10000n]);
    tiesOut(w);
  });
});

describe("what an edit can't do", () => {
  it("refuses another entity, a stale version, a draft, a voided document, and a closed period", async () => {
    const w = await world();
    const b = await paidBill(w);
    expect(codes(await w.service.correct(b.edit({ header: { ...b.header, entityId: UK } })))).toEqual(["ENTITY_CHANGE"]);
    expect(codes(await w.service.correct(b.edit({ expectedVersion: 7 })))).toEqual(["VERSION_STALE"]);
    const draft = saved(await w.draft("invoice", "sales"));
    expect(codes(await w.service.correct({ documentId: draft.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" }, lines: [] }))).toEqual(["NOT_APPROVED"]);
    w.store.setPeriodStatus(US, "cal:2026:12", "closed");
    expect(codes(await w.service.correct(b.edit({ lines: [{ ...b.lines[0]!, unitPrice: "900.00" }] })))).toEqual(["PERIOD_CLOSED"]);
    expect(w.store.itemBalance(b.item).tx).toBe(0n);
  });

  it("posts a retried correction once", async () => {
    const w = await world();
    const b = await paidBill(w);
    const change = b.edit({ lines: [{ ...b.lines[0]!, unitPrice: "950.00" }] });
    const [x, y] = await Promise.all([w.service.correct(change), w.service.correct(change)]);
    // The same edit sent twice is one correction: both calls get the same new version.
    expect(saved(y).record).toEqual(saved(x).record);
    expect(saved(x).record).toMatchObject({ currentVersion: 2, eventCount: 2 });
    expect([saved(x).current.subtotal, saved(y).current.subtotal]).toEqual([95000n, 95000n]);
    expect(w.store.allJournals().filter((j) => j.type === "reversal").length).toBe(1);
    tiesOut(w);
  });

  it("two different corrections at once: one wins, and the other is told the document changed", async () => {
    const w = await world();
    const b = await paidBill(w);
    const to = (unitPrice: string) => w.service.correct(b.edit({ lines: [{ ...b.lines[0]!, unitPrice }] }));
    const [x, y] = await Promise.all([to("950.00"), to("900.00")]);
    expect(saved(x).current.subtotal).toBe(95000n);
    expect(y.status === "refused" && y.errors.map((e) => e.code)).toEqual(["VERSION_STALE"]);
    expect((await w.docs.loadDocument(b.id))!).toMatchObject({ currentVersion: 2, eventCount: 2 });
    expect(w.store.allJournals().filter((j) => j.type === "reversal").length).toBe(1);
    tiesOut(w);
  });
});

describe("random corrections: control accounts always equal their items (CLS-11)", () => {
  const COUNT = Number(process.env.TIE_OUT_COUNT ?? 300);
  it(`holds over ${COUNT} random bills, payments and corrections`, async () => {
    const w = await world();
    let seed = 5;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const amount = () => `${1 + rnd(2000)}.${String(rnd(100)).padStart(2, "0")}`;
    const bills: { id: string; version: number; header: SaveDraftRequest["header"]; price: string }[] = [];
    for (let i = 0; i < COUNT; i++) {
      const roll = rnd(10);
      if (roll < 3 || !bills.length) {
        const price = amount();
        const header = { entityId: US, partyId: rnd(2) ? PAPERCO : BOTH, documentDate: "2026-12-03" };
        const d = await w.draft("invoice", "purchase", { header, lines: [{ accountId: A.supplies, description: "x", quantity: "1", unitPrice: price }] });
        if (d.status === "saved" && (await w.service.approve(d.documentId, 1, MICHAEL)).status === "saved") bills.push({ id: d.documentId, version: 1, header, price });
      } else if (roll < 6) {
        const b = bills[rnd(bills.length)]!;
        const item = (await w.docs.openItemsFor(b.id)).find((x) => x.open !== 0n);
        if (!item) continue;
        const owed = -item.open;
        const a = (owed * BigInt(1 + rnd(100))) / 100n;
        if (a <= 0n) continue;
        const text = `${a / 100n}.${String(a % 100n).padStart(2, "0")}`;
        await w.payments.record({ key: `p${i}`, principalId: MICHAEL, entityId: US, partyId: item.item.partyId, role: "supplier", direction: "out",
          date: `2026-12-${String(4 + rnd(10)).padStart(2, "0")}`, currency: "USD", amount: text, via: { accountId: A.cash }, applications: [{ itemId: item.item.id, amount: text }] });
      } else {
        const b = bills[rnd(bills.length)]!;
        const change = rnd(4);
        const header = change === 0 ? { ...b.header, partyId: b.header.partyId === PAPERCO ? BOTH : PAPERCO } : change === 1 ? { ...b.header, documentDate: `2026-12-0${4 + rnd(5)}` } : b.header;
        const price = change >= 2 ? amount() : b.price;
        const r = await w.service.correct({ documentId: b.id, expectedVersion: b.version, kind: "invoice", direction: "purchase", principalId: MICHAEL, header,
          lines: [{ accountId: change === 3 ? A.software : A.supplies, description: "x", quantity: "1", unitPrice: price }] });
        if (r.status === "saved") { b.version = r.record.currentVersion; b.header = header; b.price = price; }
      }
    }
    expect(w.store.allJournals().filter((j) => j.type === "reversal").length).toBeGreaterThan(COUNT / 20);
    tiesOut(w);
  });
});

describe("amounts in plain words use the currency's own decimals (L1)", () => {
  it("shows yen with no decimals", async () => {
    const w = await world();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03", currency: "JPY" };
    const d = saved(await w.draft("invoice", "sales", { header, lines: [{ accountId: A.software, description: "Fee", quantity: "1", unitPrice: "100000" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const preview = await w.service.previewCorrection({
      documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header,
      lines: [{ accountId: A.software, description: "Fee", quantity: "1", unitPrice: "90000" }],
    });
    if (preview.status !== "preview") throw new Error(show(preview));
    expect(preview.sentences.at(-1)).toBe("90,000 JPY will be left open on INV-000001.");
  });
});
