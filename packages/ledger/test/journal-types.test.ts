// Who may choose a journal's type, and what a reversal must be (LED-2, LED-9,
// ENT-4). Review findings #25 (a reversal mirrors its original) and #26 (the
// caller's journal type unlocks stated amounts and skips fund balancing).

import { describe, expect, it } from "vitest";
import { checkInvariants, reversalDraft, type DraftJournal, type PostingResult } from "../src";
import { A, CLERK, FUND, GRANT, MICHAEL, OPERATING, TAXADJ, UK, US, journal, line, post, setup, simple } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}: ${JSON.stringify(codes(r))}`);
  return r;
}

async function postedOriginal() {
  const s = setup();
  const r = posted(await s.engine.submit(post("orig", [simple(10000n)])));
  const id = r.journalIds[0]!;
  return { ...s, id, original: s.store.journal(id)! };
}

describe("a reversal mirrors its original exactly (LED-2, invariant 4, #25)", () => {
  it("refuses a 'reversal' with other content, and the original can still be reversed for real", async () => {
    const { engine, id } = await postedOriginal();
    const fake: DraftJournal = journal(
      [line(A.software, 1n, { functionalAmount: 1n, reportingAmount: 1n }), line(A.cash, -1n, { functionalAmount: -1n, reportingAmount: -1n })],
      { reversesJournalId: id },
    );
    const r = await engine.submit(post("fake", [fake], { principalId: CLERK }));
    expect(codes(r)).toContain("REVERSAL_MISMATCH");
    posted(await engine.reverse({ journalId: id, key: "real", principalId: MICHAEL }));
  });

  it("refuses a reversal whose amounts aren't negated", async () => {
    const { engine, original } = await postedOriginal();
    const draft = reversalDraft(original);
    const same = { ...draft, lines: draft.lines.map((l) => ({ ...l, amount: -l.amount, functionalAmount: -l.functionalAmount!, reportingAmount: -l.reportingAmount! })) };
    expect(codes(await engine.submit(post("same", [same])))).toContain("REVERSAL_MISMATCH");
  });

  it("refuses a reversal on another account, with an extra line, or with a line missing", async () => {
    const { engine, original } = await postedOriginal();
    const draft = reversalDraft(original);
    const recoded = { ...draft, lines: draft.lines.map((l, i) => (i === 0 ? { ...l, accountId: A.software } : l)) };
    expect(codes(await engine.submit(post("recoded", [recoded])))).toEqual(["REVERSAL_MISMATCH"]);
    const extra = { ...draft, lines: [...draft.lines, line(A.software, 0n, { functionalAmount: 0n, reportingAmount: 0n })] };
    expect(codes(await engine.submit(post("extra", [extra])))).toEqual(["REVERSAL_MISMATCH"]);
    const missing = { ...draft, lines: [draft.lines[0]!, line(A.software, 10000n, { functionalAmount: 10000n, reportingAmount: 10000n })] };
    expect(codes(await engine.submit(post("missing", [missing])))).toEqual(["REVERSAL_MISMATCH"]);
  });

  it("refuses a reversal in another entity or another book layer", async () => {
    const { engine, original } = await postedOriginal();
    const draft = reversalDraft(original);
    expect(codes(await engine.submit(post("entity", [{ ...draft, entityId: UK, periodId: undefined }])))).toContain("REVERSAL_MISMATCH");
    expect(codes(await engine.submit(post("layer", [{ ...draft, layerId: TAXADJ }])))).toContain("REVERSAL_MISMATCH");
  });

  it("still reverses at a later date, as documents do", async () => {
    const { store, engine, original } = await postedOriginal();
    posted(await engine.submit(post("later", [reversalDraft(original, "2026-12-20")])));
    expect(checkInvariants(store)).toEqual([]);
  });

  it("reverses a journal with a rounding line and a foreign-currency line", async () => {
    const { store, engine } = setup();
    // Three euro lines at 0.8350 leave a residual for the rounding line.
    const r = posted(await engine.submit(post("fx", [journal([
      line(A.software, 101n, { currency: "EUR" }), line(A.supplies, 101n, { currency: "EUR" }), line(A.eurBank, -202n, { currency: "EUR" }),
    ], { entityId: UK })])));
    posted(await engine.reverse({ journalId: r.journalIds[0]!, key: "rev", principalId: MICHAEL }));
    expect(checkInvariants(store)).toEqual([]);
  });

  it("the checker reports a stored reversal that doesn't mirror its original", async () => {
    const { store, engine, id } = await postedOriginal();
    const rev = posted(await engine.reverse({ journalId: id, key: "rev", principalId: MICHAEL }));
    store.tamperForTest(rev.journalIds[0]!, (j) => ({ ...j, lines: j.lines.map((l) => ({ ...l, accountId: l.accountId === A.supplies ? A.software : l.accountId })) }));
    expect(checkInvariants(store).some((f) => f.includes("does not mirror"))).toBe(true);
  });
});

describe("the caller doesn't choose what a journal type unlocks (LED-9, ENT-4, #26)", () => {
  it("refuses type reversal without a journal to reverse (the review's scenario)", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k", [journal([
      line(A.supplies, 100000n, { functionalAmount: 1n, reportingAmount: 1n }),
      line(A.cash, -100000n, { functionalAmount: -1n, reportingAmount: -1n }),
    ], { type: "reversal" })], { principalId: CLERK }));
    expect(codes(r)).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });

  it("refuses a journal that names an original but isn't typed as a reversal", async () => {
    const { engine, original } = await postedOriginal();
    expect(codes(await engine.submit(post("k", [{ ...reversalDraft(original), type: "standard" }])))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });

  it("refuses opening and migration journals from a manual journal or without the role", async () => {
    const { engine } = setup();
    const opening = journal([line(A.cash, 5000n), line(A.equity, -5000n)], { type: "opening" });
    expect(codes(await engine.submit(post("o1", [opening], { principalId: CLERK })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(codes(await engine.submit(post("o2", [opening])))).toContain("JOURNAL_TYPE_NOT_ALLOWED"); // admin, but a manual journal
    expect(codes(await engine.submit(post("o3", [opening], { principalId: CLERK, source: { type: "opening_balances" } })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    posted(await engine.submit(post("o4", [opening], { source: { type: "opening_balances" } })));

    const migration = journal([line(A.cash, 5000n), line(A.equity, -5000n)], { type: "migration" });
    expect(codes(await engine.submit(post("m1", [migration], { principalId: CLERK })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    expect(codes(await engine.submit(post("m2", [migration], { source: { type: "opening_balances" } })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
    posted(await engine.submit(post("m3", [migration], { source: { type: "migration" } })));
  });

  it("doesn't let a clerk skip fund balancing by calling a journal a migration", async () => {
    const { engine } = setup({ withFunds: true });
    const r = await engine.submit(post("k", [journal([
      line(A.supplies, 100n, { dimensions: { [FUND]: GRANT } }), line(A.cash, -100n, { dimensions: { [FUND]: OPERATING } }),
    ], { type: "migration" })], { principalId: CLERK }));
    expect(codes(r)).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });

  it("refuses a settlement journal outside a settlement request", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k", [journal([
      line(A.software, 0n, { functionalAmount: 5n }), line(A.cash, 0n, { functionalAmount: -5n }),
    ], { type: "settlement" })], { principalId: CLERK }));
    expect(codes(r)).toContain("JOURNAL_TYPE_NOT_ALLOWED");
  });

  it("refuses a stated amount that differs from the transaction amount in the same currency", async () => {
    const { engine } = setup();
    const src = { source: { type: "opening_balances" } };
    // US entity: USD is functional and reporting.
    const fn = journal([line(A.cash, 100000n, { functionalAmount: 1n }), line(A.equity, -100000n, { functionalAmount: -1n })], { type: "opening" });
    expect(codes(await engine.submit(post("fn", [fn], src)))).toEqual(["STATED_AMOUNT_MISMATCH", "STATED_AMOUNT_MISMATCH"]);
    const rp = journal([line(A.cash, 100000n, { reportingAmount: 1n }), line(A.equity, -100000n, { reportingAmount: -1n })], { type: "opening" });
    expect(codes(await engine.submit(post("rp", [rp], src)))).toEqual(["STATED_AMOUNT_MISMATCH", "STATED_AMOUNT_MISMATCH"]);
    // UK entity, USD line: USD is the reporting currency, so its reporting amount is the transaction amount.
    const uk = journal([
      line(A.cash, 1000n, { currency: "USD", functionalAmount: 787n, reportingAmount: 999n }),
      line(A.equity, -1000n, { currency: "USD", functionalAmount: -787n, reportingAmount: -999n }),
    ], { type: "opening", entityId: UK });
    expect(codes(await engine.submit(post("uk", [uk], src)))).toEqual(["STATED_AMOUNT_MISMATCH", "STATED_AMOUNT_MISMATCH"]);
    // A euro line in the UK entity may state both: neither currency matches.
    const eur = journal([
      line(A.eurBank, 1000n, { currency: "EUR", functionalAmount: 835n, reportingAmount: 1060n }),
      line(A.equity, -835n, { reportingAmount: -1060n }),
    ], { type: "opening", entityId: UK });
    posted(await engine.submit(post("eur", [eur], src)));
  });

  it("the checker reports a stored line whose functional amount differs from its same-currency transaction amount", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k", [simple(100000n)])));
    store.tamperForTest(r.journalIds[0]!, (j) => ({ ...j, lines: j.lines.map((l) => ({ ...l, functionalAmount: l.txAmount > 0n ? 1n : -1n, reportingAmount: l.txAmount > 0n ? 1n : -1n })) }));
    const failures = checkInvariants(store);
    expect(failures.some((f) => f.includes("functional amount differs from its transaction amount"))).toBe(true);
  });
});
