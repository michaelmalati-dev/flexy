// Voiding a paid or part-paid document (#36 M7; DOC-3, CLS-11). Void is
// final: it reverses the journal, releases any settlements and keeps the
// number. The money goes back to its own item as a credit with the party,
// and what each settlement posted (a currency difference, tax made due) is
// reversed in the same commit.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand } from "@flexy/ledger";
import type { DocumentResult, MoneyResult } from "../src";
import { A, CLERK, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, AP, BADDEBT, DEPOSITS, DISCOUNTS, FX, PAPERCO, TRANSIT, dueOnPayment, world } from "./world";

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
      { id: "vat", name: "VAT", authority: "HMRC", accountId: VAT, rates: [{ from: "2026-01-01", rate: "0.2" }] }] });
    await dueOnPayment(w, "HMRC", PENDING);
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

describe("void releases by the same path as a release, on dates that are open (review of #77)", () => {
  it("a void after a payment was released (it bounced): nothing is released twice", async () => {
    const w = await world();
    const inv = await invoice(w, "100.00");
    const money = posted(await receive(w, "r1", inv.item, "60.00")).itemIds[0]!;
    posted(await w.payments.release({ key: "bounce", principalId: MICHAEL, settlementId: active(w)[0]!.id, date: "2026-12-08" }));
    saved(await w.service.void(inv.id, 1, MICHAEL));
    expect(w.store.allSettlements()).toHaveLength(2);
    expect([w.store.itemBalance(inv.item).tx, w.store.itemBalance(money).tx]).toEqual([0n, -6000n]);
    tiesOut(w);
  });

  // Whatever a release undoes, a void undoes too: voiding leaves the ledger as releasing each
  // settlement and then voiding does. Both reverse the journal that opened a discount, write-off
  // or deposit item (#72).
  const cases: [string, (w: World, item: string) => Promise<unknown>][] = [
    ["a payment with an early-payment discount", (w, item) => w.payments.record({
      key: "r1", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05", currency: "USD", amount: "367.50",
      via: { accountId: A.cash }, applications: [{ itemId: item, amount: "367.50", discount: "7.50" }], discountAccountId: DISCOUNTS,
    })],
    ["a write-off", (w, item) => w.payments.adjust({ key: "wo", principalId: MICHAEL, itemId: item, amount: "375.00", accountId: BADDEBT, type: "write_off", date: "2026-12-10", reason: "Gone" })],
    ["a deposit applied", async (w, item) => {
      const dep = posted(await w.payments.record({ key: "d1", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-02", currency: "USD", amount: "200.00", via: { accountId: A.cash }, depositAccountId: DEPOSITS }));
      return w.payments.applyDeposit({ key: "a1", principalId: MICHAEL, depositItemId: dep.itemIds[0]!, targetItemId: item, amount: "200.00", date: "2026-12-05" });
    }],
  ];
  for (const [name, settle] of cases) {
    it(`${name}: a void leaves what releasing each settlement, then voiding, leaves`, async () => {
      const after = async (releaseFirst: boolean) => {
        const w = await world();
        const inv = await invoice(w, "375.00");
        expect((await settle(w, inv.item) as MoneyResult).status).toBe("posted");
        if (releaseFirst) {
          // Releasing a payment takes its linked discount with it (#72), so release whatever is
          // still active until nothing is.
          for (let i = 0; active(w).length > 0; i++) {
            expect(i).toBeLessThan(5);
            posted(await w.payments.release({ key: `rel-${i}`, principalId: MICHAEL, settlementId: active(w)[0]!.id, date: "2026-12-20" }));
          }
        }
        saved(await w.service.void(inv.id, 1, MICHAEL));
        tiesOut(w);
        const items = w.store.allOpenItems().map((i) => `${i.kind ?? "document"} ${w.store.itemBalance(i.id).tx}`).sort();
        return { balances: trialBalance(w.store, { entityIds: [US] }), items, active: active(w).length };
      };
      const voided = await after(false);
      expect(voided).toEqual(await after(true));
      expect(voided.active).toBe(0);
    });
  }

  it("a plain receipt in a January closed since: the release moves to the first open day", async () => {
    const w = await world();
    for (const p of ["cal:2027:1", "cal:2027:2"]) w.store.setPeriodStatus(US, p, "open");
    const inv = await invoice(w, "100.00");
    posted(await w.payments.record({
      key: "jan", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2027-01-05", currency: "USD", amount: "100.00",
      via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: "100.00" }],
    }));
    w.store.setPeriodStatus(US, "cal:2027:1", "closed");
    const v = saved(await w.service.void(inv.id, 1, MICHAEL));
    expect(w.store.allSettlements().filter((x) => x.releasesSettlementId).map((x) => x.date)).toEqual(["2027-02-01"]);
    // The document's own reversal keeps its date.
    expect(v.record.journalIds.map((id) => w.store.journal(id)!.effectiveDate)).toEqual(["2026-12-03"]);
    tiesOut(w);
  });

  it("a January closed for receivables alone: the release still moves to the first open day", async () => {
    const w = await world();
    for (const p of ["cal:2027:1", "cal:2027:2"]) w.store.setPeriodStatus(US, p, "open");
    const inv = await invoice(w, "100.00");
    posted(await w.payments.record({
      key: "jan", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2027-01-05", currency: "USD", amount: "100.00",
      via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: "100.00" }],
    }));
    w.store.setPeriodStatus(US, "cal:2027:1", "closed", "receivables");
    saved(await w.service.void(inv.id, 1, MICHAEL));
    expect(w.store.allSettlements().filter((x) => x.releasesSettlementId).map((x) => x.date)).toEqual(["2027-02-01"]);
  });

  it("a euro payment whose difference is in a January closed since: the release and its undo move to the first open day", async () => {
    const w = await world();
    for (const p of ["cal:2027:1", "cal:2027:2"]) w.store.setPeriodStatus(UK, p, "open");
    const bill = saved(await w.draft("invoice", "purchase", {
      header: { entityId: UK, partyId: PAPERCO, documentDate: "2026-12-03", currency: "EUR" },
      lines: [{ accountId: A.supplies, description: "Paper", quantity: "1", unitPrice: "1200.00" }],
    }));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(bill.documentId))[0]!.item.id;
    posted(await w.payments.record({
      key: "eur-jan", principalId: MICHAEL, entityId: UK, partyId: PAPERCO, role: "supplier", direction: "out",
      date: "2027-01-10", currency: "EUR", amount: "1200.00", via: { accountId: TRANSIT, amount: "1020.00" }, applications: [{ itemId: item, amount: "1200.00" }],
    }));
    expect(net(w, FX, UK)).toBe(1800n);
    w.store.setPeriodStatus(UK, "cal:2027:1", "closed");
    const before = w.store.allJournals().length;
    saved(await w.service.void(bill.documentId, 1, MICHAEL));
    expect(w.store.allSettlements().filter((x) => x.releasesSettlementId).map((x) => x.date)).toEqual(["2027-02-01"]);
    expect(w.store.allJournals().slice(before).map((j) => [j.type, j.effectiveDate])).toEqual([["reversal", "2026-12-03"], ["reversal", "2027-02-01"]]);
    expect(net(w, FX, UK)).toBe(0n);
    tiesOut(w);
  });

  it("soft-closed January: a soft-close holder's void releases there; anyone else's moves to February", async () => {
    for (const [who, date] of [[MICHAEL, "2027-01-05"], [CLERK, "2027-02-01"]] as const) {
      const w = await world();
      for (const p of ["cal:2027:1", "cal:2027:2"]) w.store.setPeriodStatus(US, p, "open");
      const inv = await invoice(w, "100.00");
      posted(await w.payments.record({
        key: "jan", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2027-01-05", currency: "USD", amount: "100.00",
        via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: "100.00" }],
      }));
      w.store.setPeriodStatus(US, "cal:2027:1", "soft_closed");
      saved(await w.service.void(inv.id, 1, who));
      expect([who, w.store.allSettlements().filter((x) => x.releasesSettlementId).map((x) => x.date)]).toEqual([who, [date]]);
    }
  });

  it("no open day from the settlement's date on: the void is refused, and says why", async () => {
    const w = await world();
    w.store.setPeriodStatus(US, "cal:2027:1", "open");
    const inv = await invoice(w, "100.00");
    posted(await w.payments.record({
      key: "jan", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2027-01-05", currency: "USD", amount: "100.00",
      via: { accountId: A.cash }, applications: [{ itemId: inv.item, amount: "100.00" }],
    }));
    w.store.setPeriodStatus(US, "cal:2027:1", "closed");
    const r = await w.service.void(inv.id, 1, MICHAEL);
    expect(r.status === "refused" && r.errors.map((e) => [e.code, e.message])).toEqual([
      ["PERIOD_CLOSED", "A settlement of this document is dated 2027-01-05, and no period from then on is open to release it in"],
    ]);
    expect(active(w)).toHaveLength(1);
    expect((await w.docs.loadDocument(inv.id))!.status).toBe("approved");
  });
});
