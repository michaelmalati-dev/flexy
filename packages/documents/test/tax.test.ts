// Tax codes and tax on documents (LED-15, LED-16). Done when the design's
// March example posts to the cent (here in December), every tax account
// equals its unremitted tax entries, and a rate change leaves every posted
// document as it was.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand } from "@flexy/ledger";
import { allocate, type DocumentResult } from "../src";
import { A, MICHAEL, UK, US } from "../../ledger/test/fixtures";
import { ACME, AP, PAPERCO, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
const codes = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : []);
const TAX = "acct-2200", VAT_IN = "acct-1300", USE = "acct-2210";

async function taxWorld() {
  const w = await world();
  const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(`${command.type}: ${show(r)}`); };
  const acct = (id: string, code: string, name: string, type: "asset" | "liability") =>
    run({ type: "account.create", account: { id, code, name, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  await acct(TAX, "2200", "Sales tax payable", "liability");
  await acct(VAT_IN, "1300", "VAT recoverable", "asset");
  await acct(USE, "2210", "Use tax payable", "liability");
  await run({ type: "taxCode.create", code: "SALES", name: "State and city sales tax", kind: "taxable", components: [
    { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625" }], boxes: { base: "1", tax: "2" } },
    { id: "city", name: "City", authority: "City", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.02" }] },
  ] });
  await run({ type: "taxCode.create", code: "VAT20", name: "VAT 20%", kind: "taxable", components: [
    { id: "vat", name: "VAT", authority: "HMRC", accountId: VAT_IN, rates: [{ from: "2026-01-01", rate: "0.2" }] }] });
  await run({ type: "taxCode.create", code: "VAT20_HALF", name: "VAT 20%, half recoverable", kind: "taxable", components: [
    { id: "vat", name: "VAT", authority: "HMRC", accountId: VAT_IN, recoverable: "0.5", rates: [{ from: "2026-01-01", rate: "0.2" }] }] });
  await run({ type: "taxCode.create", code: "USE", name: "Use tax", kind: "self_assessed", components: [
    { id: "use", name: "Use tax", authority: "State", accountId: USE, recoverable: "0", rates: [{ from: "2026-01-01", rate: "0.0625" }] }] });
  await run({ type: "taxCode.create", code: "ZERO", name: "Zero-rated", kind: "zero_rated" });
  return { ...w, run };
}
type TW = Awaited<ReturnType<typeof taxWorld>>;

function net(w: World, accountId: string, entity = US): bigint {
  const r = trialBalance(w.store, { entityIds: [entity] }).find((x) => x.accountId === accountId);
  return r ? r.debit - r.credit : 0n;
}
/** Every tax account equals its tax entries (return check 1, CLS-11). */
function taxTiesOut(w: World): void {
  for (const accountId of [TAX, VAT_IN, USE]) {
    const entries = w.store.allTaxEntries().filter((e) => e.journalId && w.store.journal(e.journalId)!.lines.find((l) => l.lineNo === e.lineNo)!.accountId === accountId);
    const sum = entries.reduce((t, e) => t + w.store.journal(e.journalId!)!.lines.find((l) => l.lineNo === e.lineNo)!.functionalAmount, 0n);
    expect([accountId, sum]).toEqual([accountId, net(w, accountId)]);
  }
  expect(checkInvariants(w.store)).toEqual([]);
}
async function approve(w: TW, kind: "invoice" | "credit_note", direction: "sales" | "purchase", lines: { amount: string; taxCode: string; accountId?: string }[], extra: { date?: string; mode?: "exclusive" | "inclusive" | "none" } = {}) {
  const d = saved(await w.draft(kind, direction, {
    header: { entityId: US, partyId: direction === "sales" ? ACME : PAPERCO, documentDate: extra.date ?? "2026-12-03", taxMode: extra.mode },
    lines: lines.map((l) => ({ accountId: l.accountId ?? (direction === "sales" ? A.software : A.supplies), description: "x", quantity: "1", unitPrice: l.amount, taxCode: l.taxCode })),
  }));
  return { draft: d, result: await w.service.approve(d.documentId, 1, MICHAEL) };
}
function lines(w: World, r: DocumentResult): [string, bigint][] {
  return saved(r).record.journalIds.flatMap((id) => w.store.journal(id)!.lines.map((l): [string, bigint] => [l.accountId, l.functionalAmount]));
}

describe("the design's example: sales of 5,000.00 at 6.25% state and 2% city", () => {
  it("posts receivables 5,412.50, income 5,000.00 and tax 412.50, with an entry per authority", async () => {
    const w = await taxWorld();
    const { result } = await approve(w, "invoice", "sales", [{ amount: "3000.00", taxCode: "SALES" }, { amount: "2000.00", taxCode: "SALES" }]);
    expect(lines(w, result)).toEqual([
      [A.receivables, 541250n], [A.software, -300000n], [A.software, -200000n], [TAX, -31250n], [TAX, -10000n],
    ]);
    const entries = w.store.allTaxEntries();
    expect(entries.map((e) => [e.authority, e.base, e.tax, e.rate, e.boxes?.tax])).toEqual([["State", -500000n, -31250n, "0.0625", "2"], ["City", -500000n, -10000n, "0.02", undefined]]);
    taxTiesOut(w);
  });

  it("a credit note dated later reverses 8.25 of tax in its own period", async () => {
    const w = await taxWorld();
    await approve(w, "invoice", "sales", [{ amount: "5000.00", taxCode: "SALES" }]);
    const { result } = await approve(w, "credit_note", "sales", [{ amount: "100.00", taxCode: "SALES" }], { date: "2026-12-28" });
    expect(lines(w, result)).toEqual([[A.receivables, -10825n], [A.software, 10000n], [TAX, 625n], [TAX, 200n]]);
    expect(w.store.allTaxEntries().filter((e) => e.taxDate === "2026-12-28").map((e) => e.tax)).toEqual([625n, 200n]);
    expect(net(w, TAX)).toBe(-41250n + 825n);
    taxTiesOut(w);
  });

  it("works out tax per document, then spreads it, so the lines add up to the document's tax", async () => {
    const w = await taxWorld();
    // Three lines of 0.10: per line, 0.0825 × 3 would round to 0.03; per document it is 0.02 + 0.01 = 0.03 state 0.019 → 0.02, city 0.006 → 0.01.
    const { result } = await approve(w, "invoice", "sales", [{ amount: "0.10", taxCode: "SALES" }, { amount: "0.10", taxCode: "SALES" }, { amount: "0.10", taxCode: "SALES" }]);
    expect(lines(w, result).filter(([a]) => a === TAX).map(([, v]) => v)).toEqual([-2n, -1n]);
    expect(allocate(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n]);
    taxTiesOut(w);
  });
});

describe("tax modes, recovery and self-assessment", () => {
  it("splits a tax-inclusive price so the total typed is the total posted", async () => {
    const w = await taxWorld();
    const { result } = await approve(w, "invoice", "sales", [{ amount: "108.25", taxCode: "SALES" }], { mode: "inclusive" });
    expect(lines(w, result)).toEqual([[A.receivables, 10825n], [A.software, -10000n], [TAX, -625n], [TAX, -200n]]);
    const odd = await approve(w, "invoice", "sales", [{ amount: "99.99", taxCode: "SALES" }, { amount: "0.01", taxCode: "SALES" }], { mode: "inclusive" });
    const ls = lines(w, odd.result);
    expect(ls[0]![1]).toBe(10000n);
    expect(ls.reduce((t, [, v]) => t + v, 0n)).toBe(0n);
    taxTiesOut(w);
  });

  it("posts recoverable purchase tax to the tax account, and the rest joins the cost", async () => {
    const w = await taxWorld();
    const full = await approve(w, "invoice", "purchase", [{ amount: "100.00", taxCode: "VAT20" }]);
    expect(lines(w, full.result)).toEqual([[AP, -12000n], [A.supplies, 10000n], [VAT_IN, 2000n]]);
    const half = await approve(w, "invoice", "purchase", [{ amount: "100.00", taxCode: "VAT20_HALF" }]);
    expect(lines(w, half.result)).toEqual([[AP, -12000n], [A.supplies, 11000n], [VAT_IN, 1000n]]);
    expect(w.store.allTaxEntries().at(-1)).toMatchObject({ tax: 1000n, nonRecoverable: 1000n, direction: "purchase" });
    taxTiesOut(w);
  });

  it("self-assesses use tax: the supplier is owed the base, the state is owed the tax", async () => {
    const w = await taxWorld();
    const { result } = await approve(w, "invoice", "purchase", [{ amount: "1000.00", taxCode: "USE" }]);
    expect(lines(w, result)).toEqual([[AP, -100000n], [A.supplies, 106250n], [USE, -6250n]]);
    expect(w.store.allTaxEntries().map((e) => [e.direction, e.tax, e.nonRecoverable])).toEqual([["self_assessed_output", -6250n, undefined], ["self_assessed_input", 0n, 6250n]]);
    taxTiesOut(w);
  });

  it("records zero-rated sales for the return, with no tax line", async () => {
    const w = await taxWorld();
    const { result } = await approve(w, "invoice", "sales", [{ amount: "400.00", taxCode: "ZERO" }, { amount: "100.00", taxCode: "OUT_OF_SCOPE" }]);
    expect(lines(w, result)).toEqual([[A.receivables, 50000n], [A.software, -40000n], [A.software, -10000n]]);
    expect(w.store.allTaxEntries().map((e) => [e.kind, e.base, e.tax, e.journalId])).toEqual([["zero_rated", -40000n, 0n, undefined]]);
  });

  it("refuses an unknown code, a missing rate, and self-assessed tax on a sale", async () => {
    const w = await taxWorld();
    expect(codes((await approve(w, "invoice", "sales", [{ amount: "10.00", taxCode: "USE" }])).result)).toEqual(["TAX_CODE_INVALID"]);
    expect(codes((await approve(w, "invoice", "sales", [{ amount: "10.00", taxCode: "SALES" }], { date: "2025-12-31" })).result)).toEqual(["TAX_RATE_MISSING", "TAX_RATE_MISSING"]);
    const bad = await w.draft("invoice", "sales", { lines: [{ accountId: A.software, description: "x", quantity: "1", unitPrice: "1", taxCode: "NOPE" }] });
    expect(codes(bad)).toEqual(["TAX_CODE_UNKNOWN"]);
  });
});

describe("rates are dated and never edited", () => {
  it("a rate change applies from its date and leaves every posted document as it was", async () => {
    const w = await taxWorld();
    const before = await approve(w, "invoice", "sales", [{ amount: "1000.00", taxCode: "SALES" }], { date: "2026-12-10" });
    const posted = lines(w, before.result);
    await w.run({ type: "taxCode.addRate", code: "SALES", componentId: "state", from: "2026-12-15", rate: "0.07" });
    expect((await w.cmd({ type: "taxCode.addRate", code: "SALES", componentId: "state", from: "2026-12-01", rate: "0.05" })).status).toBe("refused");
    const after = await approve(w, "invoice", "sales", [{ amount: "1000.00", taxCode: "SALES" }], { date: "2026-12-16" });
    expect(lines(w, after.result).filter(([a]) => a === TAX).map(([, v]) => v)).toEqual([-7000n, -2000n]);
    expect(lines(w, before.result)).toEqual(posted);
    expect(w.store.allTaxEntries().map((e) => e.rate)).toEqual(["0.0625", "0.02", "0.07", "0.02"]);
    taxTiesOut(w);
  });
});

describe("tax follows unapprove, void and corrections", () => {
  it("reverses the entries with the journal, and a correction writes new ones", async () => {
    const w = await taxWorld();
    const { draft, result } = await approve(w, "invoice", "sales", [{ amount: "1000.00", taxCode: "SALES" }]);
    saved(result);
    const r = saved(await w.service.correct({
      documentId: draft.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" }, lines: [{ accountId: A.software, description: "x", quantity: "1", unitPrice: "800.00", taxCode: "SALES" }],
    }));
    expect(lines(w, r)).toEqual([[A.receivables, 86600n], [A.software, -80000n], [TAX, -5000n], [TAX, -1600n]]);
    expect(net(w, TAX)).toBe(-6600n);
    expect(w.store.allTaxEntries()).toHaveLength(6);
    saved(await w.service.void(draft.documentId, 2, MICHAEL));
    expect(net(w, TAX)).toBe(0n);
    expect(w.store.allTaxEntries().reduce((t, e) => t + e.tax, 0n)).toBe(0n);
    taxTiesOut(w);
  });

  it("taxes a UK entity's bill in pounds", async () => {
    const w = await taxWorld();
    const d = saved(await w.draft("invoice", "purchase", { header: { entityId: UK, partyId: PAPERCO, documentDate: "2026-12-03" }, lines: [{ accountId: A.supplies, description: "x", quantity: "1", unitPrice: "50.00", taxCode: "VAT20" }] }));
    const a = saved(await w.service.approve(d.documentId, 1, MICHAEL));
    expect(w.store.journal(a.record.journalIds[0]!)!.lines.map((l) => [l.txCurrency, l.functionalAmount])).toEqual([["GBP", -6000n], ["GBP", 5000n], ["GBP", 1000n]]);
  });
});

describe("component rates at the 12-decimal limit (LED-9, #55)", () => {
  it("approves an invoice whose component rate has 12 decimals, to the cent", async () => {
    const w = await taxWorld();
    await w.run({ type: "taxCode.create", code: "FINE", name: "Twelve decimals", kind: "taxable", components: [
      { id: "fine", name: "Fine", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.062500000001" }] }] });
    // 10,000,000,000.00 at 0.062500000001 is 625,000,000.01: the twelfth decimal moves a cent.
    const { result } = await approve(w, "invoice", "sales", [{ amount: "10000000000.00", taxCode: "FINE" }]);
    expect(lines(w, result)).toEqual([[A.receivables, 1062500000001n], [A.software, -1000000000000n], [TAX, -62500000001n]]);
    expect(w.store.allTaxEntries().map((e) => [e.rate, e.tax])).toEqual([["0.062500000001", -62500000001n]]);
    taxTiesOut(w);
  });

  it("can't reach approval with 13 decimals: the tax code is refused when it is made", async () => {
    const w = await taxWorld();
    const r = await w.cmd({ type: "taxCode.create", code: "TOOFINE", name: "Thirteen decimals", kind: "taxable", components: [
      { id: "fine", name: "Fine", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0625000000001" }] }] });
    expect(r.status === "refused" ? r.errors.map((e) => e.code) : []).toEqual(["TAX_CODE_INVALID"]);
  });
});
