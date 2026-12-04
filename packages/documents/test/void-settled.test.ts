// Voiding a paid or part-paid document (#36 M7; DOC-3, CLS-11). Void is
// final: it reverses the journal, releases any settlements and keeps the
// number. The money goes back to its own item as a credit with the party,
// and what each settlement posted (a currency difference, tax made due) is
// reversed in the same commit.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, AP, FX, PAPERCO, TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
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
/** Settlements still applied: not a release, and not released. */
function active(w: World) {
  const all = w.store.allSettlements();
  const released = new Set(all.flatMap((x) => (x.releasesSettlementId ? [x.releasesSettlementId] : [])));
  return all.filter((x) => !x.releasesSettlementId && !released.has(x.id));
}

async function invoice(w: World, amount: string) {
  const d = saved(await w.draft("invoice", "sales", {
    header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" },
    lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: amount }],
  }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  return { id: d.documentId, item: (await w.docs.openItemsFor(d.documentId))[0]!.item.id };
}
const receive = (w: World, key: string, item: string, amount: string) => w.payments.record({
  key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount,
  via: { accountId: A.cash }, applications: [{ itemId: item, amount }],
});

describe("voiding a document with payments applied releases them (#36 M7)", () => {
  it("part paid: 60.00 of 100.00 goes back to the receipt as a credit with the customer", async () => {
    const w = await world();
    const inv = await invoice(w, "100.00");
    const money = posted(await receive(w, "r1", inv.item, "60.00")).itemIds[0]!;
    expect([w.store.itemBalance(inv.item).tx, w.store.itemBalance(money).tx]).toEqual([4000n, 0n]);

    const v = saved(await w.service.void(inv.id, 1, MICHAEL));
    expect(v.record).toMatchObject({ status: "voided", number: "INV-000001" });
    // Nothing is left on the voided invoice; the customer's 60.00 sits on the receipt.
    expect([w.store.itemBalance(inv.item).tx, w.store.itemBalance(money).tx]).toEqual([0n, -6000n]);
    expect(active(w)).toEqual([]);
    const [original, release] = w.store.allSettlements();
    expect(release).toMatchObject({ releasesSettlementId: original!.id, amount: -6000n, debitItemId: original!.debitItemId, creditItemId: original!.creditItemId });
    expect([net(w, A.receivables), net(w, A.cash), net(w, A.software)]).toEqual([-6000n, 6000n, 0n]);
    tiesOut(w);

    // The credit is the customer's to use: it pays the next invoice.
    const next = await invoice(w, "60.00");
    posted(await w.payments.apply({ key: "use", principalId: MICHAEL, targetItemId: next.item, sourceItemId: money, amount: "60.00", date: "2026-12-06" }));
    expect((await w.service.settlementState(next.id))!.state).toBe("paid");
    tiesOut(w);
  });

  it("paid in full by two receipts: both are released, and a retry replays without releasing again", async () => {
    const w = await world();
    const inv = await invoice(w, "100.00");
    const a = posted(await receive(w, "r1", inv.item, "30.00")).itemIds[0]!;
    const b = posted(await receive(w, "r2", inv.item, "70.00")).itemIds[0]!;
    const first = saved(await w.service.void(inv.id, 1, MICHAEL));
    const [journals, settlements] = [w.store.allJournals().length, w.store.allSettlements().length];
    expect(settlements).toBe(4);
    expect(saved(await w.service.void(inv.id, 1, MICHAEL)).record).toEqual(first.record);
    expect([w.store.allJournals().length, w.store.allSettlements().length]).toEqual([journals, settlements]);
    expect([w.store.itemBalance(inv.item).tx, w.store.itemBalance(a).tx, w.store.itemBalance(b).tx]).toEqual([0n, -3000n, -7000n]);
    tiesOut(w);
  });

  it("a euro bill paid at another rate: the realized loss is reversed with the release", async () => {
    const w = await world();
    const bill = saved(await w.draft("invoice", "purchase", {
      header: { entityId: UK, partyId: PAPERCO, documentDate: "2026-12-03", currency: "EUR" },
      lines: [{ accountId: A.supplies, description: "Paper", quantity: "1", unitPrice: "1200.00" }],
    }));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(bill.documentId))[0]!.item.id;
    const pay = posted(await w.payments.record({
      key: "eur-pay", principalId: MICHAEL, entityId: UK, partyId: PAPERCO, role: "supplier", direction: "out",
      date: "2026-12-10", currency: "EUR", amount: "1200.00", via: { accountId: TRANSIT, amount: "1020.00" },
      applications: [{ itemId: item, amount: "1200.00" }],
    }));
    expect(net(w, FX, UK)).toBe(1800n);
    const money = pay.itemIds.find((id) => w.store.openItemById(id)!.kind !== "in_transit")!;

    saved(await w.service.void(bill.documentId, 1, MICHAEL));
    // The loss is gone, the bill's item is nil in euros and in pounds, and the payment is a 1,200.00 EUR credit at its own rate.
    expect([net(w, FX, UK), net(w, A.supplies, UK)]).toEqual([0n, 0n]);
    expect(w.store.itemBalance(item)).toMatchObject({ tx: 0n, functional: 0n });
    expect(w.store.itemBalance(money)).toMatchObject({ tx: 120000n, functional: 102000n });
    expect(net(w, AP, UK)).toBe(102000n);
    expect(active(w)).toEqual([]);
    tiesOut(w);
  });

  it("tax due on payment: the share a payment made due goes back, and no tax is left on the voided invoice", async () => {
    const w = await world();
    const VAT = "acct-2200", PENDING = "acct-2201";
    const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(show(r)); };
    for (const [id, code, name] of [[VAT, "2200", "VAT payable"], [PENDING, "2201", "VAT not yet due"]] as const) {
      await run({ type: "account.create", account: { id, code, name, type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
    }
    await run({ type: "taxCode.create", code: "VAT_CASH", name: "VAT 20%, cash accounting", kind: "taxable", components: [
      { id: "vat", name: "VAT", authority: "HMRC", accountId: VAT, dueOn: "payment", notYetDueAccountId: PENDING, rates: [{ from: "2026-01-01", rate: "0.2" }] }] });
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-02" }, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "1000.00", taxCode: "VAT_CASH" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    const money = posted(await receive(w, "r1", item, "400.00")).itemIds[0]!;
    expect([net(w, PENDING), net(w, VAT)]).toEqual([-13333n, -6667n]);

    saved(await w.service.void(d.documentId, 1, MICHAEL));
    expect([net(w, PENDING), net(w, VAT), net(w, A.receivables)]).toEqual([0n, 0n, -40000n]);
    const entries = w.store.allTaxEntries().filter((e) => e.documentId === d.documentId);
    expect([entries.reduce((t, e) => t + e.tax, 0n), entries.reduce((t, e) => t + e.base, 0n)]).toEqual([0n, 0n]);
    expect([w.store.itemBalance(item).tx, w.store.itemBalance(money).tx]).toEqual([0n, -40000n]);
    tiesOut(w);
  });

  it("unapprove is still refused while anything is settled", async () => {
    const w = await world();
    const inv = await invoice(w, "100.00");
    posted(await receive(w, "r1", inv.item, "60.00"));
    const r = await w.service.unapprove(inv.id, 1, MICHAEL);
    expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["SETTLED"]);
    expect(active(w)).toHaveLength(1);
  });
});
