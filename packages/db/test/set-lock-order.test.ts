// Two postings in one organization can't deadlock over dimension sets (#87;
// LED-14, LED-12). Postings to different entities hold different chain
// locks, so they run side by side. Each inserts the dimension-set rows its
// lines use. If one takes set X then Y and the other Y then X, each waits
// for the other's uncommitted row and Postgres aborts one with 40P01.

import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { checkInvariants, dimensionSetId, PostingEngine, verifyChains, type PostingResult } from "@flexy/ledger";
import { PgLedgerStore, type SqlClient, type SqlPool } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

/** How long a transaction waits at the gate for the others before going on alone. */
const GATE_MS = 1500;

/**
 * A pool that holds each transaction just after its first dimension-set
 * insert until `parties` transactions have got that far (or GATE_MS has
 * passed), so the overlap is forced rather than hoped for. The gate opens
 * once and stays open: build a new pool for each overlap to force.
 */
function meetAfterFirstSetInsert(pool: SqlPool, parties: number): SqlPool {
  let arrived = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  return {
    query: (text, values) => pool.query(text, values),
    connect: async () => {
      const c = await pool.connect();
      let seen = false;
      const client: SqlClient & { release(err?: unknown): void } = {
        query: async (text, values) => {
          const result = await c.query(text, values);
          if (!seen && text.startsWith("insert into dimension_set (")) {
            seen = true;
            arrived += 1;
            if (arrived >= parties) open();
            await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, GATE_MS))]);
          }
          return result;
        },
        release: (e) => c.release(e),
      };
      return client;
    },
  };
}

/** A posting whose lines use the department values in the given order. */
function post(engine: PostingEngine, o: Org, key: string, entityId: string, values: string[]): Promise<PostingResult> {
  return engine.submit({
    mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" },
    journals: [{
      entityId, effectiveDate: "2026-12-03",
      lines: [
        ...values.map((v) => ({ accountId: o.ids.rent!, amount: 500n, dimensions: { [o.ids.dept!]: v } })),
        { accountId: o.ids.cash!, amount: BigInt(-500 * values.length) },
      ],
    }],
  });
}

/**
 * A posting of several journals in one entity. Each journal is a pair of
 * department values: rent on the first, cash on the second. Every line names
 * a value, so no line uses the empty set.
 */
function postJournals(engine: PostingEngine, o: Org, key: string, entityId: string, journals: [string, string][]): Promise<PostingResult> {
  return engine.submit({
    mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" },
    journals: journals.map(([debit, credit]) => ({
      entityId, effectiveDate: "2026-12-03",
      lines: [
        { accountId: o.ids.rent!, amount: 500n, dimensions: { [o.ids.dept!]: debit } },
        { accountId: o.ids.cash!, amount: -500n, dimensions: { [o.ids.dept!]: credit } },
      ],
    })),
  });
}

/** Makes `count` new department values, so the sets that use them are new too. */
async function newValues(o: Org, prefix: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const id = randomUUID();
    const code = `${prefix}${n}`;
    const r = await o.commands.execute({
      key: `value-${code}`, principalId: o.ids.michael!,
      command: { type: "dimensionValue.create", value: { id, dimensionId: o.ids.dept!, code, name: code, activeFrom: "1900-01-01", acceptsPostings: true } },
    });
    expect(r.status).toBe("done");
    ids.push(id);
  }
  return ids;
}

if (!DATABASE_URL) {
  describe("Dimension-set lock order", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Dimension-set lock order", () => {
    it("two entities creating the same two new sets in opposite orders both post", async () => {
      const o = await newOrg(db.pool);
      // The empty set exists already, so only the two department sets are new.
      expect((await o.engine.submit({
        mode: "post", key: "warm-up", principalId: o.ids.michael!, source: { type: "manual_journal" },
        journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount: 100n }, { accountId: o.ids.cash!, amount: -100n }] }],
      })).status).toBe("posted");

      const engine = new PostingEngine(new PgLedgerStore(meetAfterFirstSetInsert(db.pool, 2), o.orgId));
      const results = await Promise.allSettled([
        post(engine, o, "us", o.ids.us!, [o.ids.sales!, o.ids.ops!]),
        post(engine, o, "uk", o.ids.uk!, [o.ids.ops!, o.ids.sales!]),
      ]);
      // Neither is thrown out with "deadlock detected"; both post.
      expect(results.map((r) => (r.status === "fulfilled" ? r.value.status : String(r.reason)))).toEqual(["posted", "posted"]);

      const reader = await o.store.reader();
      expect(reader.allJournals().length).toBe(3);
      expect(checkInvariants(reader)).toEqual([]);
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
    });

    // Slower than vitest's 5 s default by design. With the fix, the second
    // posting waits on the first's uncommitted set row, so it can't reach the
    // gate, and the first goes on only when its gate times out: up to GATE_MS
    // a round. Nothing hangs: every gate wait ends after GATE_MS. The timeout
    // is those waits plus 10 s for the organization's setup and the postings.
    const rounds = 3;
    it("round after round of brand-new sets, taken in opposite orders, all post", async () => {
      const o = await newOrg(db.pool);
      // Each round makes two new department values, so both sets are new every time.
      for (let round = 0; round < rounds; round++) {
        const [a, b] = (await newValues(o, `R${round}`, 2)) as [string, string];
        // A new gate every round. A gate stays open once both have passed it,
        // so one shared gate would force only the first round.
        const engine = new PostingEngine(new PgLedgerStore(meetAfterFirstSetInsert(db.pool, 2), o.orgId));
        const results = await Promise.allSettled([
          post(engine, o, `us-${round}`, o.ids.us!, [a, b]),
          post(engine, o, `uk-${round}`, o.ids.uk!, [b, a]),
        ]);
        expect(results.map((r) => (r.status === "fulfilled" ? r.value.status : String(r.reason)))).toEqual(["posted", "posted"]);
      }
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    }, rounds * GATE_MS + 10_000);

    it("two journals per posting whose sets interleave, taken in opposite orders, both post", async () => {
      // The order must hold across the whole posting, not journal by journal.
      // Sorted one journal at a time, US writes s1, s3, then s2, s4, and UK
      // writes s2, s4, then s1, s3: each takes its first set and waits for the
      // other's. Sorted across the posting, both write s1, s2, s3, s4.
      const o = await newOrg(db.pool);
      const setOf = (value: string) => dimensionSetId({ [o.ids.dept!]: value });
      // Four values whose sets sort s1 < s2 < s3 < s4, the order the store writes them in.
      const [s1, s2, s3, s4] = (await newValues(o, "S", 4)).sort((x, y) => (setOf(x) < setOf(y) ? -1 : 1)) as [string, string, string, string];

      const engine = new PostingEngine(new PgLedgerStore(meetAfterFirstSetInsert(db.pool, 2), o.orgId));
      const results = await Promise.allSettled([
        // US: journal A on s1 and s3, journal B on s2 and s4.
        postJournals(engine, o, "us", o.ids.us!, [[s1, s3], [s2, s4]]),
        // UK: the same lines in the opposite order: journal A on s4 and s2, journal B on s3 and s1.
        postJournals(engine, o, "uk", o.ids.uk!, [[s4, s2], [s3, s1]]),
      ]);
      expect(results.map((r) => (r.status === "fulfilled" ? r.value.status : String(r.reason)))).toEqual(["posted", "posted"]);

      const reader = await o.store.reader();
      expect(reader.allJournals().length).toBe(4);
      expect(checkInvariants(reader)).toEqual([]);
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
    });
  });
}
