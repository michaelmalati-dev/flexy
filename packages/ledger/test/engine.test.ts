import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, verifyChains, type PostingResult } from "../src";
import {
  A, ADJ, BOT, CLERK, CONTROLLER, DEC, DEPT, FUND, GRANT, MICHAEL, OLD_DEPT, OPERATING, OPS_DEPT,
  SALES_DEPT, TAXADJ, UK, US, journal, line, post, setup, simple,
} from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}: ${JSON.stringify(codes(r))}`);
  return r;
}

describe("balanced entries (LED-1, LED-9, invariant 1)", () => {
  it("posts a balanced manual journal and the trial balance shows it", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [simple(12345n)])));
    expect(r.journalIds).toHaveLength(1);
    const j = store.journal(r.journalIds[0]!)!;
    expect(j.sequenceNo).toBe(1);
    expect(j.periodId).toBe(DEC);
    expect(j.lines.map((l) => l.taxCode)).toEqual(["OUT_OF_SCOPE", "OUT_OF_SCOPE"]);
    expect(trialBalance(store, { entityIds: [US] })).toEqual([
      { accountId: A.supplies, debit: 12345n, credit: 0n },
      { accountId: A.cash, debit: 0n, credit: 12345n },
    ]);
    expect(checkInvariants(store)).toEqual([]);
  });

  it("refuses a journal that doesn't balance and writes nothing", async () => {
    const { store, engine } = setup();
    const r = await engine.submit(post("k1", [journal([line(A.supplies, 10000n), line(A.cash, -9000n)])]));
    expect(codes(r)).toContain("UNBALANCED_FUNCTIONAL");
    expect(codes(r)).toContain("UNBALANCED_TRANSACTION");
    expect(store.allJournals()).toHaveLength(0);
  });

  it("returns every error at once, each tied to its line and field", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k1", [journal([
      line(A.rent, 10000n),                        // missing DEPT
      line(A.locked, 5000n),                       // locked
      line("acct-nope", -15000n),                  // unknown
    ])]));
    expect(r.status).toBe("refused");
    if (r.status !== "refused") return;
    expect(r.errors.map((e) => [e.code, e.line])).toEqual([
      ["DIMENSION_REQUIRED", 1],
      ["ACCOUNT_LOCKED", 2],
      ["ACCOUNT_UNKNOWN", 3],
    ]);
    expect(r.errors[0]!.field).toBe("dimensions.DEPT");
  });
});

describe("period status (CLS-1, LED-3)", () => {
  it("refuses a closed period", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k1", [simple(100n, { effectiveDate: "2026-11-20" })]));
    expect(codes(r)).toEqual(["PERIOD_CLOSED"]);
  });

  it("refuses a period that is not yet open", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k1", [simple(100n, { effectiveDate: "2027-01-05" })]));
    expect(codes(r)).toEqual(["PERIOD_NOT_OPEN"]);
  });

  it("refuses a date no period covers", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k1", [simple(100n, { effectiveDate: "2031-01-05" })]));
    expect(codes(r)).toEqual(["PERIOD_NOT_FOUND"]);
  });

  it("posts to the adjustment period only when asked, on the year-end date", async () => {
    const { store, engine } = setup();
    const normal = posted(await engine.submit(post("k1", [simple(100n, { effectiveDate: "2026-12-31" })])));
    expect(store.journal(normal.journalIds[0]!)!.periodId).toBe(DEC);
    const adj = posted(await engine.submit(post("k2", [simple(100n, { effectiveDate: "2026-12-31", periodId: ADJ })])));
    expect(store.journal(adj.journalIds[0]!)!.periodId).toBe(ADJ);
    const wrong = await engine.submit(post("k3", [simple(100n, { effectiveDate: "2026-12-30", periodId: ADJ })]));
    expect(codes(wrong)).toEqual(["PERIOD_NOT_FOUND"]);
  });

  it("lets only the soft-close role post into a soft-closed period, and never AI (AI-4)", async () => {
    const { store, engine } = setup();
    store.setPeriodStatus(US, DEC, "soft_closed");
    expect(codes(await engine.submit(post("k1", [simple()], { principalId: CLERK })))).toEqual(["PERIOD_SOFT_CLOSED"]);
    expect(codes(await engine.submit(post("k2", [simple()], { principalId: BOT })))).toEqual(["PERIOD_SOFT_CLOSED"]);
    posted(await engine.submit(post("k3", [simple()], { principalId: MICHAEL })));
  });

  it("checks the general ledger's status as well as the journal's module", async () => {
    const { store, engine } = setup();
    store.setPeriodStatus(US, DEC, "open", "ap");
    store.setPeriodStatus(US, DEC, "closed", "gl");
    const r = await engine.submit(post("k1", [simple()], { module: "ap" }));
    expect(codes(r)).toEqual(["PERIOD_CLOSED"]);
  });

  it("refuses at commit if the period closes after validation", async () => {
    const { store, engine } = setup();
    const v = await engine.submit({ ...post("k1", [simple()]), mode: "validate" });
    expect(v.status).toBe("valid");
    store.setPeriodStatus(US, DEC, "closed");
    if (v.status !== "valid") return;
    const r = await engine.submit({ ...post("k1", [simple()]), token: v.token });
    expect(codes(r)).toContain("PERIOD_CLOSED");
  });
});

describe("dimensions (DIM-1, DIM-3, DIM-7)", () => {
  it("refuses a missing required dimension, and posts once it is given", async () => {
    const { store, engine } = setup();
    const missing = await engine.submit(post("k1", [journal([line(A.rent, 5000n), line(A.cash, -5000n)])]));
    expect(codes(missing)).toEqual(["DIMENSION_REQUIRED"]);
    // A refusal is not stored, so the same key can be sent again once fixed.
    const fixed = posted(await engine.submit(post("k1", [journal([line(A.rent, 5000n, { dimensions: { [DEPT]: OPS_DEPT } }), line(A.cash, -5000n)])])));
    const rentLine = store.journal(fixed.journalIds[0]!)!.lines[0]!;
    expect(store.dimensionSet(rentLine.dimensionSetId)).toEqual({ [DEPT]: OPS_DEPT });
  });

  it("refuses a barred dimension and an inactive value", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k1", [journal([
      line(A.usOnly, 100n, { dimensions: { [DEPT]: SALES_DEPT } }),
      line(A.supplies, 100n, { dimensions: { [DEPT]: OLD_DEPT } }),
      line(A.cash, -200n),
    ])]));
    expect(codes(r)).toEqual(["DIMENSION_NOT_ALLOWED", "DIMENSION_VALUE_INACTIVE"]);
  });

  it("gives the same combination the same dimension set ID", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [journal([
      line(A.rent, 100n, { dimensions: { [DEPT]: SALES_DEPT } }),
      line(A.rent, 200n, { dimensions: { [DEPT]: SALES_DEPT } }),
      line(A.cash, -300n),
    ])])));
    const [a, b, c] = store.journal(r.journalIds[0]!)!.lines;
    expect(a!.dimensionSetId).toBe(b!.dimensionSetId);
    expect(a!.dimensionSetId === c!.dimensionSetId).toBe(false);
  });

  it("reports a trial balance by dimension", async () => {
    const { store, engine } = setup();
    posted(await engine.submit(post("k1", [journal([
      line(A.rent, 700n, { dimensions: { [DEPT]: SALES_DEPT } }),
      line(A.rent, 300n, { dimensions: { [DEPT]: OPS_DEPT } }),
      line(A.cash, -1000n),
    ])])));
    expect(trialBalance(store, { dimensions: { [DEPT]: SALES_DEPT } })).toEqual([{ accountId: A.rent, debit: 700n, credit: 0n }]);
  });
});

describe("accounts (LED-3, LED-5, CLS-11)", () => {
  it("refuses parents, retired, locked, control and other-entity accounts", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k1", [journal([
      line(A.expenses, 100n),
      line(A.retired, 100n),
      line(A.locked, 100n),
      line(A.receivables, 100n),
      line(A.cash, -400n),
    ])]));
    expect(codes(r)).toEqual(["ACCOUNT_IS_PARENT", "ACCOUNT_INACTIVE", "ACCOUNT_LOCKED", "CONTROL_ACCOUNT"]);
    const uk = await engine.submit(post("k2", [journal([line(A.usOnly, 100n), line(A.cash, -100n)], { entityId: UK })]));
    expect(codes(uk)).toEqual(["ACCOUNT_NOT_ALLOWED_FOR_ENTITY"]);
  });

  it("refuses the wrong currency on a fixed-currency account", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k1", [journal([line(A.eurBank, 100n), line(A.cash, -100n)], { entityId: UK })]));
    expect(codes(r)).toEqual(["CURRENCY_NOT_ALLOWED"]);
  });

  it("needs a quantity, and no money, on a statistical account (REP-4)", async () => {
    const { store, engine } = setup();
    expect(codes(await engine.submit(post("k1", [journal([line(A.barrels, 0n)])])))).toEqual(["STATISTICAL_NEEDS_QUANTITY"]);
    const r = posted(await engine.submit(post("k2", [journal([line(A.barrels, 0n, { quantity: { value: 1250n, scale: 0, unit: "bbl" } })])])));
    expect(store.journal(r.journalIds[0]!)!.lines[0]!.unit).toBe("bbl");
  });
});

describe("currency (LED-9)", () => {
  it("converts a euro line in a sterling entity with exact integers", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [journal([
      line(A.software, 120000n, { currency: "EUR" }),
      line(A.eurBank, -120000n, { currency: "EUR" }),
    ], { entityId: UK })])));
    const [exp, bank] = store.journal(r.journalIds[0]!)!.lines;
    expect(exp!.functionalAmount).toBe(100200n); // EUR 1,200.00 × 0.8350 = GBP 1,002.00
    expect(exp!.functionalRate!.rate).toBe("0.8350");
    expect(exp!.reportingAmount).toBe(127188n);  // EUR 1,200.00 × 1.0599 = USD 1,271.88
    expect(bank!.functionalAmount).toBe(-100200n);
  });

  it("adds one rounding line for a residual within half a minor unit per line", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [journal([
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3333n, { currency: "EUR" }),
      line(A.software, 3334n, { currency: "EUR" }),
      line(A.eurBank, -10000n, { currency: "EUR" }),
    ], { entityId: UK, effectiveDate: "2026-12-15" })])));
    const lines = store.journal(r.journalIds[0]!)!.lines;
    expect(lines).toHaveLength(5);
    const rounding = lines[4]!;
    expect(rounding.engineLine).toBe("rounding");
    expect(rounding.accountId).toBe(A.rounding);
    expect(rounding.functionalAmount).toBe(1n);
    expect(rounding.reportingAmount).toBe(-1n);
    expect(checkInvariants(store)).toEqual([]);
  });

  it("refuses when a rate is missing", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k1", [journal([line(A.software, 100n, { currency: "EUR" }), line(A.cash, -100n, { currency: "EUR" })], { effectiveDate: "2026-11-30" })]));
    expect(codes(r)).toContain("RATE_MISSING");
  });

  it("refuses stated converted amounts on a standard journal", async () => {
    const { engine } = setup();
    const r = await engine.submit(post("k1", [journal([line(A.supplies, 100n, { functionalAmount: 90n }), line(A.cash, -100n, { functionalAmount: -90n })])]));
    expect(codes(r)).toEqual(["STATED_AMOUNT_NOT_ALLOWED", "STATED_AMOUNT_NOT_ALLOWED"]);
  });
});

describe("balancing dimensions (ENT-4, invariant 3)", () => {
  it("adds due-to and due-from lines so each fund balances (the design's rent example)", async () => {
    const { store, engine } = setup({ withFunds: true });
    const r = posted(await engine.submit(post("k1", [journal([
      line(A.supplies, 60000n, { dimensions: { [FUND]: OPERATING } }),
      line(A.supplies, 40000n, { dimensions: { [FUND]: GRANT } }),
      line(A.cash, -100000n, { dimensions: { [FUND]: OPERATING } }),
    ])])));
    const lines = store.journal(r.journalIds[0]!)!.lines;
    const engineLines = lines.filter((l) => l.engineLine === "balancing").map((l) => [l.accountId, l.dimensions[FUND], l.functionalAmount]);
    expect(engineLines).toEqual([[A.dueTo, GRANT, -40000n], [A.dueFrom, OPERATING, 40000n]]);
    expect(checkInvariants(store, store.dimensions())).toEqual([]);
    expect(trialBalance(store, { dimensions: { [FUND]: GRANT } })).toEqual([
      { accountId: A.supplies, debit: 40000n, credit: 0n },
      { accountId: A.dueTo, debit: 0n, credit: 40000n },
    ]);
  });

  it("requires a fund on every line", async () => {
    const { engine } = setup({ withFunds: true });
    const r = await engine.submit(post("k1", [simple()]));
    expect(codes(r)).toEqual(["DIMENSION_REQUIRED", "DIMENSION_REQUIRED"]);
  });
});

describe("idempotency (LED-12, invariant 9)", () => {
  it("returns the same result for the same key and content, and posts once", async () => {
    const { store, engine } = setup();
    const first = posted(await engine.submit(post("k1", [simple()])));
    const again = posted(await engine.submit(post("k1", [simple()])));
    expect(again.replay).toBe(true);
    expect(again.postingId).toBe(first.postingId);
    expect(store.allJournals()).toHaveLength(1);
  });

  it("refuses the same key with different content", async () => {
    const { engine } = setup();
    posted(await engine.submit(post("k1", [simple(100n)])));
    expect(codes(await engine.submit(post("k1", [simple(200n)])))).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });

  it("scopes caller keys to the principal and natural keys to the organization", async () => {
    const { store, engine } = setup();
    posted(await engine.submit(post("k1", [simple()], { principalId: MICHAEL })));
    posted(await engine.submit(post("k1", [simple()], { principalId: CLERK })));
    expect(store.allJournals()).toHaveLength(2);
    posted(await engine.submit(post("doc-9:v1:approved:1", [simple()], { principalId: MICHAEL, keyScope: "natural" })));
    const other = posted(await engine.submit(post("doc-9:v1:approved:1", [simple()], { principalId: MICHAEL, keyScope: "natural" })));
    expect(other.replay).toBe(true);
  });

  it("posts once when the same request races itself", async () => {
    const { store, engine } = setup();
    const results = await Promise.all(Array.from({ length: 25 }, () => engine.submit(post("race", [simple()]))));
    expect(results.every((r) => r.status === "posted")).toBe(true);
    expect(new Set(results.map((r) => (r.status === "posted" ? r.postingId : ""))).size).toBe(1);
    expect(store.allJournals()).toHaveLength(1);
  });

  it("posts exactly the validated snapshot by token, or refuses it as stale", async () => {
    const { store, engine } = setup();
    const v = await engine.submit({ ...post("k1", [simple()]), mode: "validate" });
    if (v.status !== "valid") throw new Error("expected valid");
    store.updateAccount(A.supplies, { name: "Office supplies and postage" });
    const stale = await engine.submit({ ...post("k1", [simple()]), token: v.token });
    expect(codes(stale)).toEqual(["SNAPSHOT_STALE"]);
    const v2 = await engine.submit({ ...post("k1", [simple()]), mode: "validate" });
    if (v2.status !== "valid") throw new Error("expected valid");
    posted(await engine.submit({ ...post("k1", [simple()]), token: v2.token }));
  });
});

describe("reversal instead of edit (LED-2, invariant 4)", () => {
  it("can't change a posted journal in place", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [simple()])));
    const j = store.journal(r.journalIds[0]!)!;
    expect(() => { (j as { effectiveDate: string }).effectiveDate = "2026-12-04"; }).toThrow();
    expect(() => { (j.lines[0] as { txAmount: bigint }).txAmount = 1n; }).toThrow();
  });

  it("reverses with a linked journal, and only once", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [simple(2500n)])));
    const originalId = r.journalIds[0]!;
    const rev = posted(await engine.reverse({ journalId: originalId, key: "rev-1", principalId: MICHAEL }));
    const reversal = store.journal(rev.journalIds[0]!)!;
    expect(reversal.type).toBe("reversal");
    expect(reversal.reversesJournalId).toBe(originalId);
    expect(reversal.lines.map((l) => l.functionalAmount)).toEqual([-2500n, 2500n]);
    expect(trialBalance(store)).toEqual([]);
    expect(codes(await engine.reverse({ journalId: originalId, key: "rev-2", principalId: MICHAEL }))).toEqual(["JOURNAL_ALREADY_REVERSED"]);
    expect(checkInvariants(store)).toEqual([]);
  });

  it("reverses a foreign-currency journal at its original amounts, not today's rate", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [journal([line(A.software, 120000n, { currency: "EUR" }), line(A.eurBank, -120000n, { currency: "EUR" })], { entityId: UK })])));
    const rev = posted(await engine.reverse({ journalId: r.journalIds[0]!, key: "rev", principalId: MICHAEL, effectiveDate: "2026-12-20" }));
    expect(store.journal(rev.journalIds[0]!)!.lines[0]!.functionalAmount).toBe(-100200n);
  });

  it("corrects with a reversal and a replacement in one commit (the design's recoding example)", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [simple(24000n)])));
    const fix = posted(await engine.correct({
      journalId: r.journalIds[0]!, key: "fix-1", principalId: MICHAEL,
      replacement: journal([line(A.software, 24000n), line(A.cash, -24000n)]),
    }));
    expect(fix.journalIds).toHaveLength(2);
    const [rev, rep] = fix.journalIds.map((id) => store.journal(id)!);
    expect(rev!.correctionId).toBe(rep!.correctionId);
    expect(rev!.postingGroupId).toBe(rep!.postingGroupId);
    expect(trialBalance(store)).toEqual([
      { accountId: A.cash, debit: 0n, credit: 24000n },
      { accountId: A.software, debit: 24000n, credit: 0n },
    ]);
  });

  it("can't reverse into a closed period", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [simple()])));
    store.setPeriodStatus(US, DEC, "closed");
    expect(codes(await engine.reverse({ journalId: r.journalIds[0]!, key: "rev", principalId: MICHAEL }))).toEqual(["PERIOD_CLOSED"]);
  });
});

describe("hash chain (LED-2, invariant 5)", () => {
  it("chains every journal per entity with gapless numbers", async () => {
    const { store, engine } = setup();
    for (let i = 0; i < 5; i++) posted(await engine.submit(post(`us-${i}`, [simple(BigInt(100 + i))])));
    for (let i = 0; i < 3; i++) posted(await engine.submit(post(`uk-${i}`, [simple(BigInt(100 + i), { entityId: UK })])));
    const all = store.allJournals();
    expect(all.filter((j) => j.entityId === US).map((j) => j.sequenceNo)).toEqual([1, 2, 3, 4, 5]);
    expect(all.filter((j) => j.entityId === UK).map((j) => j.sequenceNo)).toEqual([1, 2, 3]);
    expect(verifyChains(all, store.chainHeads())).toEqual({ ok: true, journalsChecked: 8, problems: [] });
  });

  it("detects an amount changed behind the engine's back", async () => {
    const { store, engine } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(posted(await engine.submit(post(`k${i}`, [simple()]))).journalIds[0]!);
    store.tamperForTest(ids[1]!, (j) => ({ ...j, lines: j.lines.map((l, i) => ({ ...l, functionalAmount: i === 0 ? 1n : -1n })) }));
    const v = verifyChains(store.allJournals(), store.chainHeads());
    expect(v.ok).toBe(false);
    expect(v.problems).toEqual([{ entityId: US, sequenceNo: 2, problem: "content does not match its hash" }]);
  });

  it("detects a journal whose hash was recomputed to hide an edit", async () => {
    const { store, engine } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(posted(await engine.submit(post(`k${i}`, [simple()]))).journalIds[0]!);
    const { journalHash } = await import("../src");
    store.tamperForTest(ids[1]!, (j) => {
      const edited = { ...j, effectiveDate: "2026-12-04" };
      const { hash: _h, ...rest } = edited;
      return { ...edited, hash: journalHash(rest) };
    });
    const v = verifyChains(store.allJournals(), store.chainHeads());
    expect(v.problems).toEqual([{ entityId: US, sequenceNo: 3, problem: "does not link to the previous journal" }]);
  });

  it("keeps free text off the line: only a salted digest is hashed", async () => {
    const { store, engine } = setup();
    const r = posted(await engine.submit(post("k1", [simple(100n, { description: "Paper for the printer" })])));
    const j = store.journal(r.journalIds[0]!)!;
    expect(j.descriptionDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(store.text(j.descriptionDigest!)!.body).toBe("Paper for the printer");
    expect(JSON.stringify(j, (_, v) => (typeof v === "bigint" ? String(v) : v)).includes("printer")).toBe(false);
  });
});

describe("AI agents propose; people approve (AI-1, AI-4, AI-6, CTL-4)", () => {
  it("stores an agent's posting as a proposal, which a different person releases", async () => {
    const { store, engine } = setup();
    const p = await engine.submit(post("ai-1", [simple()], { principalId: BOT }));
    expect(p.status).toBe("proposed");
    if (p.status !== "proposed") return;
    expect(store.allJournals()).toHaveLength(0);

    expect(codes(await engine.approve(p.proposalId, BOT))).toEqual(["AI_PROPOSE_ONLY"]);
    expect(codes(await engine.approve(p.proposalId, MICHAEL))).toEqual(["SELF_APPROVAL"]); // the agent's owner
    const released = posted(await engine.approve(p.proposalId, CONTROLLER));
    const j = store.journal(released.journalIds[0]!)!;
    expect(j.postedBy).toBe(BOT);
    expect(j.approvedBy).toEqual([CONTROLLER]);
    expect(codes(await engine.approve(p.proposalId, CONTROLLER))).toEqual(["PROPOSAL_NOT_WAITING"]);
  });

  it("returns a proposal whose snapshot changed before release", async () => {
    const { store, engine } = setup();
    const p = await engine.submit(post("ai-1", [simple()], { principalId: BOT }));
    if (p.status !== "proposed") throw new Error("expected proposed");
    store.updateAccount(A.supplies, { name: "Renamed" });
    expect(codes(await engine.approve(p.proposalId, CONTROLLER))).toEqual(["SNAPSHOT_STALE"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("replays a proposal for the same key", async () => {
    const { engine } = setup();
    const a = await engine.submit(post("ai-1", [simple()], { principalId: BOT }));
    const b = await engine.submit(post("ai-1", [simple()], { principalId: BOT }));
    expect(b.status).toBe("proposed");
    if (a.status === "proposed" && b.status === "proposed") {
      expect(b.proposalId).toBe(a.proposalId);
      expect(b.replay).toBe(true);
    }
  });
});

describe("books as layers (CLS-8)", () => {
  it("keeps a tax adjustment in its own layer, read by the tax book only", async () => {
    const { store, engine } = setup();
    posted(await engine.submit(post("k1", [simple(1000n)])));
    posted(await engine.submit(post("k2", [simple(250n, { layerId: TAXADJ })])));
    const gaap = store.book("book-gaap")!.layerIds;
    const tax = store.book("book-tax")!.layerIds;
    expect(trialBalance(store, { layerIds: gaap })[0]).toEqual({ accountId: A.supplies, debit: 1000n, credit: 0n });
    expect(trialBalance(store, { layerIds: tax })[0]).toEqual({ accountId: A.supplies, debit: 1250n, credit: 0n });
  });
});
