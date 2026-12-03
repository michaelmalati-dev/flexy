// The Postgres store for documents (M2). A save writes the document row and a
// new, unchanging version in one transaction; a concurrent save of the same
// document loses cleanly. Numbers come from a locked sequence row, so they
// stay gapless under concurrency.

import type { Id, LedgerSetup, PostedJournal, Settlement, TaxEntry, TaxReturn, BankLine, BankMatch, IsoDate } from "@flexy/ledger";
import type {
  DocumentRecord, DocumentStatus, DocumentStore, DocumentVersion, OpenItemBalance, OpenItemFilter,
} from "@flexy/documents";
import { fromJson, toJson } from "./json";
import {
  OPEN_ITEM_COLUMNS, loadItemBalances, loadJournals, loadSettlements, loadSetup, loadTaxEntries, loadTaxReturns, loadBankLines, loadBankMatches, toOpenItem, type SqlClient, type SqlPool,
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

  saveVersion(record: DocumentRecord, version: DocumentVersion, expected: number | null): Promise<void> {
    return this.tx(async (c) => {
      if (expected === null) {
        await c.query(
          `insert into document (id, org_id, kind, direction, entity_id, status, number, current_version, flags, created_by, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
          [record.id, this.orgId, record.kind, record.direction, record.entityId, record.status, record.number ?? null,
           record.currentVersion, JSON.stringify(record.flags), record.createdBy, record.createdAt]);
      } else {
        // Only the save built on the current version moves it forward.
        const { rowCount } = await c.query(
          "update document set current_version = $3, status = $4 where org_id = $1 and id = $2 and current_version = $5",
          [this.orgId, record.id, record.currentVersion, record.status, expected]);
        if (rowCount !== 1) throw new Error("Stale version: the document was saved by someone else");
      }
      await c.query(
        `insert into document_version (document_id, version, org_id, header, lines, subtotal, saved_by, saved_at)
         values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)`,
        [version.documentId, version.version, this.orgId, toJson(version.header), toJson(version.lines), String(version.subtotal),
         version.savedBy, version.savedAt]);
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

  loadJournal(id: Id): Promise<PostedJournal | undefined> {
    return this.tx(async (c) => (await loadJournals(c, this.orgId, [id]))[0], true);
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

  loadTaxReturn(id: Id): Promise<TaxReturn | undefined> {
    return this.tx(async (c) => (await loadTaxReturns(c, this.orgId, "and id = $2", [id]))[0], true);
  }

  accountBalance(entityId: Id, accountId: Id): Promise<bigint> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select coalesce(sum(functional_debit - functional_credit), 0)::text as v from balance_cache
          where org_id = $1 and entity_id = $2 and account_id = $3`, [this.orgId, entityId, accountId]);
      return BigInt(String(rows[0]!.v));
    }, true);
  }

  bankLine(id: Id): Promise<BankLine | undefined> {
    return this.tx(async (c) => (await loadBankLines(c, this.orgId, "and id = $2", [id]))[0], true);
  }

  bankLines(bankAccountId: Id): Promise<BankLine[]> {
    return this.tx((c) => loadBankLines(c, this.orgId, "and bank_account_id = $2", [bankAccountId]), true);
  }

  loadBankMatch(id: Id): Promise<BankMatch | undefined> {
    return this.tx(async (c) => (await loadBankMatches(c, this.orgId, "and id = $2", [id]))[0], true);
  }

  bankLineMatch(lineId: Id): Promise<Id | undefined> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select m.id from bank_match m where m.org_id = $1 and m.unmatches is null and $2::uuid = any(m.bank_line_ids)
            and not exists (select 1 from bank_match u where u.unmatches = m.id)`, [this.orgId, lineId]);
      return rows[0] ? String(rows[0].id) : undefined;
    }, true);
  }

  /** Posted lines on a bank account that no active match holds, leaving out reversed journals and reversals. */
  unmatchedBankAccountLines(bankAccountId: Id): Promise<{ journalId: Id; lineNo: number; date: IsoDate; amount: bigint }[]> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select l.journal_id, l.line_no, j.effective_date::text as d, l.tx_amount::text as a
           from journal_line l join journal j on j.id = l.journal_id
          where l.org_id = $1 and l.account_id = $2 and j.reverses_journal_id is null
            and not exists (select 1 from journal r where r.reverses_journal_id = j.id)
            and not exists (select 1 from bank_match m where m.unmatches is null
                              and not exists (select 1 from bank_match u where u.unmatches = m.id)
                              and m.targets @> jsonb_build_array(jsonb_build_object('journalId', l.journal_id::text, 'lineNo', l.line_no)))
          order by j.effective_date, l.journal_id, l.line_no`, [this.orgId, bankAccountId]);
      return rows.map((r) => ({ journalId: String(r.journal_id), lineNo: Number(r.line_no), date: String(r.d), amount: BigInt(String(r.a)) }));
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
    try {
      await c.query(readOnly ? "begin read only" : "begin");
      await c.query("select set_config('app.org_id', $1, true)", [this.orgId]);
      const result = await work(c);
      await c.query("commit");
      return result;
    } catch (e) {
      try { await c.query("rollback"); } catch { /* connection gone */ }
      if (e instanceof Error && "code" in e && (e as { code?: string }).code === "23505") {
        throw new Error("Stale version: the document was saved by someone else");
      }
      throw e;
    } finally {
      c.release();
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
