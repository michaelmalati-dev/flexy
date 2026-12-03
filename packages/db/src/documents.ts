// The Postgres store for documents (M2). A save writes the document row and a
// new, unchanging version in one transaction; a concurrent save of the same
// document loses cleanly. Numbers come from a locked sequence row, so they
// stay gapless under concurrency.

import type { Id, LedgerSetup, PostedJournal } from "@flexy/ledger";
import {
  openItemBalances,
  type DocumentRecord, type DocumentStatus, type DocumentStore, type DocumentVersion, type OpenItemBalance,
} from "@flexy/documents";
import { fromJson, toJson } from "./json";
import { loadJournals, loadSetup, toOpenItem, type SqlClient, type SqlPool } from "./pg-store";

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

  /** A document's open items, with what is still open worked out from the lines that name them. */
  openItemsFor(documentId: Id): Promise<OpenItemBalance[]> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select id, entity_id, party_id, control_account_id, subledger, currency, document_id, due_date::text, opened_on::text
           from open_item where org_id = $1 and document_id = $2 order by id`, [this.orgId, documentId]);
      const items = rows.map(toOpenItem);
      if (!items.length) return [];
      const { rows: js } = await c.query(
        `select distinct l.journal_id, j.entity_id, j.sequence_no from journal_line l join journal j on j.id = l.journal_id
          where l.org_id = $1 and l.subledger_record_id = any($2::uuid[]) order by j.entity_id, j.sequence_no`,
        [this.orgId, items.map((i) => i.id)]);
      const order = js.map((r) => String(r.journal_id));
      const journals = new Map((await loadJournals(c, this.orgId, order)).map((j) => [j.id, j]));
      return openItemBalances(items, order.map((id) => journals.get(id)!));
    }, true);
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
