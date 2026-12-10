// The Postgres store for documents (M2). A save writes the document row and a
// new, unchanging version in one transaction; a concurrent save of the same
// document loses cleanly. Numbers come from a locked sequence row, so they
// stay gapless under concurrency.

import type { Id, LedgerSetup, PostedJournal, Settlement, TaxEntry, TaxReturn } from "@flexy/ledger";
import type {
  Direction, DocumentKind, DocumentRecord, DocumentStatus, DocumentStore, DocumentVersion, DueDateEntry, ExpectedState, HistoryEntry, OpenItemBalance,
  OpenItemFilter, SuggestionOutcome,
} from "@flexy/documents";
import { loadOutcomes, partyHistory, saveOutcomes } from "./field-sources";
import { partyDocuments } from "./capture";
import { beginAppTransaction } from "./app-role";
import { fromJson, toJson } from "./json";
import {
  OPEN_ITEM_COLUMNS, loadItemBalances, loadJournals, loadSettlements, loadSetup, loadTaxEntries, loadTaxReturns, toOpenItem, type SqlClient, type SqlPool,
} from "./pg-store";

type Row = Record<string, unknown>;

export class PgDocumentStore implements DocumentStore {
  constructor(private readonly pool: SqlPool, private readonly orgId: Id) {}

  setup(): Promise<LedgerSetup> {
    return this.tx((c) => loadSetup(c, this.orgId), true);
  }

  loadDocument(id: Id): Promise<DocumentRecord | undefined> {
    return this.tx(async (c) => {
      const { rows } = await c.query(`${RECORD_SELECT} where org_id = $1 and id = $2`, [this.orgId, id]);
      return rows[0] ? toRecord(rows[0]) : undefined;
    }, true);
  }

