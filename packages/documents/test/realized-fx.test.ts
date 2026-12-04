// Where a settlement's currency difference posts comes from the entity's
// setup, not from the caller (#62; LED-9). A deposit paid before its document
// may adjust one of the document's own income or expense accounts instead
// (decision 5).

import { describe, expect, it } from "vitest";
import { trialBalance, type DraftLine, type OpenItem, type PostingRequest, type SettlementType } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, MICHAEL, UK } from "../../ledger/test/fixtures";
import { prepareCorrection } from "../src/corrections";
import { ACME, AP, BADDEBT, BOTH, DEPOSITS, FX, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
const codes = (r: { status: string; errors?: { code: string }[] }) => (r.status === "refused" ? r.errors!.map((e) => e.code) : []);
function net(w: World, accountId: string): bigint {
  const r = trialBalance(w.store, { entityIds: [UK] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
/** A EUR 1,000.00 invoice in the UK entity, dated Dec 3 (0.8350): GBP 835.00 of software income. */
async function invoice(w: World) {
  const d = saved(await w.draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: "2026-12-03", currency: "EUR" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "1000.00" }] }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  return (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
}
const receipt = (w: World, key: string, item: string) => w.payments.record({
  key, principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-16", currency: "EUR", amount: "1000.00",
  via: { accountId: A.eurBank }, applications: [{ itemId: item, amount: "1000.00" }],
});
/** A hand-built settlement of the invoice by EUR 1,000.00 at 0.8333, with the 1.70 loss posted to `account`. */
function handBuilt(w: World, key: string, item: string, account: string, type: SettlementType) {
  const src: OpenItem = { id: `src-${key}`, entityId: UK, partyId: ACME, controlAccountId: A.receivables, subledger: "receivables", currency: "EUR", openedOn: "2026-12-03" };
  const ar = { accountId: A.receivables, currency: "EUR", partyId: ACME };
  return w.engine.submit({
    mode: "post", key, principalId: MICHAEL, source: { type: "money.in" }, openItems: [src],
    journals: [
      { entityId: UK, effectiveDate: "2026-12-03", lines: [{ accountId: A.eurBank, amount: 100000n, currency: "EUR", rate: "0.8333" }, { ...ar, amount: -100000n, rate: "0.8333", subledgerRecordId: src.id }] },
      { entityId: UK, effectiveDate: "2026-12-03", type: "settlement", lines: [{ accountId: account, amount: 0n, functionalAmount: 170n, partyId: ACME }, { ...ar, amount: 0n, functionalAmount: -170n, subledgerRecordId: item }] },
    ],
    settlements: [{ id: `st-${key}`, entityId: UK, type, debitItemId: item, creditItemId: src.id, amount: 100000n, functionalAmount: 83330n, date: "2026-12-03", differenceJournal: 1 }],
  });
}

describe("realized currency differences post to the entity's account (#62)", () => {
  it("a payment's difference lands on the entity's account with no option on the service", async () => {
    const w = await world();
    const item = await invoice(w);
    posted(await receipt(w, "r", item));
    expect([net(w, FX), w.store.itemBalance(item)]).toEqual([170n, { tx: 0n, functional: 0n }]);
  });

  it("an entity with no such account refuses a payment at a difference, with a code, and takes one at no difference", async () => {
    const w = await world();
    const item = await invoice(w);
    expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { realizedFxAccountId: undefined } })).status).toBe("done");
    const count = w.store.allJournals().length;
    expect(codes(await receipt(w, "r", item))).toEqual(["REALIZED_FX_ACCOUNT_MISSING"]);
    // The engine says the same to a hand-built request.
    expect(codes(await handBuilt(w, "raw", item, FX, "cash"))).toEqual(["REALIZED_FX_ACCOUNT_MISSING"]);
    expect(w.store.allJournals()).toHaveLength(count);
    // Paid on a day with the invoice's own rate, nothing needs the account.
    posted(await w.payments.record({
      key: "same-rate", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-04", currency: "EUR", amount: "1000.00",
      via: { accountId: A.eurBank }, applications: [{ itemId: item, amount: "1000.00" }],
    }));
  });

  it("the engine refuses a hand-built difference on any other account, the invoice's own income account included", async () => {
    const w = await world();
    const item = await invoice(w);
    expect(codes(await handBuilt(w, "income", item, A.software, "cash"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect(codes(await handBuilt(w, "baddebt", item, BADDEBT, "credit_note"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect((await handBuilt(w, "fx", item, FX, "cash")).status).toBe("posted");
  });

  it("saying \"deposit\" earns nothing: a plain receipt's difference can't go to the invoice's income (review of #83)", async () => {
    const w = await world();
    const item = await invoice(w);
    expect(codes(await handBuilt(w, "income", item, A.software, "deposit"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect(codes(await handBuilt(w, "baddebt", item, BADDEBT, "deposit"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect((await handBuilt(w, "fx", item, FX, "deposit")).status).toBe("posted");
  });

  it("a real deposit application, hand-built: paid first, the gap goes to the document's income only; paid after, to the entity's account only", async () => {
    const w = await world();
    const deposit = async (key: string, date: string) => posted(await w.payments.record({
      key, principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date, currency: "EUR", amount: "1000.00",
      via: { accountId: A.eurBank }, depositAccountId: DEPOSITS,
    })).itemIds[0]!;
    const invoiceOn = async (date: string) => {
      const d = saved(await w.draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: date, currency: "EUR" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "1000.00" }] }));
      saved(await w.service.approve(d.documentId, 1, MICHAEL));
      return (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    };
    /** The deposit moved onto receivables at its own rate, and settled against the invoice with `gap` posted to `account`. */
    const apply = (key: string, dep: string, item: string, rate: string, value: bigint, gap: bigint, account: string, date: string) => {
      const moved: OpenItem = { id: `moved-${key}`, entityId: UK, partyId: ACME, controlAccountId: A.receivables, subledger: "receivables", currency: "EUR", openedOn: date, kind: "deposit_applied" };
      return w.engine.submit({
        mode: "post", key, principalId: MICHAEL, source: { type: "settlement.deposit" }, openItems: [moved],
        journals: [
          { entityId: UK, effectiveDate: date, lines: [
            { accountId: DEPOSITS, amount: 100000n, currency: "EUR", rate, partyId: ACME, subledgerRecordId: dep },
            { accountId: A.receivables, amount: -100000n, currency: "EUR", rate, partyId: ACME, subledgerRecordId: moved.id }] },
          { entityId: UK, effectiveDate: date, type: "settlement", lines: [
            { accountId: account, amount: 0n, functionalAmount: -gap, partyId: ACME },
            { accountId: A.receivables, amount: 0n, currency: "EUR", functionalAmount: gap, partyId: ACME, subledgerRecordId: item }] },
        ],
        settlements: [{ id: `st-${key}`, entityId: UK, type: "deposit", debitItemId: item, creditItemId: moved.id, amount: 100000n, functionalAmount: value, date, differenceJournal: 1 }],
      });
    };
    // Paid Dec 1 at 0.8350 for an invoice of Dec 15 at 0.8333: 1.70 more income.
    const first = await deposit("first", "2026-12-01");
    const later = await invoiceOn("2026-12-15");
    expect(codes(await apply("f-fx", first, later, "0.835", 83500n, 170n, FX, "2026-12-15"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect(codes(await apply("f-bad", first, later, "0.835", 83500n, 170n, BADDEBT, "2026-12-15"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect((await apply("f-income", first, later, "0.835", 83500n, 170n, A.software, "2026-12-15")).status).toBe("posted");
    // Paid Dec 16 at 0.8333 for an invoice of Dec 3 at 0.8350: a 1.70 currency loss.
    const after = await deposit("after", "2026-12-16");
    const earlier = await invoice(w);
    expect(codes(await apply("a-income", after, earlier, "0.8333", 83330n, -170n, A.software, "2026-12-16"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect((await apply("a-fx", after, earlier, "0.8333", 83330n, -170n, FX, "2026-12-16")).status).toBe("posted");
    expect([w.store.itemBalance(later), w.store.itemBalance(earlier)]).toEqual([{ tx: 0n, functional: 0n }, { tx: 0n, functional: 0n }]);
  });

  it("applyDeposit still posts a deposit paid first to the document's income, and one paid after to the entity's account", async () => {
    const w = await world();
    const deposit = (key: string, date: string) => w.payments.record({
      key, principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date, currency: "EUR", amount: "100.00",
      via: { accountId: A.eurBank }, depositAccountId: DEPOSITS,
    });
    const before = posted(await deposit("before", "2026-12-01"));
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: "2026-12-15", currency: "EUR" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "1000.00" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    const income = net(w, A.software);
    // EUR 100.00 paid at 0.8350 against an invoice at 0.8333: 0.17 more income, no currency difference.
    posted(await w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: before.itemIds[0]!, targetItemId: item, amount: "100.00", date: "2026-12-15" }));
    expect([net(w, A.software) - income, net(w, FX)]).toEqual([-17n, 0n]);
    // A deposit paid after the invoice is a payment like any other. Same rate here, so set a later one.
    expect((await w.cmd({ type: "rate.add", rate: { from: "EUR", to: "GBP", date: "2026-12-18", type: "daily", rate: "0.8400", source: "test" } })).status).toBe("done");
    const after = posted(await deposit("after", "2026-12-18"));
    posted(await w.payments.applyDeposit({ key: "a2", principalId: MICHAEL, depositItemId: after.itemIds[0]!, targetItemId: item, amount: "100.00", date: "2026-12-18" }));
    expect([net(w, A.software) - income, net(w, FX)]).toEqual([-17n, -67n]);
  });
});

describe("round 2 of #83: a deposit is a deposit or advance account's item, moved toward nil", () => {
  /** A EUR document in the UK entity, approved: its open item. */
  async function eurDoc(w: World, direction: "sales" | "purchase", party: string, date: string, account: string): Promise<string> {
    const d = saved(await w.draft("invoice", direction, { header: { entityId: UK, partyId: party, documentDate: date, currency: "EUR" }, lines: [{ accountId: account, description: "Work", quantity: "1", unitPrice: "1000.00" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    return (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
  }
  /**
   * A new receivables item opened at 0.835 by a journal with `with` beside it, then settled as a "deposit"
   * against `item` (EUR 1,000.00 at 0.8333), with the 1.70 gap on `account`.
   */
  function moveAndSettle(w: World, key: string, party: string, item: string, account: string, with_: DraftLine[], extra: Partial<PostingRequest> = {}) {
    const moved: OpenItem = { id: `moved-${key}`, entityId: UK, partyId: party, controlAccountId: A.receivables, subledger: "receivables", currency: "EUR", openedOn: "2026-12-15", kind: "deposit_applied" };
    return w.engine.submit({
      mode: "post", key, principalId: MICHAEL, source: { type: "settlement.deposit" }, openItems: [moved],
      journals: [
        { entityId: UK, effectiveDate: "2026-12-15", lines: [...with_, { accountId: A.receivables, amount: -100000n, currency: "EUR", rate: "0.835", partyId: party, subledgerRecordId: moved.id }] },
        { entityId: UK, effectiveDate: "2026-12-15", type: "settlement", lines: [
          { accountId: account, amount: 0n, functionalAmount: -170n, partyId: party },
          { accountId: A.receivables, amount: 0n, currency: "EUR", functionalAmount: 170n, partyId: party, subledgerRecordId: item }] },
      ],
      settlements: [{ id: `st-${key}`, entityId: UK, type: "deposit", debitItemId: item, creditItemId: moved.id, amount: 100000n, functionalAmount: 83500n, date: "2026-12-15", differenceJournal: 1 }],
      ...extra,
    });
  }
  const deposit = async (w: World, key: string, party: string) => posted(await w.payments.record({
    key, principalId: MICHAEL, entityId: UK, partyId: party, role: "customer", direction: "in", date: "2026-12-01", currency: "EUR", amount: "1000.00",
    via: { accountId: A.eurBank }, depositAccountId: DEPOSITS,
  })).itemIds[0]!;
  const line = (accountId: string, amount: bigint, party: string, item?: string): DraftLine => ({ accountId, amount, currency: "EUR", rate: "0.835", partyId: party, subledgerRecordId: item });

  it("a bill moved onto receivables is no deposit: its gap can't go to the invoice's income (the review's case)", async () => {
    const w = await world();
    const bill = await eurDoc(w, "purchase", BOTH, "2026-12-01", A.supplies);
    const inv = await eurDoc(w, "sales", BOTH, "2026-12-15", A.software);
    expect(codes(await moveAndSettle(w, "ap", BOTH, inv, A.software, [line(AP, 100000n, BOTH, bill)]))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect(codes(await moveAndSettle(w, "ap-fx", BOTH, inv, FX, [line(AP, 100000n, BOTH, bill)]))).toEqual([]);
  });

  it("a journal that adds to a deposit, instead of drawing on it, is no deposit application", async () => {
    const w = await world();
    const dep = await deposit(w, "dep", ACME);
    const inv = await eurDoc(w, "sales", ACME, "2026-12-15", A.software);
    // Money from the bank, split between more deposit and the new item: the deposit grows.
    const split = [{ accountId: A.eurBank, amount: 200000n, currency: "EUR", rate: "0.835" }, line(DEPOSITS, -100000n, ACME, dep)];
    expect(codes(await moveAndSettle(w, "split", ACME, inv, A.software, split))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    // Drawn on, the same deposit earns it.
    expect(codes(await moveAndSettle(w, "drawn", ACME, inv, A.software, [line(DEPOSITS, 100000n, ACME, dep)]))).toEqual([]);
  });

  it("another party's deposit is no deposit for this party's invoice", async () => {
    const w = await world();
    const theirs = await deposit(w, "dep", BOTH);
    const inv = await eurDoc(w, "sales", ACME, "2026-12-15", A.software);
    expect(codes(await moveAndSettle(w, "other", ACME, inv, A.software, [line(DEPOSITS, 100000n, BOTH, theirs)]))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
  });

  it("a hand-built document event can't make the gap's own journal the document's", async () => {
    const w = await world();
    const dep = await deposit(w, "dep", ACME);
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: "2026-12-15", currency: "EUR" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "1000.00" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const inv = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    const doc = (await w.docs.loadDocument(d.documentId))!;
    // With no documentJournals, every journal of the request becomes the document's, the gap's included.
    const event = { documentEvent: { documentId: d.documentId, expect: { status: "approved", version: doc.currentVersion, eventCount: doc.eventCount }, status: "approved" } };
    expect(codes(await moveAndSettle(w, "evented", ACME, inv, BADDEBT, [line(DEPOSITS, 100000n, ACME, dep)], event))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
  });

  it("in a correction, only the replacement is the document's: the old income account on the reversal doesn't count", async () => {
    const w = await world();
    const dep = posted(await w.payments.record({ key: "d1", principalId: MICHAEL, entityId: UK, partyId: ACME, role: "customer", direction: "in", date: "2026-12-02", currency: "EUR", amount: "1000.00", via: { accountId: A.eurBank }, depositAccountId: DEPOSITS }));
    const lines = (unitPrice: string, accountId: string) => [{ accountId, description: "Work", quantity: "1", unitPrice }];
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: "2026-12-15", currency: "EUR" }, lines: lines("2000.00", A.software) }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    posted(await w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: item, amount: "1000.00", date: "2026-12-15" }));
    // The correction to EUR 1,900.00 on Sales, as the service builds it, then with the gap moved back to Software.
    const prepared = await prepareCorrection(w.docs, { documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: UK, partyId: ACME, documentDate: "2026-12-15", currency: "EUR" }, lines: lines("1900.00", A.sales) }, "2026-12-20T00:00:00.000Z");
    if (!("request" in prepared) || !prepared.request) throw new Error(show(prepared));
    const request = prepared.request;
    const at = request.settlements!.find((x) => x.type === "deposit" && !x.releasesSettlementId)!.differenceJournal!;
    expect(at).toBeDefined();
    const moved = { ...request, journals: request.journals.map((j, k) => (k !== at ? j : { ...j, lines: j.lines.map((l) => (l.subledgerRecordId ? l : { ...l, accountId: A.software })) })) };
    expect(codes(await w.engine.submit(moved))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect(codes(await w.engine.submit(request))).toEqual([]);
  });
});

describe("round 2 of #83: the entity's realized currency account is checked when a difference needs it", () => {
  it("made a parent, or locked, after setup: the payment says what is wrong with the entity's account", async () => {
    const w = await world();
    const item = await invoice(w);
    expect((await w.cmd({ type: "account.create", account: { id: "acct-7901", code: "7901", name: "Gains", type: "expense", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, parentId: FX } })).status).toBe("done");
    const r = await receipt(w, "r", item);
    expect([codes(r), r.status === "refused" && r.errors[0]!.message]).toEqual([["REALIZED_FX_ACCOUNT_INVALID"], expect.stringContaining("can't be a parent account")]);
    // Pointed at the child, it posts, also while a lock date lies ahead of the payment.
    expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { realizedFxAccountId: "acct-7901" } })).status).toBe("done");
    expect((await w.cmd({ type: "account.update", accountId: "acct-7901", changes: { lockedFrom: "2027-01-01" } })).status).toBe("done");
    posted(await receipt(w, "r2", item));
    expect((await w.cmd({ type: "account.update", accountId: "acct-7901", changes: { lockedFrom: "2026-12-01" } })).status).toBe("done");
    const other = await invoice(w);
    expect(codes(await receipt(w, "r3", other))).toEqual(["REALIZED_FX_ACCOUNT_INVALID"]);
  });
});
