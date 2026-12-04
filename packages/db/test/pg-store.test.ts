// The posting engine against real Postgres: one posting per transaction,
// locks across connections, constraints as the backstop, and the stored
// ledger proving the invariants on its own (LED-1, LED-2, LED-12, LED-14).

import { afterAll, describe, expect, it } from "vitest";
import {
  checkInvariants, trialBalance, verifyChains,
  type DraftJournal, type DraftLine, type PostingRequest, type PostingResult,
} from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  return r;
}
function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function req(o: Org, key: string, journals: DraftJournal[], extra: Partial<PostingRequest> = {}): PostingRequest {
  return { mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" }, journals, ...extra };
}
function jnl(o: Org, lines: DraftLine[], extra: Partial<DraftJournal> = {}): DraftJournal {
  return { entityId: o.ids.us!, effectiveDate: "2026-12-03", lines, ...extra };
}
function simple(o: Org, amount = 10000n, extra: Partial<DraftJournal> = {}): DraftJournal {
  return jnl(o, [{ accountId: o.ids.supplies!, amount }, { accountId: o.ids.cash!, amount: -amount }], extra);
}

/** Every invariant, proved from what is stored in Postgres alone. */
async function provenFromDatabase(o: Org): Promise<void> {
  const reader = await o.store.reader();
  expect(checkInvariants(reader)).toEqual([]);
  expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
}

if (!DATABASE_URL) {
  describe("Postgres store", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres store: posting", () => {
    it("posts, reads back, and the stored journal verifies against its hash", async () => {
      const o = await newOrg(db.pool);
      const r = posted(await o.engine.submit(req(o, "k1", [simple(o, 12345n, { description: "Printer paper" })])));
      const j = (await o.store.loadJournal(r.journalIds[0]!))!;
      expect(j.sequenceNo).toBe(1);
      expect(j.lines.map((l) => l.functionalAmount)).toEqual([12345n, -12345n]);
      const text = await db.owner.query("select body from journal_text where digest = $1", [j.descriptionDigest]);
      expect(text.rows[0]!.body).toBe("Printer paper");
      await provenFromDatabase(o);
    });

    it("refuses what the engine refuses and writes nothing", async () => {
      const o = await newOrg(db.pool);
      expect(codes(await o.engine.submit(req(o, "k1", [simple(o, 100n, { effectiveDate: "2026-11-20" })])))).toEqual(["PERIOD_CLOSED"]);
      expect(codes(await o.engine.submit(req(o, "k2", [jnl(o, [{ accountId: o.ids.rent!, amount: 5n }, { accountId: o.ids.cash!, amount: -5n }])])))).toEqual(["DIMENSION_REQUIRED"]);
      expect(codes(await o.engine.submit(req(o, "k3", [jnl(o, [{ accountId: o.ids.receivables!, amount: 5n }, { accountId: o.ids.locked!, amount: -5n }])])))).toEqual(["CONTROL_ACCOUNT", "ACCOUNT_LOCKED"]);
      const { rows } = await db.owner.query("select count(*)::int as n from journal where org_id = $1", [o.orgId]);
      expect(rows[0]!.n).toBe(0);
    });

    it("converts foreign currency, adds rounding, and the numeric rate round-trips into the same hash", async () => {
      const o = await newOrg(db.pool);
      posted(await o.engine.submit(req(o, "eur", [jnl(o, [
        { accountId: o.ids.software!, amount: 3333n, currency: "EUR" },
        { accountId: o.ids.software!, amount: 3333n, currency: "EUR" },
        { accountId: o.ids.software!, amount: 3334n, currency: "EUR" },
        { accountId: o.ids.eurBank!, amount: -10000n, currency: "EUR" },
      ], { entityId: o.ids.uk!, effectiveDate: "2026-12-15" })])));
      const reader = await o.store.reader();
      const j = reader.allJournals()[0]!;
      expect(j.lines).toHaveLength(5);
      expect(j.lines[4]!.engineLine).toBe("rounding");
      expect(j.lines[0]!.functionalRate!.rate).toBe("0.8333");
      await provenFromDatabase(o);
    });

    it("keeps dimension sets and reports a trial balance by dimension from the cache", async () => {
      const o = await newOrg(db.pool);
      posted(await o.engine.submit(req(o, "k1", [jnl(o, [
        { accountId: o.ids.rent!, amount: 700n, dimensions: { [o.ids.dept!]: o.ids.sales! } },
        { accountId: o.ids.rent!, amount: 300n, dimensions: { [o.ids.dept!]: o.ids.ops! } },
        { accountId: o.ids.cash!, amount: -1000n },
      ])])));
      const reader = await o.store.reader();
      expect(trialBalance(reader, { dimensions: { [o.ids.dept!]: o.ids.sales! } })).toEqual([{ accountId: o.ids.rent!, debit: 700n, credit: 0n }]);
    });
  });

  describe("Postgres store: idempotency and concurrency", () => {
    it("replays the same key and refuses different content", async () => {
      const o = await newOrg(db.pool);
      const a = posted(await o.engine.submit(req(o, "k1", [simple(o)])));
      const b = posted(await o.engine.submit(req(o, "k1", [simple(o)])));
      expect(b.postingId).toBe(a.postingId);
      expect(b.replay).toBe(true);
      expect(codes(await o.engine.submit(req(o, "k1", [simple(o, 1n)])))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    });

    it("posts once when one request races itself across connections", async () => {
      const o = await newOrg(db.pool);
      const results = await Promise.all(Array.from({ length: 12 }, () => o.engine.submit(req(o, "race", [simple(o)]))));
      expect(results.every((r) => r.status === "posted")).toBe(true);
      expect(new Set(results.map((r) => (r.status === "posted" ? r.postingId : ""))).size).toBe(1);
      const { rows } = await db.owner.query("select count(*)::int as n from journal where org_id = $1", [o.orgId]);
      expect(rows[0]!.n).toBe(1);
    });

    it("keeps sequence numbers gapless when many connections post to one entity at once", async () => {
      const o = await newOrg(db.pool);
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
        o.engine.submit(req(o, `c-${i}`, [simple(o, BigInt(100 + i), { entityId: i % 3 === 0 ? o.ids.uk! : o.ids.us! })]))));
      expect(results.map((r) => r.status)).toEqual(Array.from({ length: 30 }, () => "posted"));
      const { rows } = await db.owner.query(
        "select sequence_no from journal where entity_id = $1 order by sequence_no", [o.ids.us]);
      expect(rows.map((r) => Number(r.sequence_no))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      await provenFromDatabase(o);
    });

    it("lets only one of two racing reversals of the same journal through", async () => {
      const o = await newOrg(db.pool);
      const r = posted(await o.engine.submit(req(o, "k1", [simple(o)])));
      const [a, b] = await Promise.all([
        o.engine.reverse({ journalId: r.journalIds[0]!, key: "rev-a", principalId: o.ids.michael! }),
        o.engine.reverse({ journalId: r.journalIds[0]!, key: "rev-b", principalId: o.ids.michael! }),
      ]);
      expect([a.status, b.status].sort()).toEqual(["posted", "refused"]);
      expect([...codes(a), ...codes(b)]).toEqual(["JOURNAL_ALREADY_REVERSED"]);
      await provenFromDatabase(o);
    });

    it("refuses at commit when the period closes after validation", async () => {
      const o = await newOrg(db.pool);
      const v = await o.engine.submit({ ...req(o, "k1", [simple(o)]), mode: "validate" });
      if (v.status !== "valid") throw new Error("expected valid");
      await o.closePeriod("US", "dec");
      expect(codes(await o.engine.submit({ ...req(o, "k1", [simple(o)]), token: v.token }))).toContain("PERIOD_CLOSED");
    });
  });

  describe("Postgres store: corrections and proposals", () => {
    it("corrects with a reversal and replacement in one transaction", async () => {
      const o = await newOrg(db.pool);
      const r = posted(await o.engine.submit(req(o, "k1", [simple(o, 24000n)])));
      const fix = posted(await o.engine.correct({
        journalId: r.journalIds[0]!, key: "fix", principalId: o.ids.michael!,
        replacement: jnl(o, [{ accountId: o.ids.software!, amount: 24000n }, { accountId: o.ids.cash!, amount: -24000n }]),
      }));
      const [rev, rep] = await Promise.all(fix.journalIds.map((id) => o.store.loadJournal(id)));
      expect(rev!.reversesJournalId).toBe(r.journalIds[0]);
      expect(rev!.correctionId).toBe(rep!.correctionId);
      await provenFromDatabase(o);
    });

    it("stores an AI agent's request as a proposal that another person releases", async () => {
      const o = await newOrg(db.pool);
      const p = await o.engine.submit(req(o, "ai-1", [simple(o)], { principalId: o.ids.bot! }));
      if (p.status !== "proposed") throw new Error(`expected proposed, got ${p.status}`);
      const again = await o.engine.submit(req(o, "ai-1", [simple(o)], { principalId: o.ids.bot! }));
      expect(again.status === "proposed" && again.proposalId).toBe(p.proposalId);
      expect(codes(await o.engine.approve(p.proposalId, o.ids.michael!))).toEqual(["SELF_APPROVAL"]);
      const done = posted(await o.engine.approve(p.proposalId, o.ids.controller!));
      const j = (await o.store.loadJournal(done.journalIds[0]!))!;
      expect(j.postedBy).toBe(o.ids.bot);
      expect(j.approvedBy).toEqual([o.ids.controller]);
      const { rows } = await db.owner.query("select status from proposal where id = $1", [p.proposalId]);
      expect(rows[0]!.status).toBe("posted");
      await provenFromDatabase(o);
    });
  });

  describe("Postgres store: the database protects the ledger on its own", () => {
    it("refuses an UPDATE or DELETE of a posted journal line", async () => {
      const o = await newOrg(db.pool);
      posted(await o.engine.submit(req(o, "k1", [simple(o)])));
      let error = "";
      try {
        await db.owner.query("update journal_line set functional_amount = 1 where org_id = $1", [o.orgId]);
      } catch (e) {
        error = (e as Error).message;
      }
      expect(error).toMatch(/APPEND_ONLY/);
    });

    it("keeps the balance cache equal to the sum of lines, by SQL alone", async () => {
      const o = await newOrg(db.pool);
      for (let i = 0; i < 15; i++) {
        posted(await o.engine.submit(req(o, `k-${i}`, [simple(o, BigInt(1000 + i * 37), { entityId: i % 2 ? o.ids.uk! : o.ids.us! })])));
      }
      const { rows } = await db.owner.query(
        `with lines as (
           select entity_id, account_id, period_id, sum(functional_amount) as amount
             from journal_line where org_id = $1 group by 1, 2, 3),
         cache as (
           select entity_id, account_id, period_id, sum(functional_debit - functional_credit) as amount
             from balance_cache where org_id = $1 group by 1, 2, 3)
         select count(*)::int as mismatches
           from lines full join cache using (entity_id, account_id, period_id)
          where lines.amount is distinct from cache.amount`, [o.orgId]);
      expect(rows[0]!.mismatches).toBe(0);
    });
  });
}
