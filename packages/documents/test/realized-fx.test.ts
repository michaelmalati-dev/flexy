// Where a settlement's currency difference posts comes from the entity's
// setup, not from the caller (#62; LED-9). A deposit paid before its document
// may adjust one of the document's own income or expense accounts instead
// (decision 5).

import { describe, expect, it } from "vitest";
import { trialBalance, type OpenItem, type SettlementType } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, MICHAEL, UK } from "../../ledger/test/fixtures";
import { ACME, BADDEBT, DEPOSITS, FX, world } from "./world";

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

  it("a deposit application may adjust the document's own income account, and no other", async () => {
    const w = await world();
    const item = await invoice(w);
    expect(codes(await handBuilt(w, "baddebt", item, BADDEBT, "deposit"))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    // Receivables is on the document too, but it isn't an income or expense account; the engine's shape check says so first.
    expect((await handBuilt(w, "control", item, A.receivables, "deposit")).status).toBe("refused");
    expect((await handBuilt(w, "income", item, A.software, "deposit")).status).toBe("posted");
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
