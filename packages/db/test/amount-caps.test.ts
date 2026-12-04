// Amount caps on Postgres (issue #28 M4; LED-9, LED-14). Valid postings
// can't push the balance cache past bigint, a refused posting leaves the row
// usable, and every refusal names its own cause, as on the memory store.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  AMOUNT_MAX, BALANCE_MAX, checkInvariants, type DraftJournal, type PostedJournal, type PostingRequest, type PostingResult, type TaxEntryDraft, type TaxReturn,
} from "@flexy/ledger";
import { DocumentService, type DocumentResult } from "@flexy/documents";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
/** Each refusal as code@journal/line/field. */
function shape(r: PostingResult): string[] | string {
  return r.status === "refused" ? r.errors.map((e) => `${e.code}@${e.journal ?? ""}/${e.line ?? ""}/${e.field ?? ""}`) : r.status;
}
const req = (o: Org, key: string, journals: DraftJournal[], extra: Partial<PostingRequest> = {}): PostingRequest =>
  ({ mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" }, journals, ...extra });
const simple = (o: Org, amount: bigint): DraftJournal =>
  ({ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount }, { accountId: o.ids.cash!, amount: -amount }] });
const barrels = (o: Org, value: bigint, scale = 0): DraftJournal =>
  ({ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.barrels!, amount: 0n, quantity: { value, scale, unit: "bbl" } }] });

/** A statistical account for quantities, made by an audited command. */
async function withBarrels(o: Org): Promise<Org> {
  o.ids.barrels = randomUUID();
  const r = await o.commands.execute({ key: `barrels-${randomUUID()}`, principalId: o.ids.michael!, command: {
    type: "account.create", account: { id: o.ids.barrels, code: "9000", name: "Barrels", type: "asset", statistical: true, activeFrom: "2020-01-01", dimensionRules: {} },
  } });
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  return o;
}

