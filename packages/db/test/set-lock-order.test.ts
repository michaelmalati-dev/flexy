// Two postings in one organization can't deadlock over dimension sets (#87;
// LED-14, LED-12). Postings to different entities hold different chain
// locks, so they run side by side. Each inserts the dimension-set rows its
// lines use. If one takes set X then Y and the other Y then X, each waits
// for the other's uncommitted row and Postgres aborts one with 40P01.

import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, verifyChains, type PostingResult } from "@flexy/ledger";
import { PgLedgerStore, type SqlClient, type SqlPool } from "../src";
import { PostingEngine } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

/**
 * A pool that holds each transaction just after its first dimension-set
 * insert until `parties` transactions have got that far (or a moment has
 * passed), so the overlap is forced rather than hoped for.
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
            await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 1500))]);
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
      expect(verifyChains(reader.allJournals()).ok).toBe(true);
    });

    it("one posting whose journals name the sets in opposite orders still races cleanly with another", async () => {
      const o = await newOrg(db.pool);
      const engine = new PostingEngine(new PgLedgerStore(meetAfterFirstSetInsert(db.pool, 2), o.orgId));
      // Several rounds, each with two brand-new sets: new department values each time.
      for (let round = 0; round < 3; round++) {
        const a = crypto.randomUUID();
        const b = crypto.randomUUID();
        for (const [id, code] of [[a, `A${round}`], [b, `B${round}`]] as const) {
          const r = await o.commands.execute({
            key: `value-${code}`, principalId: o.ids.michael!,
            command: { type: "dimensionValue.create", value: { id, dimensionId: o.ids.dept!, code, name: code, activeFrom: "1900-01-01", acceptsPostings: true } },
          });
          expect(r.status).toBe("done");
        }
        const results = await Promise.allSettled([
          post(engine, o, `us-${round}`, o.ids.us!, [a, b]),
          post(engine, o, `uk-${round}`, o.ids.uk!, [b, a]),
        ]);
        expect(results.map((r) => (r.status === "fulfilled" ? r.value.status : String(r.reason)))).toEqual(["posted", "posted"]);
      }
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });
  });
}
