// M2 slice 2: invoices, bills and credit notes. Posting rules, open items and
// the three dials. Done when random documents leave every control account
// equal to its open items.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type PostingResult } from "@flexy/ledger";
import { DocumentService, InMemoryDocumentStore, openItemBalances, type DocumentResult, type DocumentRecord, type DocumentVersion } from "../src";
import { A, BOT, CLERK, CONTROLLER, MICHAEL, UK, US, journal, line, post } from "../../ledger/test/fixtures";
import { ACME, ANN, AP, CONSULT, FX, PAPERCO, WIDGET, world } from "./world";

function codes(r: DocumentResult | PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(`expected saved, got ${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  return r;
}
const tb = (store: Awaited<ReturnType<typeof world>>["store"], accountId: string, entity = US) =>
  trialBalance(store, { entityIds: [entity] }).find((r) => r.accountId === accountId) ?? { debit: 0n, credit: 0n };

describe("approval posts, numbers and opens what is owed, in one commit", () => {
  it("approves a sales invoice: receivables against income, INV-000001, an open receivable", async () => {
    const { store, service, draft } = await world();
    const d = saved(await draft("invoice", "sales"));
    const a = saved(await service.approve(d.documentId, 1, MICHAEL));
    expect(a.record).toMatchObject({ status: "approved", number: "INV-000001", eventCount: 1 });
    const j = store.journal(a.record.journalIds[0]!)!;
    expect(j.lines.map((l) => [l.accountId, l.functionalAmount, l.subledgerKind ?? null])).toEqual([
      [A.receivables, 37500n, "receivables"], [A.software, -37500n, null],
    ]);
    expect(tb(store, A.receivables)).toEqual({ accountId: A.receivables, debit: 37500n, credit: 0n });
    const st = (await service.settlementState(d.documentId))!;
    expect(st.state).toBe("unpaid");
    expect(st.items.map((i) => [i.original, i.open, i.item.dueDate])).toEqual([[37500n, 37500n, "2027-01-02"]]);
    expect(checkInvariants(store)).toEqual([]);
  });

  it("posts each type by its rule", async () => {
    const { store, service, draft } = await world();
    const go = async (kind: Parameters<typeof draft>[0], dir: Parameters<typeof draft>[1]) =>
      saved(await service.approve(saved(await draft(kind, dir, { lines: [{ accountId: A.supplies, description: "x", quantity: "1", unitPrice: "100.00" }] })).documentId, 1, MICHAEL));
    const bill = await go("invoice", "purchase");
    const cn = await go("credit_note", "sales");
    const sc = await go("credit_note", "purchase");
    const claim = await go("expense_claim", "purchase");
    const control = (r: { record: DocumentRecord }) => store.journal(r.record.journalIds[0]!)!.lines[0]!;
    expect([bill, cn, sc, claim].map((r) => [r.record.number, control(r).accountId, control(r).functionalAmount])).toEqual([
      ["BILL-000001", AP, -10000n],          // credit payables
      ["CN-000001", A.receivables, -10000n], // credit receivables
      ["SC-000001", AP, 10000n],             // debit payables
      ["EXP-000001", AP, -10000n],           // credit the employee's claims account
    ]);
    expect(store.journal(claim.record.journalIds[0]!)!.lines[0]!.partyId).toBe(ANN);
    expect(checkInvariants(store)).toEqual([]);
  });

  it("numbers a quote and a purchase order but posts nothing", async () => {
    const { store, service, draft } = await world();
    const q = saved(await service.approve(saved(await draft("quote", "sales")).documentId, 1, MICHAEL));
    const po = saved(await service.approve(saved(await draft("order", "purchase")).documentId, 1, MICHAEL));
    expect([q.record.number, po.record.number]).toEqual(["QU-000001", "PO-000001"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("numbers gaplessly per entity and type, and a refused approval uses no number", async () => {
    const { service, draft } = await world();
    const closed = saved(await draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-11-20" } }));
    expect(codes(await service.approve(closed.documentId, 1, MICHAEL))).toEqual(["PERIOD_CLOSED"]);
    const a = saved(await service.approve(saved(await draft("invoice", "sales")).documentId, 1, MICHAEL));
    const b = saved(await service.approve(saved(await draft("invoice", "sales")).documentId, 1, MICHAEL));
    const uk = saved(await service.approve(saved(await draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: "2026-12-03" }, lines: [{ accountId: A.software, description: "Fee", quantity: "1", unitPrice: "10" }] })).documentId, 1, MICHAEL));
    expect([a.record.number, b.record.number, uk.record.number]).toEqual(["INV-000001", "INV-000002", "INV-000001"]);
  });

  it("refuses a document that isn't ready, naming the line", async () => {
    const { cmd, service, draft } = await world();
    await cmd({ type: "taxCode.create", code: "STATE", name: "State sales tax", kind: "taxable", components: [
      { id: "state", name: "State", authority: "State", accountId: A.supplies, rates: [{ from: "2027-01-01", rate: "0.0625" }] }] });
    const d = saved(await draft("invoice", "sales", { lines: [
      { description: "No account", quantity: "1", unitPrice: "5" },
      { accountId: A.software, description: "Taxed", quantity: "1", unitPrice: "5", taxCode: "STATE" },
    ] }));
    const r = await service.approve(d.documentId, 1, MICHAEL);
    expect(r.status === "refused" && r.errors.map((e) => [e.code, e.line])).toEqual([["ACCOUNT_REQUIRED", 1]]);
    const noRate = saved(await draft("invoice", "sales", { lines: [{ accountId: A.software, description: "Taxed", quantity: "1", unitPrice: "5", taxCode: "STATE" }] }));
    const r2 = await service.approve(noRate.documentId, 1, MICHAEL);
    expect(r2.status === "refused" && r2.errors.map((e) => [e.code, e.line])).toEqual([["TAX_RATE_MISSING", 1]]);
    const noParty = saved(await draft("invoice", "sales", { header: { entityId: US, documentDate: "2026-12-03" } }));
    expect(codes(await service.approve(noParty.documentId, 1, MICHAEL))).toEqual(["PARTY_REQUIRED"]);
  });

  it("maps an engine refusal back to the document's own line", async () => {
    const { cmd, service, draft } = await world();
    await cmd({ type: "account.update", accountId: A.software, changes: { lockedFrom: "2026-12-01" } });
    const d = saved(await draft("invoice", "sales", { lines: [{ accountId: A.supplies, description: "a", quantity: "1", unitPrice: "1" }, { itemId: CONSULT }] }));
    const r = await service.approve(d.documentId, 1, MICHAEL);
    expect(r.status === "refused" && r.errors.map((e) => [e.code, e.line])).toEqual([["ACCOUNT_LOCKED", 2]]);
  });
});

describe("the ledger refuses control-account lines that name no item (invariant 10, CLS-11)", () => {
  it("refuses a manual journal to receivables, and any other posting that names no item", async () => {
    const { engine } = await world();
    expect(codes(await engine.submit(post("m1", [journal([line(A.receivables, 100n), line(A.sales, -100n)])])))).toEqual(["CONTROL_ACCOUNT"]);
    const r = await engine.submit(post("m2", [journal([line(A.receivables, 100n), line(A.sales, -100n)])], { source: { type: "import" } }));
    expect(codes(r)).toEqual(["SUBLEDGER_RECORD_MISSING"]);
    const bogus = await engine.submit(post("m3", [journal([line(A.receivables, 100n, { subledgerRecordId: "item-none" }), line(A.sales, -100n)])], { source: { type: "import" } }));
    expect(codes(bogus)).toEqual(["SUBLEDGER_RECORD_MISSING"]);
    const wrong = await engine.submit(post("m4", [journal([line(A.receivables, 100n), line(A.sales, -100n, { subledgerRecordId: "x" })])], { source: { type: "import" } }));
    expect(codes(wrong)).toEqual(["SUBLEDGER_RECORD_MISSING", "SUBLEDGER_RECORD_UNEXPECTED"]);
  });
});

describe("unapprove and void (DOC-3)", () => {
  it("unapproves: reverses, keeps the number, zeroes the item, and re-approval reuses the number", async () => {
    const { store, service, draft, docs } = await world();
    const d = saved(await draft("invoice", "sales"));
    saved(await service.approve(d.documentId, 1, MICHAEL));
    const u = saved(await service.unapprove(d.documentId, 1, MICHAEL));
    expect(u.record).toMatchObject({ status: "draft", number: "INV-000001", eventCount: 2 });
    expect(tb(store, A.receivables)).toEqual({ debit: 0n, credit: 0n });
    expect((await docs.openItemsFor(d.documentId)).map((i) => [i.original, i.open])).toEqual([[37500n, 0n]]);
    const items = openItemBalances(store.allOpenItems(), store.allJournals());
    expect(items.map((i) => [i.original, i.open])).toEqual([[37500n, 0n]]);

    const edited = saved(await service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" }, lines: [{ itemId: CONSULT, quantity: "4" }] }));
    const again = saved(await service.approve(d.documentId, edited.version, MICHAEL));
    expect(again.record).toMatchObject({ status: "approved", number: "INV-000001", currentVersion: 2, eventCount: 3 });
    expect(tb(store, A.receivables)).toEqual({ accountId: A.receivables, debit: 50000n, credit: 0n });
    expect(checkInvariants(store)).toEqual([]);
  });

  const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
  const correctTo = (w: Awaited<ReturnType<typeof world>>, documentId: string, version: number, unitPrice: string) => w.service.correct({
    documentId, expectedVersion: version, kind: "invoice", direction: "sales", principalId: MICHAEL, header,
    lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice }],
  });
  const invoice100 = async (w: Awaited<ReturnType<typeof world>>) => {
    const d = saved(await w.draft("invoice", "sales", { lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "100.00" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    return d.documentId;
  };

  it("refuses to unapprove while a payment is applied, even when a correction makes the item look untouched", async () => {
    const w = await world();
    const id = await invoice100(w);
    saved(await correctTo(w, id, 1, "120.00"));
    const item = (await w.docs.openItemsFor(id))[0]!.item.id;
    const paid = await w.payments.record({
      key: "r20", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-04",
      currency: "USD", amount: "20.00", via: { accountId: A.cash }, applications: [{ itemId: item, amount: "20.00" }],
    });
    expect(paid.status).toBe("posted");
    // Open is now 100.00, the amount first approved, but 20.00 of a payment is applied to it.
    expect(codes(await w.service.unapprove(id, 2, MICHAEL))).toEqual(["SETTLED"]);
    expect(w.store.itemBalance(item).tx).toBe(10000n);
    expect((await w.docs.loadDocument(id))!.status).toBe("approved");
  });

  it("unapproves after an amount correction with nothing settled, and after an earlier unapprove and re-approval", async () => {
    const w = await world();
    const id = await invoice100(w);
    saved(await correctTo(w, id, 1, "90.00"));
    const u = saved(await w.service.unapprove(id, 2, MICHAEL));
    expect(u.record.status).toBe("draft");
    expect(tb(w.store, A.receivables)).toEqual({ debit: 0n, credit: 0n });

    // Approve again, unapprove again: the first item is closed (original 100.00, open 0), not settled.
    saved(await w.service.approve(id, 2, MICHAEL));
    expect(saved(await w.service.unapprove(id, 2, MICHAEL)).record.status).toBe("draft");
    expect(tb(w.store, A.receivables)).toEqual({ debit: 0n, credit: 0n });
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("voids for good", async () => {
    const { store, service, draft } = await world();
    const d = saved(await draft("invoice", "purchase"));
    saved(await service.approve(d.documentId, 1, MICHAEL));
    expect(saved(await service.void(d.documentId, 1, MICHAEL)).record).toMatchObject({ status: "voided", number: "BILL-000001" });
    expect(codes(await service.approve(d.documentId, 1, MICHAEL))).toEqual(["NOT_A_DRAFT"]);
    // The same void again is a retry and gets the same answer (LED-12); anyone else is told it's voided.
    expect(saved(await service.void(d.documentId, 1, MICHAEL)).record).toMatchObject({ status: "voided", eventCount: 2 });
    store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: [] });
    expect(codes(await service.void(d.documentId, 1, CONTROLLER))).toEqual(["NOT_APPROVED"]);
    expect(store.allJournals()).toHaveLength(2);
    expect(tb(store, AP)).toEqual({ debit: 0n, credit: 0n });
  });

  it("can't unapprove into a closed period", async () => {
    const { store, service, draft } = await world();
    const d = saved(await draft("invoice", "sales"));
    saved(await service.approve(d.documentId, 1, MICHAEL));
    store.setPeriodStatus(US, "cal:2026:12", "closed");
    expect(codes(await service.unapprove(d.documentId, 1, MICHAEL))).toEqual(["PERIOD_CLOSED"]);
    expect((await service.settlementState(d.documentId))!.state).toBe("unpaid");
  });
});

describe("approval like any posting (CTL-4, AI-4, LED-12)", () => {
  it("turns an AI agent's approval into a proposal that someone else releases", async () => {
    const { store, service, draft, engine, docs } = await world();
    const d = saved(await draft("invoice", "purchase"));
    const p = await service.approve(d.documentId, 1, BOT);
    expect(p.status).toBe("proposed");
    expect((await docs.loadDocument(d.documentId))!.status).toBe("draft");
    store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["approve_journals"] });
    const released = await engine.approve(p.status === "proposed" ? p.proposalId : "", CONTROLLER);
    expect(released.status === "posted" && released.number).toBe("BILL-000001");
    expect((await docs.loadDocument(d.documentId))).toMatchObject({ status: "approved", number: "BILL-000001" });
  });

  it("posts once when two people approve the same document at once", async () => {
    const { store, service, draft } = await world();
    const d = saved(await draft("invoice", "sales"));
    // Two different people: the natural key is the organization's, so they send the same key with different intents.
    const [a, b] = await Promise.all([service.approve(d.documentId, 1, MICHAEL), service.approve(d.documentId, 1, CLERK)]);
    expect(a.status === "saved" && [a.record.status, a.record.number]).toEqual(["approved", "INV-000001"]);
    // The second person is told the document changed, not that a request key was reused.
    expect(b.status === "refused" && b.errors.map((e) => [e.code, e.message])).toEqual([["VERSION_STALE", "The document changed since you opened it"]]);
    expect(store.allJournals()).toHaveLength(1);
    expect(store.journal(store.allJournals()[0]!.id)!.postedBy).toBe(MICHAEL);
    expect(store.allOpenItems()).toHaveLength(1);
  });

  it("answers both calls alike when one person approves twice at once", async () => {
    const { store, service, draft } = await world();
    const d = saved(await draft("invoice", "sales"));
    const [a, b] = await Promise.all([service.approve(d.documentId, 1, MICHAEL), service.approve(d.documentId, 1, MICHAEL)]);
    expect(saved(b).record).toEqual(saved(a).record);
    expect(saved(a).record.number).toBe("INV-000001");
    expect(store.allJournals()).toHaveLength(1);
  });

  it("refuses to post a document edited after the AI proposed it", async () => {
    const { store, service, draft, engine } = await world();
    const d = saved(await draft("invoice", "purchase"));
    const p = await service.approve(d.documentId, 1, BOT);
    saved(await service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL, header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03" }, lines: [{ itemId: WIDGET, quantity: "1" }] }));
    store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["approve_journals"] });
    expect(codes(await engine.approve(p.status === "proposed" ? p.proposalId : "", CONTROLLER))).toEqual(["DOCUMENT_STALE"]);
    expect(store.allJournals()).toHaveLength(0);
  });
});

/** A document store that runs `before` once, just before the next save writes: another person's action landing mid-save. */
class RacyStore extends InMemoryDocumentStore {
  before: (() => Promise<unknown>) | undefined;
  override async saveVersion(...args: Parameters<InMemoryDocumentStore["saveVersion"]>) {
    const f = this.before;
    this.before = undefined;
    if (f) await f();
    return super.saveVersion(...args);
  }
}

describe("a save racing an approval or a void keeps the document's state (DOC-3, invariant 12)", () => {
  async function racy() {
    const w = await world();
    const docs = new RacyStore(w.store);
    const service = new DocumentService(docs, w.engine, { now: () => "2026-12-03T20:00:00.000Z", realizedFxAccountId: FX });
    return { ...w, docs, service };
  }
  const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };

  it("refuses a draft save when the draft was approved while it was being saved", async () => {
    const w = await racy();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [{ itemId: CONSULT, quantity: "3" }] }));
    w.docs.before = () => w.service.approve(d.documentId, 1, MICHAEL);
    const save = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [{ itemId: CONSULT, quantity: "4" }] });
    expect(codes(save)).toEqual(["VERSION_STALE"]);
    expect(await w.docs.loadDocument(d.documentId)).toMatchObject({ status: "approved", number: "INV-000001", currentVersion: 1, eventCount: 1 });
    expect(tb(w.store, A.receivables)).toEqual({ accountId: A.receivables, debit: 37500n, credit: 0n });
  });

  it("refuses a words-only correction when the document was voided while it was being saved", async () => {
    const w = await racy();
    const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [{ itemId: CONSULT, quantity: "3" }] }));
    const a = saved(await w.service.approve(d.documentId, 1, MICHAEL));
    // A words-only correction is an engine commit: the void lands inside it, before its locked work.
    const commit = w.store.commit.bind(w.store);
    let raced = false;
    w.store.commit = async (plan, work) => {
      if (!raced) { raced = true; saved(await w.service.void(d.documentId, 1, MICHAEL)); }
      return commit(plan, work);
    };
    const v: DocumentVersion = (await w.docs.loadVersion(d.documentId, 1))!;
    const memo = await w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, memo: "Per call" }, lines: v.lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity })) });
    expect(codes(memo)).toEqual(["VERSION_STALE"]);
    expect(await w.docs.loadDocument(d.documentId)).toMatchObject({ status: "voided", number: a.record.number, eventCount: 2 });
    expect(tb(w.store, A.receivables)).toEqual({ debit: 0n, credit: 0n });
  });
});

describe("random documents: control accounts always equal their open items (CLS-11)", () => {
  const COUNT = Number(process.env.TIE_OUT_COUNT ?? 2000);
  it(`holds over ${COUNT} random documents, approvals, unapprovals and voids`, async () => {
    const { store, service, draft } = await world();
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const kinds = [["invoice", "sales"], ["invoice", "purchase"], ["credit_note", "sales"], ["credit_note", "purchase"], ["expense_claim", "purchase"]] as const;
    const live: { id: string; version: number }[] = [];
    for (let i = 0; i < COUNT; i++) {
      const roll = rnd(10);
      if (roll < 7 || live.length === 0) {
        const [kind, dir] = kinds[rnd(kinds.length)]!;
        const lines = Array.from({ length: 1 + rnd(3) }, () => ({ accountId: rnd(2) ? A.supplies : A.software, description: "x", quantity: String(1 + rnd(9)), unitPrice: `${rnd(5000)}.${String(rnd(100)).padStart(2, "0")}` }));
        const d = await draft(kind, dir, { lines });
        if (d.status !== "saved") continue;
        const a = await service.approve(d.documentId, 1, MICHAEL);
        if (a.status === "saved") live.push({ id: d.documentId, version: 1 });
      } else {
        const pickI = rnd(live.length);
        const target = live[pickI]!;
        live.splice(pickI, 1);
        if (roll === 7) await service.void(target.id, target.version, MICHAEL);
        else await service.unapprove(target.id, target.version, MICHAEL);
      }
    }
    // Every control line names an item of that account, and each account's balance equals its items' open amounts.
    const items = openItemBalances(store.allOpenItems(), store.allJournals());
    for (const accountId of [A.receivables, AP]) {
      const row = tb(store, accountId);
      const ledger = row.debit - row.credit;
      const open = items.filter((i) => i.item.controlAccountId === accountId).reduce((t, i) => t + i.open, 0n);
      expect(open).toBe(ledger);
    }
    for (const j of store.allJournals()) for (const l of j.lines) {
      if (store.account(l.accountId)?.controlSubledger) {
        expect(store.openItemById(l.subledgerRecordId ?? "")?.controlAccountId).toBe(l.accountId);
      }
    }
    expect(checkInvariants(store)).toEqual([]);
    expect(store.allOpenItems().length).toBeGreaterThan(COUNT / 3);
  });
});