  loadVersion(id: Id, version: number): Promise<DocumentVersion | undefined> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select document_id, version, header::text as header, lines::text as lines, subtotal, saved_by,
                to_char(saved_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as saved_at
           from document_version where org_id = $1 and document_id = $2 and version = $3`, [this.orgId, id, version]);
      const r = rows[0];
      if (!r) return undefined;
      return {
        documentId: String(r.document_id), version: Number(r.version), header: fromJson(String(r.header)),
        lines: fromJson(String(r.lines)), subtotal: BigInt(String(r.subtotal)), savedBy: String(r.saved_by), savedAt: String(r.saved_at),
      };
    }, true);
  }

  listDocuments(filter: { entityId?: Id; status?: DocumentStatus } = {}): Promise<DocumentRecord[]> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `${RECORD_SELECT} where org_id = $1 and ($2::uuid is null or entity_id = $2) and ($3::text is null or status = $3)
          order by created_at, id`, [this.orgId, filter.entityId ?? null, filter.status ?? null]);
      return rows.map(toRecord);
    }, true);
  }

  saveVersion(record: DocumentRecord, version: DocumentVersion, expected: ExpectedState | null): Promise<void> {
    return this.tx(async (c) => {
      if (expected === null) {
        await c.query(
          `insert into document (id, org_id, kind, direction, entity_id, status, number, current_version, flags, created_by, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
          [record.id, this.orgId, record.kind, record.direction, record.entityId, record.status, record.number ?? null,
           record.currentVersion, JSON.stringify(record.flags), record.createdBy, record.createdAt]);
      } else {
        // Only the save built on the current state moves it forward: approve, unapprove and void
        // change the status and event count without a new version, so all three are compared.
        const { rowCount } = await c.query(
          `update document set current_version = $3, status = $4
            where org_id = $1 and id = $2 and current_version = $5 and status = $6 and event_count = $7`,
          [this.orgId, record.id, record.currentVersion, record.status, expected.version, expected.status, expected.eventCount]);
        if (rowCount !== 1) throw new Error("Stale version: the document was saved by someone else");
      }
      await c.query(
        `insert into document_version (document_id, version, org_id, header, lines, subtotal, saved_by, saved_at)
         values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)`,
        [version.documentId, version.version, this.orgId, toJson(version.header), toJson(version.lines), String(version.subtotal),
         version.savedBy, version.savedAt]);
    });
  }

  partyHistory(filter: { entityId: Id; partyId: Id; kind: DocumentKind; direction: Direction; limit: number }): Promise<HistoryEntry[]> {
    return this.tx((c) => partyHistory(c, this.orgId, filter), true);
  }

  saveOutcomes(outcomes: readonly SuggestionOutcome[]): Promise<void> {
    return this.tx((c) => saveOutcomes(c, this.orgId, outcomes));
  }

  outcomes(filter: { entityId?: Id; partyId?: Id }): Promise<SuggestionOutcome[]> {
    return this.tx((c) => loadOutcomes(c, this.orgId, filter), true);
  }

  partyDocuments(filter: { entityId: Id; partyId: Id; kind: DocumentKind; direction: Direction }): Promise<{ record: DocumentRecord; version: DocumentVersion }[]> {
    return this.tx((c) => partyDocuments(c, this.orgId, filter), true);
  }

  setFlags(id: Id, flags: DocumentRecord["flags"]): Promise<void> {
    return this.tx(async (c) => {
      const { rowCount } = await c.query("update document set flags = $3::jsonb where org_id = $1 and id = $2", [this.orgId, id, JSON.stringify(flags)]);
      if (rowCount !== 1) throw new Error(`No document ${id}`);
    });
  }

  setStatus(id: Id, from: DocumentStatus, to: DocumentStatus, version: number): Promise<void> {
    return this.tx(async (c) => {
      const { rowCount } = await c.query(
        "update document set status = $3 where org_id = $1 and id = $2 and status = $4 and current_version = $5",
        [this.orgId, id, to, from, version]);
      if (rowCount !== 1) throw new Error("Stale version: the document changed");
    });
  }

  postingJournals(postingId: Id): Promise<PostedJournal[]> {
    return this.tx(async (c) => {
      const { rows } = await c.query("select id from journal where org_id = $1 and posting_id = $2 order by sequence_no", [this.orgId, postingId]);
      const byId = new Map((await loadJournals(c, this.orgId, rows.map((r) => String(r.id)))).map((j) => [j.id, j]));
      return rows.map((r) => byId.get(String(r.id))!).filter(Boolean);
    }, true);
  }

  loadJournal(id: Id): Promise<PostedJournal | undefined> {
    return this.tx(async (c) => (await loadJournals(c, this.orgId, [id]))[0], true);
  }

  journalsNaming(itemId: Id): Promise<PostedJournal[]> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select j.id from journal j
          where j.org_id = $1 and exists (select 1 from journal_line l where l.journal_id = j.id and l.subledger_record_id = $2)
          order by j.recorded_at, j.sequence_no`, [this.orgId, itemId]);
      const loaded = new Map((await loadJournals(c, this.orgId, rows.map((r) => String(r.id)))).map((j) => [j.id, j]));
      return rows.map((r) => loaded.get(String(r.id))!).filter(Boolean);
    }, true);
  }

  openItemsFor(documentId: Id): Promise<OpenItemBalance[]> {
    return this.openItems({ documentId });
  }

  /** Open items with what is still open: the lines naming each, less its settlements. Nothing is stored. */
  openItems(f: OpenItemFilter): Promise<OpenItemBalance[]> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select ${OPEN_ITEM_COLUMNS} from open_item
          where org_id = $1 and ($2::uuid[] is null or id = any($2::uuid[])) and ($3::uuid is null or document_id = $3)
            and ($4::uuid is null or entity_id = $4) and ($5::uuid is null or party_id = $5)
          order by opened_on, id`,
        [this.orgId, f.ids ? [...f.ids] : null, f.documentId ?? null, f.entityId ?? null, f.partyId ?? null]);
      const items = rows.map(toOpenItem);
      if (!items.length) return [];
      const ids = items.map((i) => i.id);
      const balances = await loadItemBalances(c, this.orgId, ids);
      const { rows: firsts } = await c.query(
        `select distinct on (l.subledger_record_id) l.subledger_record_id as item_id, l.tx_amount::text as tx
           from journal_line l join journal j on j.id = l.journal_id
          where l.org_id = $1 and l.subledger_record_id = any($2::uuid[])
          order by l.subledger_record_id, j.sequence_no, l.line_no`, [this.orgId, ids]);
      const original = new Map(firsts.map((r) => [String(r.item_id), BigInt(String(r.tx))]));
      return items.map((item) => {
        const b = balances.get(item.id) ?? { tx: 0n, functional: 0n };
        return { item, original: original.get(item.id) ?? 0n, open: b.tx, openFunctional: b.functional };
      });
    }, true);
  }

  dueDatesFor(itemId: Id): Promise<DueDateEntry[]> {
    return this.tx(async (c) => {
      const { rows: opened } = await c.query("select due_date::text from open_item where org_id = $1 and id = $2", [this.orgId, itemId]);
      if (!opened[0]) return [];
      const { rows } = await c.query(
        `select due_date::text, document_version, posting_id,
                to_char(recorded_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as recorded_at
           from open_item_due_date where org_id = $1 and item_id = $2 order by document_version`, [this.orgId, itemId]);
      const date = (v: unknown) => (v === null || v === undefined ? undefined : String(v));
      return [
        { dueDate: date(opened[0].due_date) },
        ...rows.map((r) => ({ dueDate: date(r.due_date), documentVersion: Number(r.document_version), postingId: String(r.posting_id), recordedAt: String(r.recorded_at) })),
      ];
    }, true);
  }

  loadSettlement(id: Id): Promise<Settlement | undefined> {
    return this.tx(async (c) => (await loadSettlements(c, this.orgId, "and id = $2", [id]))[0], true);
  }

  taxEntriesFor(documentId: Id): Promise<TaxEntry[]> {
    return this.tx((c) => loadTaxEntries(c, this.orgId, "and document_id = $2", [documentId]), true);
  }

  taxEntriesForEntity(entityId: Id): Promise<TaxEntry[]> {
    return this.tx((c) => loadTaxEntries(c, this.orgId, "and entity_id = $2", [entityId]), true);
  }

  filedTaxEntryIds(entityId: Id): Promise<Set<Id>> { return this.returnEntries(entityId, false); }
  paidTaxEntryIds(entityId: Id): Promise<Set<Id>> { return this.returnEntries(entityId, true); }

  waitingProposalId(keyScope: string, key: string): Promise<Id | undefined> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        "select id from proposal where org_id = $1 and key_scope = $2 and request_key = $3 and status = 'waiting'", [this.orgId, keyScope, key]);
      return rows[0] ? String(rows[0].id) : undefined;
    }, true);
  }

  reportedTaxEntries(entityId: Id): Promise<Map<Id, Set<string>>> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select e.entry_id, e.authority from tax_return_reported e join tax_return r on r.id = e.return_id
          where r.org_id = $1 and r.entity_id = $2`, [this.orgId, entityId]);
      const out = new Map<Id, Set<string>>();
      for (const r of rows) {
        const id = String(r.entry_id);
        out.set(id, (out.get(id) ?? new Set<string>()).add(String(r.authority)));
      }
      return out;
    }, true);
  }

  loadTaxReturn(id: Id): Promise<TaxReturn | undefined> {
    return this.tx(async (c) => (await loadTaxReturns(c, this.orgId, "and id = $2", [id]))[0], true);
  }

  taxReturnsForEntity(entityId: Id): Promise<TaxReturn[]> {
    return this.tx((c) => loadTaxReturns(c, this.orgId, "and entity_id = $2 order by period_to, id", [entityId]), true);
  }

  accountBalance(entityId: Id, accountId: Id): Promise<bigint> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select coalesce(sum(functional_debit - functional_credit), 0)::text as v from balance_cache
          where org_id = $1 and entity_id = $2 and account_id = $3`, [this.orgId, entityId, accountId]);
      return BigInt(String(rows[0]!.v));
    }, true);
  }

  private returnEntries(entityId: Id, paidOnly: boolean): Promise<Set<Id>> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select e.entry_id from tax_return_entry e join tax_return r on r.id = e.return_id
          where r.org_id = $1 and r.entity_id = $2 and ($3::boolean is false or r.status = 'paid')`, [this.orgId, entityId, paidOnly]);
      return new Set(rows.map((r) => String(r.entry_id)));
    }, true);
  }

  settlementsFor(itemId: Id): Promise<Settlement[]> {
    return this.tx((c) => loadSettlements(c, this.orgId, "and (debit_item_id = $2 or credit_item_id = $2)", [itemId]), true);
  }

  allocateNumber(entityId: Id, key: string): Promise<number> {
    return this.tx((c) => allocateNumber(c, this.orgId, entityId, key));
  }

  private async tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    const c = await this.pool.connect();
    let broken = false;
    try {
      await beginAppTransaction(c, this.orgId, readOnly);
      const result = await work(c);
      await c.query("commit");
      return result;
    } catch (e) {
      try { await c.query("rollback"); } catch { broken = true; }
      if (e instanceof Error && "code" in e && (e as { code?: string }).code === "23505") {
        throw new Error("Stale version: the document was saved by someone else");
      }
      throw e;
    } finally {
      c.release(broken ? true : undefined);
    }
  }
}

/**
 * The next number for an entity and key, inside the caller's transaction.
 * The sequence row stays locked until that transaction ends, so a rollback
 * leaves no gap and two transactions never get the same number.
 */
export async function allocateNumber(c: SqlClient, orgId: Id, entityId: Id, key: string): Promise<number> {
  await c.query(
    "insert into number_sequence (org_id, entity_id, key) values ($1, $2, $3) on conflict (entity_id, key) do nothing",
    [orgId, entityId, key]);
  const { rows } = await c.query(
    "update number_sequence set last_value = last_value + 1 where entity_id = $1 and key = $2 returning last_value",
    [entityId, key]);
  return Number(rows[0]!.last_value);
}

const RECORD_SELECT = `select id, kind, direction, entity_id, status, number, current_version, flags,
                              to_json(journal_ids) as journal_ids, event_count,
                              created_by, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
                         from document`;

function toRecord(r: Row): DocumentRecord {
  return {
    id: String(r.id), kind: r.kind as DocumentRecord["kind"], direction: r.direction as DocumentRecord["direction"],
    entityId: String(r.entity_id), status: r.status as DocumentStatus, number: r.number === null ? undefined : String(r.number),
    currentVersion: Number(r.current_version), journalIds: (r.journal_ids as string[] | null) ?? [], eventCount: Number(r.event_count),
    flags: r.flags as DocumentRecord["flags"], createdBy: String(r.created_by),
    createdAt: String(r.created_at),
  };
}
