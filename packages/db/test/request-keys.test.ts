// Request keys on Postgres (LED-12): defaults hash the same spelled out or
// left out (#28 L1); duplicates are refused by name, as in memory (#28 L3);
// and a propose and a post racing with one key can't both commit (#23 L5).

import { afterAll, describe, expect, it } from "vitest";
import type { DraftJournal, OpenItem, PostingRequest, PostingResult, SettlementDraft, TaxEntryDraft } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [r.status];
}
const simple = (o: Org, amount = 10000n): DraftJournal =>
  ({ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount }, { accountId: o.ids.cash!, amount: -amount }] });
const req = (o: Org, key: string, journals: DraftJournal[], extra: Partial<PostingRequest> = {}): PostingRequest =>
  ({ mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" }, journals, ...extra });

if (!DATABASE_URL) {
  describe("Postgres request keys", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: the request hash is canonical over defaults (#28 L1)", () => {
    it("replays a retry that spells out the defaults", async () => {
      const o = await newOrg(db.pool);
      const first = await o.engine.submit(req(o, "k", [simple(o)]));
      expect(first.status).toBe("posted");
      const spelledOut = req(o, "k", [{
        ...simple(o), layerId: o.ids.base!, type: "standard",
        lines: simple(o).lines.map((l) => ({ ...l, currency: "USD", taxCode: "OUT_OF_SCOPE", dimensions: {} })),
      }], { keyScope: "caller", module: "gl", openItems: [], settlements: [], taxEntries: [] });
      expect(await o.engine.submit(spelledOut)).toMatchObject({ status: "posted", replay: true });
      expect(codes(await o.engine.submit(req(o, "k", [simple(o, 10001n)])))).toEqual(["IDEMPOTENCY_CONFLICT"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(1);
    });
  });

  describe("Postgres: a duplicate record is refused by name (#28 L3)", () => {
    async function world() {
      const o = await newOrg(db.pool);
      const i = o.ids;
      const party = crypto.randomUUID();
      const pr = await o.commands.execute({ key: "party", principalId: i.michael!, command: { type: "party.create", party: { id: party, name: "Acme", roles: [{ role: "customer", controlAccountId: i.receivables!, termsDays: 30 }] } } });
      expect(pr.status).toBe("done");
      const item = (id: string): OpenItem => ({ id, entityId: i.us!, partyId: party, controlAccountId: i.receivables!, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" });
      const on = (itemId: string, amount: bigint) => ({ accountId: i.receivables!, amount, subledgerRecordId: itemId, partyId: party });
      const post = (key: string, lines: DraftJournal["lines"], extra: Partial<PostingRequest> = {}) =>
        o.engine.submit({ mode: "post", key, principalId: i.controller!, source: { type: "money.in" },
          journals: lines.length ? [{ entityId: i.us!, effectiveDate: "2026-12-03", lines }] : [], ...extra });
      const d = crypto.randomUUID(), c = crypto.randomUUID();
      expect((await post("inv", [on(d, 10000n), { accountId: i.software!, amount: -10000n }], { openItems: [item(d)] })).status).toBe("posted");
      return { o, item, on, post, d, c };
    }

    it("refuses a second settlement with the same ID as SETTLEMENT_INVALID, as the memory store does", async () => {
      const { o, item, on, post, d, c } = await world();
      const id = crypto.randomUUID();
      const settle = (amount: bigint): SettlementDraft => ({ id, entityId: o.ids.us!, type: "cash", debitItemId: d, creditItemId: c, amount, functionalAmount: amount, date: "2026-12-03" });
      expect((await post("pay", [on(c, -10000n), { accountId: o.ids.cash!, amount: 10000n }], { openItems: [item(c)], settlements: [settle(4000n)] })).status).toBe("posted");
      expect(codes(await post("apply", [], { settlements: [settle(1000n)] }))).toEqual(["SETTLEMENT_INVALID"]);
      expect((await db.pool.query("select count(*)::int as n from settlement where org_id = $1", [o.orgId])).rows[0]!.n).toBe(1);
    });

    it("refuses a second open item with the same ID as DUPLICATE_RECORD", async () => {
      const { o, item, on, post, d } = await world();
      const again = await post("inv-2", [on(d, 500n), { accountId: o.ids.software!, amount: -500n }], { openItems: [item(d)] });
      expect(codes(again)).toEqual(["DUPLICATE_RECORD"]);
      expect(again.status === "refused" && again.errors[0]!.message).toMatch(/open item/);
      expect((await o.store.reader()).allJournals()).toHaveLength(1);
    });

    it("refuses a second tax entry with the same ID as DUPLICATE_RECORD", async () => {
      const o = await newOrg(db.pool);
      const entry: TaxEntryDraft = { id: crypto.randomUUID(), entityId: o.ids.us!, taxCode: "OUT_OF_SCOPE", direction: "sales", kind: "out_of_scope", currency: "USD", base: 10000n, tax: 0n, taxDate: "2026-12-03" };
      expect((await o.engine.submit(req(o, "a", [simple(o)], { taxEntries: [entry] }))).status).toBe("posted");
      const again = await o.engine.submit(req(o, "b", [simple(o)], { taxEntries: [entry] }));
      expect(codes(again)).toEqual(["DUPLICATE_RECORD"]);
      expect(again.status === "refused" && again.errors[0]!.message).toMatch(/tax entry/);
      expect((await o.store.reader()).allJournals()).toHaveLength(1);
    });
  });

  describe("Postgres: one key, one outcome across proposals and postings (#23 L5)", () => {
    const here = "database = (select oid from pg_database where datname = current_database())";
    const count = async (sql: string) => Number((await db.pool.query(sql)).rows[0]!.n);
    async function until(what: () => Promise<boolean>) {
      for (let i = 0; i < 600; i++) {
        if (await what()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("Timed out waiting for the race to line up");
    }

    /**
     * Holds `first` in the middle of its commit, after it has read the key and
     * found it free, by locking the table it writes to. Starts `second` with
     * the same key and lets it run until it finishes or waits for the key.
     * Then lets `first` go.
     */
    async function race(table: "journal" | "proposal", first: () => Promise<PostingResult>, second: () => Promise<PostingResult>) {
      const gate = await db.pool.connect();
      let a: Promise<PostingResult>;
      let b: Promise<PostingResult>;
      try {
        await gate.query("begin");
        await gate.query(`lock table ${table} in share row exclusive mode`);
        a = first();
        await until(async () => (await count(
          `select count(*) as n from pg_locks where not granted and locktype = 'relation' and relation = '${table}'::regclass and ${here}`)) > 0);
        let finished = false;
        b = second().finally(() => { finished = true; });
        await until(async () => finished || (await count(
          `select count(*) as n from pg_locks where not granted and locktype = 'advisory' and ${here}`)) > 0);
      } finally {
        await gate.query("rollback");
        gate.release();
      }
      return Promise.all([a, b]);
    }

    async function outcome(o: Org, key: string) {
      const scope = o.ids.michael!;
      const postings = await count(`select count(*) as n from posting where org_id = '${o.orgId}' and key_scope = '${scope}' and request_key = '${key}'`);
      const proposals = await count(`select count(*) as n from proposal where org_id = '${o.orgId}' and key_scope = '${scope}' and request_key = '${key}' and status in ('waiting', 'posted')`);
      return { postings, proposals, journals: (await o.store.reader()).allJournals().length };
    }

    it("a proposal that arrives while a post with the same key is committing replays the posting", async () => {
      const o = await newOrg(db.pool);
      const [posted, proposed] = await race("journal",
        () => o.engine.submit(req(o, "k", [simple(o)])),
        () => o.engine.submit(req(o, "k", [simple(o)], { mode: "propose" })));
      expect(await outcome(o, "k")).toEqual({ postings: 1, proposals: 0, journals: 1 });
      expect(posted).toMatchObject({ status: "posted", replay: false });
      expect(proposed).toMatchObject({ status: "posted", replay: true });
    });

    it("a post that arrives while a proposal with the same key is committing replays the proposal", async () => {
      const o = await newOrg(db.pool);
      const [proposed, posted] = await race("proposal",
        () => o.engine.submit(req(o, "k", [simple(o)], { mode: "propose" })),
        () => o.engine.submit(req(o, "k", [simple(o)])));
      expect(await outcome(o, "k")).toEqual({ postings: 0, proposals: 1, journals: 0 });
      expect(proposed).toMatchObject({ status: "proposed", replay: false });
      expect(posted).toMatchObject({ status: "proposed", replay: true });
    });

    it("with other content, the one that arrives second gets IDEMPOTENCY_CONFLICT", async () => {
      const o = await newOrg(db.pool);
      const [proposed, posted] = await race("proposal",
        () => o.engine.submit(req(o, "k", [simple(o, 500n)], { mode: "propose" })),
        () => o.engine.submit(req(o, "k", [simple(o)])));
      expect(proposed.status).toBe("proposed");
      expect(codes(posted)).toEqual(["IDEMPOTENCY_CONFLICT"]);
      expect(await outcome(o, "k")).toEqual({ postings: 0, proposals: 1, journals: 0 });
    });

    it("twenty proposes and posts of one key leave one outcome", async () => {
      const o = await newOrg(db.pool);
      const results = await Promise.all(Array.from({ length: 20 }, (_, n) =>
        o.engine.submit(req(o, "k", [simple(o)], { mode: n % 2 ? "propose" : "post" }))));
      const { postings, proposals } = await outcome(o, "k");
      expect(postings + proposals).toBe(1);
      expect(new Set(results.map((r) => r.status))).toEqual(new Set([postings ? "posted" : "proposed"]));
      expect(results.filter((r) => (r.status === "posted" || r.status === "proposed") && !r.replay)).toHaveLength(1);
    });
  });
}
