// What a posting stores beside its amounts must come back from Postgres
// exactly as the engine hashed and kept it, or a journal posted in good faith
// fails verification for good (#108 review; LED-2, LED-11). So the engine
// refuses a source that isn't a type with an optional text ID and version,
// and any date that isn't a real calendar date written YYYY-MM-DD, on every
// path into a posting.

import { describe, expect, it } from "vitest";
import { isIsoDate, journalHash, type DocumentEvent, type OpenItem, type PostedJournal, type PostingRequest, type PostingResult, type SettlementDraft, type TaxEntryDraft, type TaxReturn } from "../src";
import { A, CLERK, MICHAEL, US, journal, line, post, setup, simple } from "./fixtures";

function errorsOf(r: PostingResult) {
  return r.status === "refused" ? r.errors : [];
}

const BAD_DATES = ["2026-12-3", "2026-12-03T10:00:00Z", "2026-02-30", "2026-13-01", "26-12-03", " 2026-12-03", "", "0000-01-01"];
const NOT_TEXT: unknown[] = [null, 20261203];

describe("isIsoDate", () => {
  it("takes a real calendar date written YYYY-MM-DD, as Postgres writes it back, and nothing else", () => {
    for (const d of ["2026-12-03", "2024-02-29", "0001-01-01", "9999-12-31"]) expect(isIsoDate(d), d).toBe(true);
    for (const d of [...BAD_DATES, "2025-02-29", undefined, null, 20261203]) expect(isIsoDate(d), String(d)).toBe(false);
  });
});

describe("a posting's source (#108 review, LED-2)", () => {
  const bad: [string, unknown, string][] = [
    ["an ID of null", { type: "manual_journal", id: null }, "source.id"],
    ["a number for an ID", { type: "manual_journal", id: 42 }, "source.id"],
    ["an empty ID", { type: "manual_journal", id: "" }, "source.id"],
    ["an empty type", { type: "" }, "source.type"],
    ["a number for a type", { type: 7 }, "source.type"],
    ["no type", { id: "batch-7" }, "source.type"],
    ["no source at all", undefined, "source.type"],
    ["a version in words", { type: "manual_journal", version: "1" }, "source.version"],
    ["a version of null", { type: "manual_journal", version: null }, "source.version"],
    // Text Postgres can't keep: it stores a lone surrogate as U+FFFD, and a NUL makes it throw.
    ["a lone high surrogate in the ID", { type: "manual_journal", id: "x\ud800y" }, "source.id"],
    ["a lone low surrogate in the type", { type: "manual\udc00journal" }, "source.type"],
    ["a NUL in the ID", { type: "manual_journal", id: "x\u0000y" }, "source.id"],
    ["a NUL in the type", { type: "manual\u0000journal" }, "source.type"],
    ["a line break in the ID", { type: "manual_journal", id: "batch\n7" }, "source.id"],
    ["an ID of spaces", { type: "manual_journal", id: "   " }, "source.id"],
  ];
  for (const [name, source, field] of bad) {
    it(`refuses ${name}, and posts nothing`, async () => {
      const { store, engine } = setup();
      const r = await engine.submit(post("k1", [simple()], { source: source as PostingRequest["source"] }));
      expect(errorsOf(r)).toContainEqual(expect.objectContaining({ code: "SOURCE_INVALID", field }));
      expect(store.allJournals()).toHaveLength(0);
    });
  }

  it("posts a source with a type alone, or with a text ID and a version, and keeps it as sent", async () => {
    const { store, engine } = setup();
    for (const [key, source] of [["k1", { type: "manual_journal" }], ["k2", { type: "invoice", id: "doc-1", version: 3 }], ["k3", { type: "import", id: "café-😀-1" }]] as const) {
      const r = await engine.submit(post(key, [simple()], { source }));
      if (r.status !== "posted") throw new Error(JSON.stringify(errorsOf(r)));
      expect(store.journal(r.journalIds[0]!)!.source).toEqual(source);
    }
  });
});

