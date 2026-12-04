// What the checks on a captured bill read on Postgres (BNK-5): a party's
// documents of one type, at their current versions, in one query.

import type { Id } from "@flexy/ledger";
import type { Direction, DocumentKind, DocumentRecord, DocumentStatus, DocumentVersion } from "@flexy/documents";
import { fromJson } from "./json";
import type { SqlClient } from "./pg-store";

const ts = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** A party's documents of one type in one entity, deleted drafts left out, each with its current version, oldest first. */
export async function partyDocuments(
  c: SqlClient, orgId: Id, f: { entityId: Id; partyId: Id; kind: DocumentKind; direction: Direction },
): Promise<{ record: DocumentRecord; version: DocumentVersion }[]> {
  const { rows } = await c.query(
    `select d.id, d.kind, d.direction, d.entity_id, d.status, d.number, d.current_version, d.flags, to_json(d.journal_ids) as journal_ids,
            d.event_count, d.created_by, ${ts("d.created_at")} as created_at,
            v.header::text as header, v.lines::text as lines, v.subtotal, v.saved_by, ${ts("v.saved_at")} as saved_at
       from document d
       join document_version v on v.org_id = d.org_id and v.document_id = d.id and v.version = d.current_version
      where d.org_id = $1 and d.entity_id = $2 and d.kind = $3 and d.direction = $4 and d.status <> 'deleted' and v.header->>'partyId' = $5
      order by d.created_at, d.id`,
    [orgId, f.entityId, f.kind, f.direction, f.partyId]);
  return rows.map((r) => ({
    record: {
      id: String(r.id), kind: r.kind as DocumentKind, direction: r.direction as Direction, entityId: String(r.entity_id),
      status: r.status as DocumentStatus, number: r.number === null ? undefined : String(r.number), currentVersion: Number(r.current_version),
      journalIds: (r.journal_ids as string[] | null) ?? [], eventCount: Number(r.event_count), flags: r.flags as DocumentRecord["flags"],
      createdBy: String(r.created_by), createdAt: String(r.created_at),
    },
    version: {
      documentId: String(r.id), version: Number(r.current_version), header: fromJson(String(r.header)), lines: fromJson(String(r.lines)),
      subtotal: BigInt(String(r.subtotal)), savedBy: String(r.saved_by), savedAt: String(r.saved_at),
    },
  }));
}
