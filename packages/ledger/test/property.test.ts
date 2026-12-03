// Property tests: random input, invariants that must always hold.
// A seeded generator keeps failures reproducible: rerun with the printed seed.
// (fast-check can replace this helper later; the properties stay the same.)

import { describe, expect, it } from "vitest";
import { canonicalJson, checkInvariants, trialBalance, type DraftLine } from "../src";
import { A, DEPT, OPS_DEPT, SALES_DEPT, UK, US, journal, line, post, setup } from "./fixtures";

function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
    bigint: (max: number) => BigInt(1 + Math.floor(next() * max)),
  };
}

const DEBIT_ACCOUNTS = [A.supplies, A.software, A.equity, A.sales, A.cash];

/** A random balanced journal: n debit/credit lines plus one line that balances them. */
function randomLines(r: ReturnType<typeof rng>, currency?: string): DraftLine[] {
  const n = r.int(1, 6);
  const lines: DraftLine[] = [];
  for (let i = 0; i < n; i++) {
    const amount = r.bigint(5_000_000) * (r.int(0, 1) === 0 ? 1n : -1n);
    const accountId = r.pick([...DEBIT_ACCOUNTS, A.rent]);
    const dimensions = accountId === A.rent || r.int(0, 2) === 0 ? { [DEPT]: r.pick([SALES_DEPT, OPS_DEPT]) } : undefined;
    lines.push(line(accountId, amount, { currency, dimensions }));
  }
  const total = lines.reduce((s, l) => s + l.amount, 0n);
  lines.push(line(A.cash, -total, { currency }));
  return lines;
}

for (const seed of [1, 42, 2026, 31337]) {
  describe(`random postings (seed ${seed})`, () => {
    it("every posted journal balances, the chain verifies, the cache agrees, and nothing posted changes", async () => {
      const r = rng(seed);
      const { store, engine } = setup();
      const frozen = new Map<string, string>();
      const usedKeys: string[] = [];
      let postedCount = 0;

      for (let i = 0; i < 150; i++) {
        const roll = r.int(0, 9);
        const all = store.allJournals();
        if (roll === 0 && all.length > 0) {
          // Reverse something; a second reversal of the same journal must be refused.
          const target = r.pick(all);
          const res = await engine.reverse({ journalId: target.id, key: `rev-${i}`, principalId: "p-michael" });
          if (store.isReversed(target.id) && res.status === "refused") {
            expect(res.errors.map((e) => e.code)).toContain("JOURNAL_ALREADY_REVERSED");
          }
        } else if (roll === 1) {
          // An unbalanced journal is always refused and writes nothing.
          const lines = randomLines(r);
          lines[0] = { ...lines[0]!, amount: lines[0]!.amount + r.bigint(1000) };
          const before = store.allJournals().length;
          const res = await engine.submit(post(`bad-${i}`, [journal(lines)]));
          expect(res.status).toBe("refused");
          expect(store.allJournals().length).toBe(before);
        } else if (roll === 2) {
          // Foreign currency in the sterling entity, with rounding as needed.
          const lines = randomLines(r, "EUR").map((l) => (l.accountId === A.cash ? { ...l, accountId: A.eurBank } : l));
          const res = await engine.submit(post(`eur-${i}`, [journal(lines, { entityId: UK, effectiveDate: "2026-12-15" })]));
          expect(res.status).toBe("posted");
        } else {
          const entityId = r.pick([US, UK]);
          const res = await engine.submit(post(`k-${i}`, [journal(randomLines(r), { entityId, effectiveDate: `2026-12-${String(r.int(1, 31)).padStart(2, "0")}` })]));
          expect(res.status).toBe("posted");
          usedKeys.push(`k-${i}`);
        }

        // Reusing any earlier key, with any content, never posts again.
        if (i % 25 === 24 && usedKeys.length > 0) {
          const count = store.allJournals().length;
          const res = await engine.submit(post(r.pick(usedKeys), [journal([line(A.supplies, 1n), line(A.cash, -1n)])]));
          expect(res.status).toBe("refused");
          expect(store.allJournals().length).toBe(count);
        }

        for (const j of store.allJournals()) {
          const text = canonicalJson(j);
          const seen = frozen.get(j.id);
          if (seen !== undefined) expect(text).toBe(seen);
          else frozen.set(j.id, text);
        }
        postedCount = store.allJournals().length;
      }

      expect(postedCount).toBeGreaterThan(100);
      expect(checkInvariants(store)).toEqual([]);
      for (const entityId of [US, UK]) {
        const tb = trialBalance(store, { entityIds: [entityId] });
        const debits = tb.reduce((s, row) => s + row.debit, 0n);
        const credits = tb.reduce((s, row) => s + row.credit, 0n);
        expect(debits).toBe(credits);
      }
    });
  });
}

describe("concurrent postings", () => {
  it("keep each entity's sequence gapless and its chain intact", async () => {
    const r = rng(7);
    const { store, engine } = setup();
    await Promise.all(Array.from({ length: 60 }, (_, i) =>
      engine.submit(post(`c-${i}`, [journal(randomLines(r), { entityId: i % 2 === 0 ? US : UK })]))));
    expect(store.allJournals()).toHaveLength(60);
    expect(store.allJournals().filter((j) => j.entityId === US).map((j) => j.sequenceNo).sort((a, b) => a - b))
      .toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(checkInvariants(store)).toEqual([]);
  });

  it("a period closed while postings are queued receives none of the later ones", async () => {
    const { store, engine } = setup();
    const before = engine.submit(post("a", [journal([line(A.supplies, 100n), line(A.cash, -100n)])]));
    const v = await engine.submit({ ...post("b", [journal([line(A.supplies, 100n), line(A.cash, -100n)])]), mode: "validate" });
    await before;
    store.setPeriodStatus(US, "cal:2026:12", "closed");
    if (v.status !== "valid") throw new Error("expected valid");
    const after = await engine.submit({ ...post("b", [journal([line(A.supplies, 100n), line(A.cash, -100n)])]), token: v.token });
    expect(after.status).toBe("refused");
    expect(store.allJournals()).toHaveLength(1);
  });
});