if (!DATABASE_URL) {
  describe("Postgres amount caps", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());
  const sql = async (text: string, values: unknown[] = []) => (await db.owner.query(text, values)).rows;

  describe("Postgres amount caps (#28 M4)", () => {
    it("refuses a line above the cap with a coded error, and posts lines at the cap", async () => {
      const o = await newOrg(db.pool);
      // Before the cap this amount overflowed the bigint column: an unstructured database error.
      for (const [key, amount] of [["over", AMOUNT_MAX + 1n], ["huge", 2n ** 63n]] as const) {
        expect(codes(await o.engine.submit(req(o, key, [simple(o, amount)])))).toEqual(["AMOUNT_TOO_LARGE", "AMOUNT_TOO_LARGE"]);
      }
      // Two valid postings to one account and period: their totals add up in the cache.
      expect((await o.engine.submit(req(o, "a", [simple(o, AMOUNT_MAX)]))).status).toBe("posted");
      expect((await o.engine.submit(req(o, "b", [simple(o, AMOUNT_MAX)]))).status).toBe("posted");
      const reader = await o.store.reader();
      expect(reader.allJournals()).toHaveLength(2);
      expect(reader.balanceRows().find((r) => r.accountId === o.ids.supplies)!.functionalDebit).toBe(2n * AMOUNT_MAX);
      expect(checkInvariants(reader)).toEqual([]);
    });

    it("refuses the posting that would overflow a balance row, and later postings to that row still work", async () => {
      const o = await newOrg(db.pool);
      expect((await o.engine.submit(req(o, "first", [simple(o, AMOUNT_MAX)]))).status).toBe("posted");
      // Stand in for the 9,222 more full-size lines it takes to fill the row:
      // move the supplies row's debit totals to just under the bigint limit.
      const nearly = BALANCE_MAX - AMOUNT_MAX + 1n;
      const moved = await db.owner.query(
        `update balance_cache set tx_debit = $3, functional_debit = $3, reporting_debit = $3
          where org_id = $1 and account_id = $2`, [o.orgId, o.ids.supplies, String(nearly)]);
      expect((moved as unknown as { rowCount: number }).rowCount).toBe(1);

      const over = await o.engine.submit(req(o, "over", [simple(o, AMOUNT_MAX)]));
      expect(codes(over)).toEqual(["BALANCE_TOO_LARGE"]);
      // Nothing of the refused posting was kept: no journal, no key, no cache change.
      expect((await o.store.reader()).allJournals()).toHaveLength(1);
      expect(await o.store.loadPosting(o.ids.michael!, "over")).toBeUndefined();
      // The row isn't stuck: a posting that fits goes through, and so does one the other way.
      expect((await o.engine.submit(req(o, "fits", [simple(o, AMOUNT_MAX - 1n)]))).status).toBe("posted");
      expect((await o.engine.submit(req(o, "back", [simple(o, -AMOUNT_MAX)]))).status).toBe("posted");
      expect(codes(await o.engine.submit(req(o, "over", [simple(o, AMOUNT_MAX)])))).toEqual(["BALANCE_TOO_LARGE"]);
      const row = (await o.store.reader()).balanceRows().find((r) => r.accountId === o.ids.supplies)!;
      expect(row.functionalDebit).toBe(BALANCE_MAX);
      expect(row.functionalCredit).toBe(AMOUNT_MAX);
    });
  });

  describe("numbers kept in smaller columns are refused for their own reason (LED-9)", () => {
    it("refuses a quantity scale, a source version, an amount due and a tax rate that their columns can't hold", async () => {
      const o = await withBarrels(await newOrg(db.pool));
      const file = (key: string, amountDue: bigint) => {
        const taxReturn: TaxReturn = {
          id: randomUUID(), entityId: o.ids.us!, authorities: ["State"], from: "2026-12-01", to: "2026-12-31", status: "filed",
          entryIds: [], amountDue, figures: {}, filedBy: o.ids.michael!, filedOn: "2026-12-20",
        };
        return { request: req(o, key, [], { source: { type: "tax_return" }, taxReturn: { action: "file", taxReturn } }), id: taxReturn.id };
      };
      const entry = (rate: string): TaxEntryDraft => ({
        id: randomUUID(), entityId: o.ids.us!, taxCode: "OUT_OF_SCOPE", direction: "sales", kind: "out_of_scope", rate, currency: "USD", base: 100n, tax: 0n, taxDate: "2026-12-03",
      });
      const version = (v: number): Partial<PostingRequest> => ({ source: { type: "manual_journal", id: "doc-1", version: v } });

      // Each of these used to reach a smallint, integer, bigint or numeric(20, 12)
      // column and come back as BALANCE_TOO_LARGE.
      expect(shape(await o.engine.submit(req(o, "scale", [barrels(o, 1n, 40000)])))).toEqual(["QUANTITY_INVALID@0/1/quantity.scale"]);
      expect(shape(await o.engine.submit(req(o, "version", [simple(o, 100n)], version(2 ** 31))))).toEqual(["SOURCE_INVALID@//source.version"]);
      expect(shape(await o.engine.submit(file("due", 2n ** 63n).request))).toEqual(["AMOUNT_TOO_LARGE@//taxReturn.amountDue"]);
      expect(shape(await o.engine.submit(req(o, "rate", [simple(o, 100n)], { taxEntries: [entry("123456789")] })))).toEqual(["RATE_INVALID@//taxEntries.0"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);

      // At the edge of each range they are stored, and read back as sent.
      const scaled = await o.engine.submit(req(o, "scale-ok", [barrels(o, 1n, 12)]));
      const versioned = await o.engine.submit(req(o, "version-ok", [simple(o, 100n)], version(2 ** 31 - 1)));
      const filed = file("due-ok", AMOUNT_MAX);
      const rated = entry("1");
      expect((await o.engine.submit(filed.request)).status).toBe("posted");
      expect((await o.engine.submit(req(o, "rate-ok", [simple(o, 100n)], { taxEntries: [rated] }))).status).toBe("posted");
      if (scaled.status !== "posted" || versioned.status !== "posted") throw new Error("expected both to post");
      expect((await o.store.loadJournal(scaled.journalIds[0]!))!.lines[0]!.quantityScale).toBe(12);
      expect((await o.store.loadJournal(versioned.journalIds[0]!))!.source.version).toBe(2 ** 31 - 1);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      expect((await docs.loadTaxReturn(filed.id))!.amountDue).toBe(AMOUNT_MAX);
      expect((await docs.taxEntriesForEntity(o.ids.us!)).find((e) => e.id === rated.id)!.rate).toBe("1");
    });

    it("the store calls only a balance overflow out of range; another number too big for its column comes back as the database said", async () => {
      const o = await newOrg(db.pool);
      const first = await o.engine.submit(req(o, "first", [simple(o, 100n)]));
      if (first.status !== "posted") throw new Error("setup");
      const j = (await o.store.loadJournal(first.journalIds[0]!))!;
      // A copy of that journal written straight to the store, past the engine's checks.
      const write = (change: (x: PostedJournal) => PostedJournal) => o.store.commit({ entityIds: [o.ids.us!], keys: [], journalIds: [] }, (tx) => {
        const head = tx.chainHead(o.ids.us!);
        tx.appendJournal(change({
          ...j, id: randomUUID(), sequenceNo: head.sequenceNo + 1, prevHash: head.hash, hash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
          lines: j.lines.map((l) => ({ ...l, id: randomUUID() })),
        }));
      }).then(() => "written", (e: Error) => e.message);
      // A source version past the integer column: the database's own error, not BALANCE_TOO_LARGE's.
      expect(await write((x) => ({ ...x, source: { ...x.source, version: 2 ** 31 } }))).toMatch(/^value "2147483648" is out of range for type integer/);
      // A line above the cap is "Amount out of range", which the engine refuses as AMOUNT_TOO_LARGE.
      const over = (l: PostedJournal["lines"][number]) => ({ ...l, functionalAmount: l.functionalAmount > 0n ? AMOUNT_MAX + 1n : -AMOUNT_MAX - 1n });
      expect(await write((x) => ({ ...x, lines: x.lines.map(over) }))).toMatch(/^Amount out of range/);
      expect((await o.store.reader()).allJournals()).toHaveLength(1);
    });
  });

  describe("tax entries at the cap (LED-9)", () => {
    it("stores a tax entry at the cap exactly and refuses one minor unit more", async () => {
      const o = await newOrg(db.pool);
      const entry = (base: bigint, nonRecoverable?: bigint): TaxEntryDraft => ({
        id: randomUUID(), entityId: o.ids.us!, taxCode: "OUT_OF_SCOPE", direction: "purchase", kind: "out_of_scope", currency: "USD", base, tax: 0n, nonRecoverable, taxDate: "2026-12-03",
      });
      expect(shape(await o.engine.submit(req(o, "over", [simple(o, 100n)], { taxEntries: [entry(AMOUNT_MAX + 1n)] })))).toEqual(["AMOUNT_TOO_LARGE@//taxEntries.0"]);
      expect(shape(await o.engine.submit(req(o, "under", [simple(o, 100n)], { taxEntries: [entry(100n, -AMOUNT_MAX - 1n)] })))).toEqual(["AMOUNT_TOO_LARGE@//taxEntries.0"]);
      const at = entry(-AMOUNT_MAX, AMOUNT_MAX);
      expect((await o.engine.submit(req(o, "at", [simple(o, 100n)], { taxEntries: [at] }))).status).toBe("posted");
      const stored = (await new PgDocumentStore(db.pool, o.orgId).taxEntriesForEntity(o.ids.us!)).find((e) => e.id === at.id)!;
      expect([stored.base, stored.nonRecoverable]).toEqual([-AMOUNT_MAX, AMOUNT_MAX]);
    });
  });

  describe("each balance total stops where its bigint column does (LED-14)", () => {
    // The memory store's twin of this test fills each total with real lines;
    // here the row is set directly, standing in for those 9,223 lines.
    const cases = [
      { total: "txDebit", column: "tx_debit", account: "supplies", limit: BALANCE_MAX },
      { total: "txCredit", column: "tx_credit", account: "cash", limit: BALANCE_MAX },
      { total: "functionalDebit", column: "functional_debit", account: "supplies", limit: BALANCE_MAX },
      { total: "functionalCredit", column: "functional_credit", account: "cash", limit: BALANCE_MAX },
      { total: "reportingDebit", column: "reporting_debit", account: "supplies", limit: BALANCE_MAX },
      { total: "reportingCredit", column: "reporting_credit", account: "cash", limit: BALANCE_MAX },
      { total: "quantity", column: "quantity", account: "barrels", limit: BALANCE_MAX },
      { total: "quantity", column: "quantity", account: "barrels", limit: -BALANCE_MAX - 1n },
    ] as const;

    it.each(cases)("$total reaches $limit and goes no further", async ({ total, column, account, limit }) => {
      const o = await withBarrels(await newOrg(db.pool));
      const toward = limit > 0n ? 1n : -1n;
      const unit = (key: string) => o.engine.submit(req(o, key, [account === "barrels" ? barrels(o, toward) : simple(o, 1n)]));
      expect((await unit("first")).status).toBe("posted");
      await sql(`update balance_cache set ${column} = $3 where org_id = $1 and account_id = $2`, [o.orgId, o.ids[account], String(limit - toward)]);
      const value = async () => (await o.store.reader()).balanceRows().find((r) => r.accountId === o.ids[account])![total];

      // Exactly the limit is stored.
      expect((await unit("onto")).status).toBe("posted");
      expect(await value()).toBe(limit);
      // One unit past it is refused, and nothing is written.
      expect(codes(await unit("past"))).toEqual(["BALANCE_TOO_LARGE"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(2);
      expect(await value()).toBe(limit);
    });

    it("adds up a commit's lines on one row: two units into a row one short of the limit are refused", async () => {
      const o = await newOrg(db.pool);
      expect((await o.engine.submit(req(o, "first", [simple(o, 1n)]))).status).toBe("posted");
      await sql("update balance_cache set tx_debit = $3 where org_id = $1 and account_id = $2", [o.orgId, o.ids.supplies, String(BALANCE_MAX - 1n)]);
      const two: DraftJournal = { entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [
        { accountId: o.ids.supplies!, amount: 1n }, { accountId: o.ids.supplies!, amount: 1n }, { accountId: o.ids.cash!, amount: -2n },
      ] };
      expect(codes(await o.engine.submit(req(o, "two", [two])))).toEqual(["BALANCE_TOO_LARGE"]);
      const reader = await o.store.reader();
      expect(reader.allJournals()).toHaveLength(1);
      expect(reader.balanceRows().find((r) => r.accountId === o.ids.supplies)!.txDebit).toBe(BALANCE_MAX - 1n);
    });

    // The memory store's twin also refuses a posting whose own quantity for a
    // row is past 64 bits though the stored total would bring it back in
    // range. Here the row's sum of a commit's lines goes to the database as
    // one bigint, which can't hold it. Showing that takes 9,224 lines in one
    // commit, about 8 seconds, so it isn't repeated here.
  });

  describe("drafts are capped like the amounts they post (LED-9)", () => {
    it("refuses a draft line above the cap with a coded error, and saves and approves one at the cap", async () => {
      const o = await newOrg(db.pool);
      const acme = randomUUID();
      const party = await o.commands.execute({ key: `acme-${acme}`, principalId: o.ids.michael!, command: {
        type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] },
      } });
      expect(party.status).toBe("done");
      const service = new DocumentService(new PgDocumentStore(db.pool, o.orgId), o.engine);
      const draft = (unitPrice: string): Promise<DocumentResult> => service.saveDraft({
        kind: "invoice", direction: "sales", principalId: o.ids.michael!,
        header: { entityId: o.ids.us!, partyId: acme, documentDate: "2026-12-03" },
        lines: [{ description: "Big", quantity: "1", unitPrice, accountId: o.ids.software! }],
      });
      const refusal = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => `${e.code}@${e.line ?? ""}/${e.field ?? ""}`) : r.status);
      // One cent over the cap; and 10^17 dollars, which used to throw bigint's own overflow error.
      expect(refusal(await draft("10000000000000.01"))).toEqual(["AMOUNT_TOO_LARGE@1/amount"]);
      expect(refusal(await draft("100000000000000000"))).toEqual(["AMOUNT_TOO_LARGE@1/amount"]);
      const at = await draft("10000000000000.00");
      if (at.status !== "saved") throw new Error(JSON.stringify(at));
      expect(at.current.subtotal).toBe(AMOUNT_MAX);
      expect((await service.approve(at.documentId, at.version, o.ids.michael!)).status).toBe("saved");
    });
  });

  // Last: it changes the schema of this file's database.
  describe("migration 0018 on a database that already holds a line above the cap", () => {
    it("applies without checking old lines, checks every new one, and leaves the old one to be found before validating", async () => {
      const o = await newOrg(db.pool);
      const small = await o.engine.submit(req(o, "small", [simple(o, 100n)]));
      if (small.status !== "posted") throw new Error("setup");
      // One client, so a failed statement can be rolled back before it goes back to the pool.
      const run = async (text: string) => {
        const c = await db.owner.connect();
        try {
          await c.query(text);
        } catch (e) {
          await c.query("rollback").catch(() => undefined);
          throw e;
        } finally {
          c.release();
        }
      };
      // A copy of that journal with lines of `amount` a side, written straight to the tables as
      // the next in its entity's chain (0022 checks that).
      const copy = (amount: bigint) => {
        const id = randomUUID();
        return run(`begin;
          insert into journal select (jsonb_populate_record(j, jsonb_build_object(
              'id', '${id}'::uuid, 'sequence_no', c.last_sequence_no + 1, 'prev_hash', c.last_hash, 'hash', md5('${id}') || md5('${id}')))).*
            from journal j join entity_chain c on c.entity_id = j.entity_id where j.id = '${small.journalIds[0]}';
          insert into journal_line select (jsonb_populate_record(l, jsonb_build_object(
              'id', gen_random_uuid(), 'journal_id', '${id}'::uuid, 'tx_amount', sign(l.tx_amount) * ${amount},
              'functional_amount', sign(l.functional_amount) * ${amount}, 'reporting_amount', sign(l.reporting_amount) * ${amount}))).*
            from journal_line l where l.journal_id = '${small.journalIds[0]}';
          commit;`).then(() => id);
      };

      // The schema before 0018, holding a journal of 10^16 cents a side, which the code before the cap posted.
      await run("alter table journal_line drop constraint journal_line_amount_cap");
      const old = await copy(10n * AMOUNT_MAX);
      // 0018 itself must apply here, or it, and every migration after it, stops for good.
      await run(readFileSync(join(migrations, "0018_amount_caps.sql"), "utf8"));
      expect(await sql("select convalidated from pg_constraint where conname = 'journal_line_amount_cap'")).toEqual([{ convalidated: false }]);
      // Every line written from now on is checked; one at the cap is fine.
      await expect(copy(AMOUNT_MAX + 1n)).rejects.toThrow(/journal_line_amount_cap/);
      await copy(AMOUNT_MAX);
      // The old journal still reads. Validating finds it, which is why 0018's notes say to look first.
      expect((await o.store.loadJournal(old))!.lines.map((l) => l.functionalAmount)).toEqual([10n * AMOUNT_MAX, -10n * AMOUNT_MAX]);
      await expect(run("alter table journal_line validate constraint journal_line_amount_cap")).rejects.toThrow(/violated by some row/);
    });
  });
}