describe("dates on every path into a posting (#108 review, LED-11)", () => {
  for (const date of [...BAD_DATES, ...NOT_TEXT]) {
    it(`refuses an effective date of ${JSON.stringify(date)} with that error alone, and posts nothing`, async () => {
      const { store, engine } = setup();
      // A dimension value and a balancing fund on the line: their date checks are skipped too.
      const r = await engine.submit(post("k1", [simple(100n, { effectiveDate: date as string })]));
      expect(errorsOf(r)).toEqual([expect.objectContaining({ code: "DATE_INVALID", field: "effectiveDate", journal: 0 })]);
      expect(store.allJournals()).toHaveLength(0);
    });
  }

  it("checks nothing else against a date that isn't one: no inactive value, no fund it balances from", async () => {
    const { engine } = setup({ withFunds: true });
    const r = await engine.submit(post("k1", [journal([
      line(A.rent, 100n, { dimensions: { "dim-dept": "dept-old" } }), line(A.cash, -100n),
    ], { effectiveDate: " 2026-12-03" })]));
    expect(errorsOf(r).map((e) => e.code)).toEqual(["DATE_INVALID"]);
  });

  it("refuses it when validating, proposing and reversing too", async () => {
    const { store, engine } = setup();
    for (const mode of ["validate", "propose"] as const) {
      expect(errorsOf(await engine.submit({ ...post(`k-${mode}`, [simple(100n, { effectiveDate: "2026-12-3" })]), mode }))
        .map((e) => e.code)).toEqual(["DATE_INVALID"]);
    }
    const original = await engine.submit(post("k1", [simple()]));
    if (original.status !== "posted") throw new Error(original.status);
    const r = await engine.reverse({ journalId: original.journalIds[0]!, key: "rev", principalId: MICHAEL, effectiveDate: "2026-12-3" });
    expect(errorsOf(r)).toEqual([expect.objectContaining({ code: "DATE_INVALID", field: "effectiveDate", journal: 0 })]);
    expect(store.allJournals()).toHaveLength(1);
  });

  const item = (extra: Partial<OpenItem> = {}): OpenItem => ({
    id: "item-1", entityId: US, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "USD", openedOn: "2026-12-01", ...extra,
  });
  const invoice = (extra: Partial<PostingRequest>) => post("k1", [journal([
    line(A.receivables, 10000n, { subledgerRecordId: "item-1", partyId: "party-1" }), line(A.sales, -10000n),
  ])], { principalId: CLERK, source: { type: "test" }, ...extra });
  const settlement: SettlementDraft = { id: "st-1", entityId: US, type: "cash", debitItemId: "item-1", creditItemId: "item-2", amount: 100n, functionalAmount: 100n, date: "2026-12-05" };
  const entry: TaxEntryDraft = { id: "tax-1", entityId: US, taxCode: "OUT_OF_SCOPE", direction: "sales", kind: "out_of_scope", currency: "USD", base: 10000n, tax: 0n, taxDate: "2026-12-03" };
  const taxReturn: TaxReturn = {
    id: "return-1", entityId: US, authorities: ["State"], from: "2026-12-01", to: "2026-12-31", status: "filed", entryIds: [],
    amountDue: 0n, figures: {}, filedBy: MICHAEL, filedOn: "2027-01-20",
  };
  const event = (extra: Partial<DocumentEvent>): DocumentEvent => ({
    documentId: "doc-1", expect: { status: "approved", version: 1, eventCount: 1 }, status: "approved", ...extra,
  });

  const cases: [string, Partial<PostingRequest>, string][] = [
    ["an open item's opening date", { openItems: [item({ openedOn: "2026-12-1" })] }, "openItems.0.openedOn"],
    ["an open item's due date", { openItems: [item({ dueDate: "2027-1-15" })] }, "openItems.0.dueDate"],
    ["a document's open item", { documentEvent: event({ openItems: [item({ openedOn: "2026-12-01T00:00:00Z" })] }) }, "documentEvent.openItems.0.openedOn"],
    ["a document's new due date", { documentEvent: event({ version: { number: 2, payload: {} }, keepJournals: true, dueDates: [{ itemId: "item-1", dueDate: "2027-02-30" }] }) }, "documentEvent.dueDates.0.dueDate"],
    ["a settlement's date", { settlements: [{ ...settlement, date: "2026-12-5" }] }, "settlements.0.date"],
    ["a tax entry's date", { taxEntries: [{ ...entry, taxDate: "2026-12-3" }] }, "taxEntries.0.taxDate"],
    ["a return's first day", { taxReturn: { action: "file", taxReturn: { ...taxReturn, from: "2026-12-1" } } }, "taxReturn.from"],
    ["a return's last day", { taxReturn: { action: "file", taxReturn: { ...taxReturn, to: "2026-12-31T23:59:59Z" } } }, "taxReturn.to"],
    ["a return's filing date", { taxReturn: { action: "file", taxReturn: { ...taxReturn, filedOn: "2027-1-20" } } }, "taxReturn.filedOn"],
  ];
  for (const [name, extra, field] of cases) {
    it(`refuses ${name} that isn't a calendar date`, async () => {
      const { store, engine } = setup();
      expect(errorsOf(await engine.submit(invoice(extra)))).toContainEqual(expect.objectContaining({ code: "DATE_INVALID", field }));
      expect(store.allJournals()).toHaveLength(0);
    });
  }

  it("lets a document clear a due date: no due date is not a bad date", async () => {
    const { engine } = setup();
    const r = await engine.submit(invoice({ documentEvent: event({ version: { number: 2, payload: {} }, keepJournals: true, dueDates: [{ itemId: "item-1", dueDate: undefined }] }) }));
    expect(errorsOf(r).filter((e) => e.code === "DATE_INVALID")).toEqual([]);
  });
});

