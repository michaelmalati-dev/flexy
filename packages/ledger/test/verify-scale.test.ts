// The verifier's work grows with the number of rows, not with its square
// (review of #106; LED-2: "a report recomputes the chain on demand"). Each
// test times the verifier against the hashing it can't avoid, three times
// each, alternating, and compares the fastest of each. Steady load slows both
// alike, and one slow run of either, such as another test file starting on
// the runner, can't decide the result. The fixed code takes about as long as
// the hashing; quadratic code took over 25 times as long at this size. The
// timeouts give a slow runner time to build the chains and, if the code ever
// turns quadratic again, to time it three times and fail on the assertion.
// They aren't what the tests check.

import { describe, expect, it } from "vitest";
import {
  ZERO_HASH, auditHash, dimensionSetId, journalHash, verifyAuditChains, verifyChains,
  type AuditEntry, type ChainVerification, type PostedJournal, type PostedLine,
} from "../src";

const N = 40_000;

function timed(work: () => void): number {
  const start = performance.now();
  work();
  return performance.now() - start;
}

/** The fastest of three alternating runs of each. */
function fastestOfThree(baseline: () => void, work: () => void): { baseline: number; work: number } {
  let fastest = { baseline: Infinity, work: Infinity };
  for (let i = 0; i < 3; i++) fastest = { baseline: Math.min(fastest.baseline, timed(baseline)), work: Math.min(fastest.work, timed(work)) };
  return fastest;
}

// The verifier recomputes each line's set ID from its dimensions (#116), so the fixture carries the real one.
const EMPTY_SET = dimensionSetId({});

const line = (lineNo: number, amount: bigint): PostedLine => ({
  id: `line-${lineNo}`, lineNo, accountId: lineNo === 1 ? "acct-supplies" : "acct-cash", dimensionSetId: EMPTY_SET, dimensions: {},
  txCurrency: "USD", txScale: 2, txAmount: amount, functionalScale: 2, functionalAmount: amount, reportingScale: 2, reportingAmount: amount,
  taxCode: "OUT_OF_SCOPE",
});

/** One entity's chain of n journals, each linked to the one before and hashed. */
function journalChain(n: number): PostedJournal[] {
  const out: PostedJournal[] = [];
  let prev = ZERO_HASH;
  for (let i = 1; i <= n; i++) {
    const unhashed: Omit<PostedJournal, "hash"> = {
      id: `journal-${i}`, postingId: `posting-${i}`, entityId: "entity-us", layerId: "layer-base", sequenceNo: i,
      effectiveDate: "2026-12-03", periodId: "period-dec", recordedAt: "2026-12-03T19:00:00.000Z", type: "standard", module: "gl",
      source: { type: "manual_journal" }, postedBy: "p-michael", approvedBy: [], functionalCurrency: "USD", reportingCurrency: "USD",
      hashVersion: 1, prevHash: prev, lines: [line(1, 100n), line(2, -100n)],
    };
    prev = journalHash(unhashed);
    out.push({ ...unhashed, hash: prev });
  }
  return out;
}

/** The organization's audit chain of n entries. */
function auditChain(n: number): AuditEntry[] {
  const out: AuditEntry[] = [];
  let prev = ZERO_HASH;
  for (let i = 1; i <= n; i++) {
    const unhashed: Omit<AuditEntry, "hash"> = {
      id: `audit-${i}`, sequenceNo: i, principalId: "p-michael", command: "taxCode.create", targetType: "taxCode", targetId: `T${i}`,
      newValue: { code: `T${i}` }, recordedAt: "2026-12-03T19:00:00.000Z", keyScope: "caller", key: `k-${i}`, requestHash: "0".repeat(64),
      hashVersion: 1, prevHash: prev,
    };
    prev = auditHash(unhashed);
    out.push({ ...unhashed, hash: prev });
  }
  return out;
}

describe("verifying a long chain (review of #106, LED-2)", () => {
  it(`verifies one entity's chain of ${N.toLocaleString("en-US")} journals in about the time it takes to hash them`, () => {
    const journals = journalChain(N);
    const heads = [{ entityId: "entity-us", sequenceNo: N, hash: journals.at(-1)!.hash }];
    let result: ChainVerification | undefined;
    const fastest = fastestOfThree(
      () => { for (const { hash: _h, ...rest } of journals) journalHash(rest); },
      () => { result = verifyChains(journals, heads); });
    expect(result).toEqual({ ok: true, journalsChecked: N, problems: [] });
    expect(fastest.work).toBeLessThan(5 * fastest.baseline + 1000);
  }, 180_000);

  it(`verifies an audit chain of ${N.toLocaleString("en-US")} entries in about the time it takes to hash them`, () => {
    const entries = auditChain(N);
    const heads = [{ sequenceNo: N, hash: entries.at(-1)!.hash }];
    let result: ChainVerification | undefined;
    const fastest = fastestOfThree(
      () => { for (const { hash: _h, ...rest } of entries) auditHash(rest); },
      () => { result = verifyAuditChains(entries, heads); });
    expect(result).toEqual({ ok: true, journalsChecked: N, problems: [] });
    expect(fastest.work).toBeLessThan(5 * fastest.baseline + 1000);
  }, 180_000);
});
