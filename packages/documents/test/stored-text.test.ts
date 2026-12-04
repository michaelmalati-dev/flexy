// Text already stored is never refused again (review of #115; LED-2, LED-12).
// Rows saved before the rule for new text may hold characters Postgres keeps
// but new text may not hold (a C1 control, a noncharacter). They can still be
// reversed, voided, corrected, filed and remitted, and a party's stored name
// still goes on its journals. The same on Postgres: packages/db/test/stored-text.test.ts.

import { describe, expect, it } from "vitest";
import { journalHash, type PostedJournal, type SetupCommand, type TaxEntry } from "@flexy/ledger";
import { TaxReturnService, type DocumentResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, AP, TRANSIT, world } from "./world";

const C1 = "\u0085", NONCHARACTER = "\ufffe";
const TAX = "acct-2200", STATE = "party-state";
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }

async function setup() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  await run({ type: "account.create", account: { id: TAX, code: "2200", name: "Sales tax payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await run({ type: "party.create", party: { id: STATE, name: "State Department of Revenue", roles: [{ role: "supplier", controlAccountId: AP, termsDays: 20 }] } });
  await run({ type: "taxCode.create", code: "SALES", name: "State sales tax", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
  return { ...w, returns: new TaxReturnService(w.docs, w.engine) };
}
type W = Awaited<ReturnType<typeof setup>>;

async function sell(w: W, amount: string) {
  const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" },
    lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: amount, taxCode: "SALES" }] }));
  return saved(await w.service.approve(d.documentId, 1, MICHAEL));
}

/** Gives a document's stored tax entries an authority that only text saved before the rule could hold. */
function authorityOf(w: W, documentId: string, authority: string) {
  const list = (w.store as unknown as { taxEntryList: TaxEntry[] }).taxEntryList;
  list.forEach((e, i) => { if (e.documentId === documentId && e.authority) list[i] = { ...e, authority }; });
}

describe("text already stored is never refused again (review of #115)", () => {
  it("reverses a journal whose stored source ID and line unit hold characters new text may not", async () => {
    const w = await setup();
    const r = await w.engine.submit({ mode: "post", key: "old", principalId: MICHAEL, source: { type: "manual_journal", id: "batch-7" }, journals: [{
      entityId: US, effectiveDate: "2026-12-03", lines: [
        { accountId: A.cash, amount: 1000n, currency: "USD", quantity: { value: 1n, scale: 0, unit: "bbl" } },
        { accountId: A.sales, amount: -1000n, currency: "USD" }] }] });
    if (r.status !== "posted") throw new Error(show(r));
    const id = r.journalIds[0]!;
    // As posted before the rule: rehashed, so it reads as stored.
    w.store.tamperForTest(id, (j) => {
      const { hash: _h, ...rest }: PostedJournal = { ...j, source: { type: "manual_journal", id: `batch${C1}7${NONCHARACTER}` },
        lines: j.lines.map((l, i) => (i === 0 ? { ...l, unit: `bbl${C1}` } : l)) };
      return { ...rest, hash: journalHash(rest) };
    });
    const back = await w.engine.reverse({ journalId: id, key: "reverse", principalId: MICHAEL });
    if (back.status !== "posted") throw new Error(show(back));
    const reversal = w.store.journal(back.journalIds[0]!)!;
    expect([reversal.source, reversal.lines[0]!.unit]).toEqual([{ type: "manual_journal", id: `batch${C1}7${NONCHARACTER}` }, `bbl${C1}`]);
  });

  it("voids and corrects invoices whose stored tax entries name an authority with a C1 control", async () => {
    const w = await setup();
    const a = await sell(w, "100.00");
    const b = await sell(w, "200.00");
    authorityOf(w, a.documentId, `State${C1}`);
    authorityOf(w, b.documentId, `State${C1}`);
    saved(await w.service.void(a.documentId, 1, MICHAEL));
    const v = (await w.docs.loadVersion(b.documentId, 1))!;
    saved(await w.service.correct({ documentId: b.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...v.header },
      lines: [{ accountId: A.software, description: "Goods", quantity: "1", unitPrice: "150.00", taxCode: "SALES" }] }));
    // The reversing entries keep the authority as stored.
    expect(w.store.allTaxEntries().filter((e) => e.documentId === a.documentId).map((e) => e.authority)).toEqual([`State${C1}`, `State${C1}`]);
  });

  it("files a return built from those entries, and remits one whose stored reference holds a noncharacter, through payments in transit", async () => {
    const w = await setup();
    const inv = await sell(w, "100.00");
    authorityOf(w, inv.documentId, `State${C1}`);
    const p = await w.returns.prepare({ entityId: US, authorities: [`State${C1}`], from: "2026-12-01", to: "2026-12-31" });
    if (p.status !== "prepared") throw new Error(show(p));
    expect(p.amountDue).toBe(625n);
    const filed = await w.returns.file({ prepared: p, principalId: MICHAEL, filedOn: "2026-12-31", reference: "ST-1" });
    if (filed.status !== "filed") throw new Error(show(filed));
    (w.store.taxReturn(p.id) as { reference?: string }).reference = `ST${NONCHARACTER}1`;
    const r = await w.returns.remit({ key: "remit", principalId: MICHAEL, returnId: p.id, date: "2026-12-31", viaAccountId: TRANSIT, partyId: STATE });
    if (r.status !== "posted") throw new Error(show(r));
    expect(w.store.taxReturn(p.id)!.status).toBe("paid");
  });

  it("approves an invoice for a party whose stored name holds a C1 control, and puts the name on the journal as stored", async () => {
    const w = await setup();
    (w.store.party(ACME) as { name: string }).name = `Acme${C1}`;
    const inv = await sell(w, "100.00");
    const journal = w.store.journal(inv.record.journalIds[0]!)!;
    expect(w.store.text(journal.descriptionDigest!)!.body).toBe(`Sales invoice · Acme${C1}`);
  });
});