describe("a line's unit (review of #108, LED-2)", () => {
  const barrels = (unit: string) => journal([line(A.barrels, 0n, { quantity: { value: 5n, scale: 0, unit } })]);
  for (const [name, unit] of [["a lone surrogate", "b\ud800l"], ["a NUL", "b\u0000l"], ["a line break", "b\nl"], ["nothing", ""], ["spaces", "  "]] as const) {
    it(`refuses a unit with ${name}, and posts nothing`, async () => {
      const { store, engine } = setup();
      expect(errorsOf(await engine.submit(post("k1", [barrels(unit)])))).toEqual([
        expect.objectContaining({ code: "QUANTITY_INVALID", field: "quantity.unit", journal: 0, line: 1 }),
      ]);
      expect(store.allJournals()).toHaveLength(0);
    });
  }

  it("posts a unit of plain text, such as m³, and keeps it as sent", async () => {
    const { store, engine } = setup();
    const r = await engine.submit(post("k1", [barrels("m³")]));
    if (r.status !== "posted") throw new Error(JSON.stringify(errorsOf(r)));
    expect(store.journal(r.journalIds[0]!)!.lines[0]!.unit).toBe("m³");
  });
});

describe("journals posted before these checks can still be reversed and corrected (review of #108)", () => {
  /** A journal whose stored source has an empty ID, as one posted before the source check: rehashed, so it reads as stored. */
  async function oldJournal() {
    const w = setup();
    const r = await w.engine.submit(post("k1", [simple()]));
    if (r.status !== "posted") throw new Error(r.status);
    const id = r.journalIds[0]!;
    w.store.tamperForTest(id, (j) => {
      const { hash: _h, ...rest }: PostedJournal = { ...j, source: { type: "manual_journal", id: "" } };
      return { ...rest, hash: journalHash(rest) };
    });
    return { ...w, id };
  }

  it("reverses one whose source has an empty ID: the reversal keeps the stored source", async () => {
    const { store, engine, id } = await oldJournal();
    const r = await engine.reverse({ journalId: id, key: "rev", principalId: MICHAEL });
    if (r.status !== "posted") throw new Error(JSON.stringify(errorsOf(r)));
    expect(store.journal(r.journalIds[0]!)!.source).toEqual({ type: "manual_journal", id: "" });
  });

  it("corrects one too", async () => {
    const { engine, id } = await oldJournal();
    const r = await engine.correct({ journalId: id, key: "fix", principalId: MICHAEL, replacement: simple(250n) });
    expect(r.status).toBe("posted");
  });

  it("still refuses that source on anything but the journal it came from", async () => {
    const { engine } = await oldJournal();
    expect(errorsOf(await engine.submit(post("k2", [simple()], { source: { type: "manual_journal", id: "" } })))).toContainEqual(
      expect.objectContaining({ code: "SOURCE_INVALID", field: "source.id" }));
  });
});
