// CTL-7 through the services: while a change to a party's bank details waits
// for a decision, nothing pays the party or settles its documents, and the
// refusal names the request to decide. Its bills still post; money it sends
// is still recorded; a release still goes ahead. Screens read masked details;
// a payment file reads them in full, never while the party is held.

import { describe, expect, it } from "vitest";
import { CommandEngine, type BankAccount } from "@flexy/ledger";
import { BankDetailsService, type DocumentResult, type MoneyResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { BOTH, DISCOUNTS, PAPERCO, world } from "./world";

const ANNA = "p-anna", BEN = "p-ben";
const JO = "4b1f3a7e-0000-4000-8000-0000000000aa";
const account: BankAccount = { accountName: "PaperCo", country: "US", routingNumber: "021000021", accountNumber: "123456789", accountType: "checking" };

function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(`expected saved, got ${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  return r;
}
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> {
  if (r.status !== "posted") throw new Error(`expected posted, got ${JSON.stringify(r)}`);
  return r;
}
function codes(r: MoneyResult | DocumentResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

async function held() {
  const w = await world();
  w.store
    .addPrincipal({ id: ANNA, kind: "person", name: "Anna", roles: ["manage_parties"] })
    .addPrincipal({ id: BEN, kind: "person", name: "Ben", roles: ["manage_parties"] });
  for (const partyId of [PAPERCO, BOTH]) {
    const r = await w.cmd({ type: "party.update", partyId, expectedVersion: 1, changes: { contacts: [{ id: JO, name: "Jo Park", phone: "+1 918 555 0100", roles: ["accounting"] }] } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
  }
  const bank = new BankDetailsService(w.docs, new CommandEngine(w.store, { now: () => "2026-12-03T20:00:00.000Z" }));
  const decider = new BankDetailsService(w.docs, new CommandEngine(w.store, { now: () => "2026-12-03T20:30:00.000Z" }));
  /** A bill from PaperCo for 375.00, approved, and its open item. */
  const bill = async (partyId = PAPERCO) => {
    const b = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId, documentDate: "2026-12-03" } }));
    saved(await w.service.approve(b.documentId, 1, MICHAEL));
    return { documentId: b.documentId, itemId: (await w.docs.openItemsFor(b.documentId))[0]!.item.id };
  };
  const pay = (key: string, extra: object = {}) => w.payments.record({
    key, principalId: MICHAEL, entityId: US, partyId: PAPERCO, role: "supplier", direction: "out",
    date: "2026-12-03", currency: "USD", amount: "100.00", via: { accountId: A.cash }, ...extra,
  });
  const approve = (requestId: string) => decider.approve({
    key: `ok-${requestId}`, principalId: BEN, requestId, callBack: { calledBy: BEN, calledAt: "2026-12-03T20:15:00Z", phone: "+1 918 555 0100" },
  });
  return { ...w, bank, decider, bill, pay, approve };
}

describe("paying a party on payment hold (CTL-7)", () => {
  it("refuses money out and every settlement of its documents, naming the request to decide", async () => {
    const w = await held();
    const { itemId } = await w.bill();
    // Paid on account before the change was asked.
    const early = posted(await w.pay("early"));
    const asked = await w.bank.propose({ key: "ask", principalId: ANNA, partyId: PAPERCO, details: { bankAccount: account } });
    if (asked.status !== "done") throw new Error(JSON.stringify(asked));
    expect(await w.bank.paymentHold(PAPERCO)).toMatchObject({ partyId: PAPERCO, requestId: asked.requestId, proposedBy: ANNA });

    const paid = await w.pay("pay", { applications: [{ itemId, amount: "100.00" }] });
    expect(codes(paid)).toEqual(["PAYMENT_HOLD"]);
    expect(paid.status === "refused" && paid.errors[0]!.message).toContain(`Approve or reject that change (request ${asked.requestId})`);
    expect(codes(await w.pay("on-account"))).toEqual(["PAYMENT_HOLD"]);
    expect(codes(await w.payments.apply({ key: "apply", principalId: MICHAEL, targetItemId: itemId, sourceItemId: early.itemIds[0]!, amount: "100.00", date: "2026-12-03" })))
      .toEqual(["PAYMENT_HOLD"]);
    expect(codes(await w.payments.adjust({ key: "disc", principalId: MICHAEL, itemId, amount: "5.00", accountId: DISCOUNTS, type: "discount", date: "2026-12-03" })))
      .toEqual(["PAYMENT_HOLD"]);
    // Money the supplier sends back is still recorded: it pays nobody.
    posted(await w.payments.record({
      key: "refund", principalId: MICHAEL, entityId: US, partyId: PAPERCO, role: "supplier", direction: "in",
      date: "2026-12-03", currency: "USD", amount: "10.00", via: { accountId: A.cash },
    }));
    // A bill from them still posts: the hold is on payment, not on what they bill.
    await w.bill();

    expect((await w.approve(asked.requestId)).status).toBe("done");
    expect(await w.bank.paymentHold(PAPERCO)).toBeUndefined();
    posted(await w.pay("pay", { applications: [{ itemId, amount: "100.00" }] }));
  });

  it("a release of a settlement made before the hold goes ahead", async () => {
    const w = await held();
    const { itemId } = await w.bill();
    const p = posted(await w.pay("pay", { applications: [{ itemId, amount: "100.00" }] }));
    await w.bank.propose({ key: "ask", principalId: ANNA, partyId: PAPERCO, details: { bankAccount: account } });
    posted(await w.payments.release({ key: "undo", principalId: MICHAEL, settlementId: p.settlementIds[0]!, date: "2026-12-03" }));
  });

  it("refuses netting the receivables and payables of a held party", async () => {
    const w = await held();
    const { itemId: billItem } = await w.bill(BOTH);
    const inv = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: BOTH, documentDate: "2026-12-03" } }));
    saved(await w.service.approve(inv.documentId, 1, MICHAEL));
    const invItem = (await w.docs.openItemsFor(inv.documentId))[0]!.item.id;
    await w.bank.propose({ key: "ask", principalId: ANNA, partyId: BOTH, details: { bankAccount: { ...account, accountName: "Northwind" } } });
    expect(codes(await w.payments.netting({
      key: "net", principalId: MICHAEL, entityId: US, partyId: BOTH, date: "2026-12-03",
      receivables: [{ itemId: invItem, amount: "100.00" }], payables: [{ itemId: billItem, amount: "100.00" }],
    }))).toEqual(["PAYMENT_HOLD"]);
  });

  it("refuses spend money to a held party at approval; its draft saves", async () => {
    const w = await held();
    await w.bank.propose({ key: "ask", principalId: ANNA, partyId: PAPERCO, details: { bankAccount: account } });
    const spend = saved(await w.draft("cash", "purchase", {
      header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03", bankAccountId: A.cash },
      lines: [{ accountId: A.supplies, description: "Paper", quantity: "1", unitPrice: "40.00" }],
    }));
    expect(codes(await w.service.approve(spend.documentId, 1, MICHAEL))).toEqual(["PAYMENT_HOLD"]);
    // Receive money from a held party still posts.
    const got = saved(await w.draft("cash", "sales", {
      header: { entityId: US, partyId: BOTH, documentDate: "2026-12-03", bankAccountId: A.cash },
      lines: [{ accountId: A.sales, description: "Scrap", quantity: "1", unitPrice: "40.00" }],
    }));
    await w.bank.propose({ key: "ask-both", principalId: ANNA, partyId: BOTH, details: { bankAccount: { ...account, accountName: "Northwind" } } });
    saved(await w.service.approve(got.documentId, 1, MICHAEL));
  });
});

describe("reading bank details", () => {
  it("screens see masked numbers and the numbers on file to call; a payment file sees them in full once decided", async () => {
    const w = await held();
    expect(await w.bank.forPaymentFile(PAPERCO)).toEqual({ status: "none" });
    const asked = await w.bank.propose({ key: "ask", principalId: ANNA, partyId: PAPERCO, details: { bankAccount: account }, reason: "Letter of Dec 1" });
    if (asked.status !== "done") throw new Error(JSON.stringify(asked));
    // A retry names the same request.
    expect(await w.bank.propose({ key: "ask", principalId: ANNA, partyId: PAPERCO, details: { bankAccount: account }, reason: "Letter of Dec 1" }))
      .toEqual({ status: "done", requestId: asked.requestId, replay: true });
    const waiting = await w.bank.view(PAPERCO);
    expect(waiting).toMatchObject({
      partyId: PAPERCO, current: undefined, history: [],
      waiting: { requestId: asked.requestId, proposedBy: ANNA, reason: "Letter of Dec 1", details: { bankAccount: { accountNumber: "••••6789", routingNumber: "021000021" } },
        phonesOnFile: [{ contactId: JO, phone: "+1 918 555 0100" }] },
      hold: { requestId: asked.requestId },
    });
    expect(JSON.stringify(waiting)).not.toContain("123456789");
    expect(await w.bank.forPaymentFile(PAPERCO)).toMatchObject({ status: "held", hold: { requestId: asked.requestId } });

    expect(await w.approve(asked.requestId)).toEqual({ status: "done", requestId: asked.requestId, replay: false });
    const view = await w.bank.view(PAPERCO);
    expect(view).toMatchObject({ current: { version: 1, approvedBy: BEN, details: { bankAccount: { accountNumber: "••••6789" } } }, waiting: undefined, hold: undefined });
    expect(view.history).toHaveLength(1);
    expect(await w.bank.forPaymentFile(PAPERCO)).toMatchObject({ status: "ready", version: { version: 1, details: { bankAccount: account } } });
  });

  it("a rejection keeps what was on record", async () => {
    const w = await held();
    const asked = await w.bank.propose({ key: "ask", principalId: ANNA, partyId: PAPERCO, details: { bankAccount: account } });
    if (asked.status !== "done") throw new Error(JSON.stringify(asked));
    expect(await w.decider.reject({ key: "no", principalId: BEN, requestId: asked.requestId, reason: "Jo never asked" }))
      .toEqual({ status: "done", requestId: asked.requestId, replay: false });
    expect(await w.bank.view(PAPERCO)).toMatchObject({ current: undefined, waiting: undefined, hold: undefined, history: [] });
  });
});
