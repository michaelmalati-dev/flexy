// The verifier checks each chain against the heads stored in entity_chain and
// audit_chain (#28 M5; LED-2, CTL-6). Each test breaks the stored rows as
// someone with the owner's rights could, with triggers off, then reads the
// ledger back through the store, in one snapshot.

import { afterAll, describe, expect, it } from "vitest";
import {
  auditHash, checkInvariants, journalHash, verifyAuditChains, verifyChains,
  type AuditEntry, type PostedJournal, type PostingResult,
} from "@flexy/ledger";
import type { SqlClient } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "./support";

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}`);
  return r;
}

/** Three US journals and two UK journals. */
async function ledger(db: ScratchDatabase): Promise<Org> {
  const o = await newOrg(db.pool);
  const post = async (key: string, entityId: string, amount: bigint) => posted(await o.engine.submit({
    mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" },
    journals: [{ entityId, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount }, { accountId: o.ids.cash!, amount: -amount }] }],
  }));
  for (let i = 0; i < 3; i++) await post(`us-${i}`, o.ids.us!, BigInt(100 + i));
  for (let i = 0; i < 2; i++) await post(`uk-${i}`, o.ids.uk!, BigInt(200 + i));
  return o;
}

/** SQL as the owner with triggers off: what a repair script, or someone with the owner's rights, can do. */
async function tamper(db: ScratchDatabase, work: (c: SqlClient) => Promise<unknown>): Promise<void> {
  const c = await db.owner.connect();
  try {
    await c.query("begin");
    await c.query("set local session_replication_role = replica");
    await work(c);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}

const journalAt = (js: readonly PostedJournal[], entityId: string, sequenceNo: number) =>
  js.find((j) => j.entityId === entityId && j.sequenceNo === sequenceNo)!;

async function deleteJournal(c: SqlClient, id: string): Promise<void> {
  await c.query("delete from journal_line where journal_id = $1", [id]);
  await c.query("delete from journal where id = $1", [id]);
}

/** Writes a journal's number and links back, as recomputed. */
async function rewrite(c: SqlClient, j: PostedJournal): Promise<void> {
  await c.query("update journal set sequence_no = $2, prev_hash = $3, hash = $4 where id = $1", [j.id, j.sequenceNo, j.prevHash, j.hash]);
}

/** Recomputes the hashes and links of one entity's journals from the first one on. */
function rechain(js: readonly PostedJournal[]): PostedJournal[] {
  let prev = "0".repeat(64);
  return [...js].sort((a, b) => a.sequenceNo - b.sequenceNo).map((j) => {
    const { hash: _old, ...rest } = { ...j, prevHash: prev };
    prev = journalHash(rest);
    return { ...rest, hash: prev };
  });
}

if (!DATABASE_URL) {
  describe("Chain heads on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("journal chains against entity_chain (#28 M5, LED-2)", () => {
    it("reads the heads in the same snapshot as the journals, and a whole ledger verifies", async () => {
      const o = await ledger(db);
      const reader = await o.store.reader();
      const stored = (await db.owner.query("select entity_id, last_sequence_no, last_hash from entity_chain where org_id = $1", [o.orgId])).rows;
      expect([...reader.chainHeads()].sort((a, b) => a.entityId.localeCompare(b.entityId))).toEqual(stored
        .map((r) => ({ entityId: String(r.entity_id), sequenceNo: Number(r.last_sequence_no), hash: String(r.last_hash) }))
        .sort((a, b) => a.entityId.localeCompare(b.entityId)));
      expect(reader.chainHeads().find((h) => h.entityId === o.ids.us)).toEqual({ entityId: o.ids.us, sequenceNo: 3, hash: journalAt(reader.allJournals(), o.ids.us!, 3).hash });
      expect(verifyChains(reader.allJournals(), reader.chainHeads())).toEqual({ ok: true, journalsChecked: 5, problems: [] });
      expect(checkInvariants(reader)).toEqual([]);
    });

    it("finds a deleted tail, also through checkInvariants", async () => {
      const o = await ledger(db);
      const before = (await o.store.reader()).allJournals();
      await tamper(db, (c) => deleteJournal(c, journalAt(before, o.ids.us!, 3).id));
      const reader = await o.store.reader();
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).problems).toEqual([
        { entityId: o.ids.us, sequenceNo: 3, problem: "the chain head is at 3, but the last journal stored is 2" },
      ]);
      expect(checkInvariants(reader)).toContain(`chain ${o.ids.us} #3: the chain head is at 3, but the last journal stored is 2`);
    });

    it("finds a deleted journal in the middle", async () => {
      const o = await ledger(db);
      const before = (await o.store.reader()).allJournals();
      await tamper(db, (c) => deleteJournal(c, journalAt(before, o.ids.us!, 2).id));
      const reader = await o.store.reader();
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).problems).toEqual([
        { entityId: o.ids.us, sequenceNo: 3, problem: "sequence gap: expected 2" },
        { entityId: o.ids.us, sequenceNo: 3, problem: "does not link to the previous journal" },
      ]);
    });

    it("finds a whole chain deleted", async () => {
      const o = await ledger(db);
      const before = (await o.store.reader()).allJournals();
      await tamper(db, async (c) => {
        for (const j of before.filter((x) => x.entityId === o.ids.uk)) await deleteJournal(c, j.id);
      });
      const reader = await o.store.reader();
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).problems).toEqual([
        { entityId: o.ids.uk, sequenceNo: 2, problem: "the chain head is at 2, but no journal is stored" },
      ]);
    });

    it("finds swapped sequence numbers whose hashes were all recomputed", async () => {
      const o = await ledger(db);
      const before = (await o.store.reader()).allJournals();
      const swapped = rechain(before.filter((j) => j.entityId === o.ids.us)
        .map((j) => (j.sequenceNo === 1 ? j : { ...j, sequenceNo: 5 - j.sequenceNo })));
      await tamper(db, async (c) => {
        for (const j of swapped) await c.query("update journal set sequence_no = $2 where id = $1", [j.id, 100 + j.sequenceNo]);
        for (const j of swapped) await rewrite(c, j);
      });
      const reader = await o.store.reader();
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).problems).toEqual([
        { entityId: o.ids.us, sequenceNo: 3, problem: "does not match the chain head's hash" },
      ]);
    });

    it("finds an edit hidden by recomputing every hash after it", async () => {
      const o = await ledger(db);
      const second = journalAt((await o.store.reader()).allJournals(), o.ids.us!, 2);
      await tamper(db, (c) => c.query(
        "update journal_line set tx_amount = -tx_amount, functional_amount = -functional_amount, reporting_amount = -reporting_amount where journal_id = $1",
        [second.id]));
      const edited = (await o.store.reader()).allJournals().filter((j) => j.entityId === o.ids.us);
      expect(verifyChains(edited, [])).toMatchObject({ ok: false }); // the rows disagree before the hashes are recomputed
      await tamper(db, async (c) => {
        for (const j of rechain(edited)) await rewrite(c, j);
      });
      const reader = await o.store.reader();
      expect(journalAt(reader.allJournals(), o.ids.us!, 2).lines[0]!.txAmount).toBe(-101n);
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).problems).toEqual([
        { entityId: o.ids.us, sequenceNo: 3, problem: "does not match the chain head's hash" },
      ]);
    });
  });

  describe("audit chains against audit_chain (#28 M5, CTL-6)", () => {
    const entry = (es: readonly AuditEntry[], scope: string | undefined, sequenceNo: number) =>
      es.find((a) => a.scopeEntityId === scope && a.sequenceNo === sequenceNo)!;
    const lastOf = (es: readonly AuditEntry[], scope: string | undefined) =>
      Math.max(...es.filter((a) => a.scopeEntityId === scope).map((a) => a.sequenceNo));

    it("reads the heads with the entries, and the log verifies", async () => {
      const o = await newOrg(db.pool);
      const { entries, heads } = await o.store.loadAuditChains();
      const org = lastOf(entries, undefined);
      expect(heads.find((h) => h.scopeEntityId === undefined)).toEqual({ scopeEntityId: undefined, sequenceNo: org, hash: entry(entries, undefined, org).hash });
      expect(heads.find((h) => h.scopeEntityId === o.ids.uk)?.sequenceNo).toBe(lastOf(entries, o.ids.uk));
      expect(verifyAuditChains(entries, heads)).toEqual({ ok: true, journalsChecked: entries.length, problems: [] });
    });

    it("finds a deleted tail, a deleted middle entry and a deleted chain", async () => {
      const o = await newOrg(db.pool);
      const before = (await o.store.loadAuditChains()).entries;
      const org = lastOf(before, undefined);
      const uk = lastOf(before, o.ids.uk);
      await tamper(db, async (c) => {
        await c.query("delete from audit_log where id = $1", [entry(before, undefined, org).id]);
        await c.query("delete from audit_log where id = $1", [entry(before, o.ids.us, 2).id]);
        await c.query("delete from audit_log where org_id = $1 and scope_entity_id = $2", [o.orgId, o.ids.uk]);
      });
      const { entries, heads } = await o.store.loadAuditChains();
      expect(verifyAuditChains(entries, heads).problems).toEqual(expect.arrayContaining([
        { entityId: "organization", sequenceNo: org, problem: `the chain head is at ${org}, but the last entry stored is ${org - 1}` },
        { entityId: o.ids.us, sequenceNo: 3, problem: "sequence gap: expected 2" },
        { entityId: o.ids.us, sequenceNo: 3, problem: "does not link to the previous entry" },
        { entityId: o.ids.uk, sequenceNo: uk, problem: `the chain head is at ${uk}, but no entry is stored` },
      ]));
      expect(verifyAuditChains(entries, heads).problems).toHaveLength(4);
    });

    it("finds an edit hidden by recomputing every hash after it", async () => {
      const o = await newOrg(db.pool);
      const before = (await o.store.loadAuditChains()).entries.filter((a) => a.scopeEntityId === undefined).sort((a, b) => a.sequenceNo - b.sequenceNo);
      let prev = "0".repeat(64);
      const rewritten = before.map((a) => {
        const { hash: _old, ...rest } = { ...a, prevHash: prev, ...(a.sequenceNo === 2 ? { newValue: { edited: true } } : {}) };
        prev = auditHash(rest);
        return { ...rest, hash: prev };
      });
      await tamper(db, async (c) => {
        for (const a of rewritten) {
          await c.query("update audit_log set new_value = $2::jsonb, prev_hash = $3, hash = $4 where id = $1",
            [a.id, JSON.stringify(a.newValue), a.prevHash, a.hash]);
        }
      });
      const { entries, heads } = await o.store.loadAuditChains();
      expect(entry(entries, undefined, 2).newValue).toEqual({ edited: true });
      expect(verifyAuditChains(entries, heads).problems).toEqual([
        { entityId: "organization", sequenceNo: before.length, problem: "does not match the chain head's hash" },
      ]);
    });
  });

  // Last in the file: it drops and restores unique constraints in the shared scratch database.
  describe("a sequence number used twice (#28 M5)", () => {
    it("the database refuses it; with the unique key dropped, the verifier finds it in both chains", async () => {
      const o = await ledger(db);
      const second = journalAt((await o.store.reader()).allJournals(), o.ids.us!, 2);
      const { hash: _h, ...rest } = { ...second, id: "ffffffff-ffff-7fff-bfff-ffffffffffff" };
      const forged: PostedJournal = { ...rest, hash: journalHash(rest) };
      const copy = async (c: SqlClient) => c.query(
        `insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at, journal_type,
                              module, source_type, source_id, source_version, posting_group_id, reverses_journal_id, correction_id, posted_by,
                              approved_by, functional_currency, reporting_currency, hash_version, prev_hash, hash, description_digest)
         select $2, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at, journal_type,
                module, source_type, source_id, source_version, posting_group_id, reverses_journal_id, correction_id, posted_by,
                approved_by, functional_currency, reporting_currency, hash_version, prev_hash, $3, description_digest
           from journal where id = $1`, [second.id, forged.id, forged.hash]);
      const unique = async (table: string, columns: string) => String((await db.owner.query(
        `select conname from pg_constraint where conrelid = $1::regclass and contype = 'u'
            and pg_get_constraintdef(oid) like $2`, [table, `UNIQUE%(${columns})`])).rows[0]!.conname);
      const journalKey = await unique("journal", "entity_id, sequence_no");
      const auditKey = await unique("audit_log", "org_id, scope_entity_id, sequence_no");

      await expect(tamper(db, copy)).rejects.toMatchObject({ code: "23505", constraint: journalKey });
      const audit = (await o.store.loadAuditChains()).entries.find((a) => a.scopeEntityId === undefined && a.sequenceNo === 2)!;
      const { hash: _a, ...auditRest } = { ...audit, id: "ffffffff-ffff-7fff-bfff-fffffffffffe" };
      const forgedEntry: AuditEntry = { ...auditRest, hash: auditHash(auditRest) };
      const copyEntry = async (c: SqlClient) => c.query(
        `insert into audit_log (id, org_id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id, old_value, new_value,
                                recorded_at, prev_hash, hash, key_scope, request_key, request_hash, hash_version)
         select $2, org_id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id, old_value, new_value,
                recorded_at, prev_hash, $3, key_scope, request_key || ':copy', request_hash, hash_version
           from audit_log where id = $1`, [audit.id, forgedEntry.id, forgedEntry.hash]);
      await expect(tamper(db, copyEntry)).rejects.toMatchObject({ code: "23505", constraint: auditKey });

      try {
        await db.owner.query(`alter table journal drop constraint ${journalKey}`);
        await db.owner.query(`alter table audit_log drop constraint ${auditKey}`);
        // The copy has no lines, so its content doesn't match its hash either; the repeat is what this test is about.
        await tamper(db, async (c) => {
          await copy(c);
          await copyEntry(c);
        });
        const reader = await o.store.reader();
        expect(verifyChains(reader.allJournals(), reader.chainHeads()).problems).toContainEqual(
          { entityId: o.ids.us, sequenceNo: 2, problem: "repeats sequence number 2" });
        const { entries, heads } = await o.store.loadAuditChains();
        expect(verifyAuditChains(entries, heads).problems).toContainEqual(
          { entityId: "organization", sequenceNo: 2, problem: "repeats sequence number 2" });
      } finally {
        await tamper(db, async (c) => {
          await c.query("delete from journal_line where journal_id = $1", [forged.id]);
          await c.query("delete from journal where id = $1", [forged.id]);
          await c.query("delete from audit_log where id = $1", [forgedEntry.id]);
        });
        await db.owner.query(`alter table journal add constraint ${journalKey} unique (entity_id, sequence_no)`);
        await db.owner.query(`alter table audit_log add constraint ${auditKey} unique nulls not distinct (org_id, scope_entity_id, sequence_no)`);
      }
    });
  });
}
