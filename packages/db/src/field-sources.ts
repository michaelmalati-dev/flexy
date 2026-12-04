// Defaults and the accuracy count on Postgres (migration 0048). Dimension
// defaults are setup: loaded with it and replaced whole, set by set, inside a
// command's commit. Suggestion outcomes are written just before an approval's
// posting and read back only where that posting exists (countedOutcomes).

import type { DimensionDefaults, Id, InMemoryLedgerStore } from "@flexy/ledger";
import type { Direction, DocumentKind, DocumentVersion, SuggestionOutcome } from "@flexy/documents";
import { fromJson } from "./json";
import type { SqlClient } from "./pg-store";

type Row = Record<string, unknown>;
const str = (v: unknown): string => String(v);
const opt = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));

/** Every set of dimension defaults, into the setup snapshot. */
export async function loadDimensionDefaults(q: (sql: string) => Promise<Row[]>, s: InMemoryLedgerStore): Promise<void> {
  const sets = new Map<string, DimensionDefaults & { values: Record<Id, Id> }>();
  for (const r of await q(`select account_id, entity_id, principal_id, dimension_id, value_id from dimension_default
                            where org_id = $1 order by account_id, entity_id, principal_id, dimension_id`)) {
    const key = [r.account_id, r.entity_id, r.principal_id].map((x) => x ?? "").join("|");
    let set = sets.get(key);
    if (!set) {
      set = {
        ...(r.account_id !== null ? { accountId: str(r.account_id) } : {}), ...(r.entity_id !== null ? { entityId: str(r.entity_id) } : {}),
        ...(r.principal_id !== null ? { principalId: str(r.principal_id) } : {}), values: {},
      };
      sets.set(key, set);
    }
    set.values[str(r.dimension_id)] = str(r.value_id);
  }
  for (const set of sets.values()) s.setDimensionDefaults(set);
}

/** Replaces one set of defaults with the one given. No values removes it. */
export async function saveDimensionDefaults(c: SqlClient, orgId: Id, d: DimensionDefaults): Promise<void> {
  await c.query(
    `delete from dimension_default where org_id = $1 and account_id is not distinct from $2::uuid
        and entity_id is not distinct from $3::uuid and principal_id is not distinct from $4::uuid`,
    [orgId, d.accountId ?? null, d.entityId ?? null, d.principalId ?? null]);
  for (const [dimensionId, valueId] of Object.entries(d.values)) {
    await c.query(
      `insert into dimension_default (org_id, account_id, entity_id, principal_id, dimension_id, value_id) values ($1, $2, $3, $4, $5, $6)`,
      [orgId, d.accountId ?? null, d.entityId ?? null, d.principalId ?? null, dimensionId, valueId]);
  }
}

/** A party's approved documents of one type in one entity, at their current versions, most recent first. */
export async function partyHistory(
  c: SqlClient, orgId: Id, f: { entityId: Id; partyId: Id; kind: DocumentKind; direction: Direction; limit: number },
): Promise<DocumentVersion[]> {
  const { rows } = await c.query(
    `select v.document_id, v.version, v.header::text as header, v.lines::text as lines, v.subtotal, v.saved_by,
            to_char(v.saved_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as saved_at
       from document d
       join document_version v on v.org_id = d.org_id and v.document_id = d.id and v.version = d.current_version
      where d.org_id = $1 and d.entity_id = $2 and d.kind = $3 and d.direction = $4 and d.status = 'approved'
        and v.header->>'partyId' = $5
      order by v.header->>'documentDate' desc, d.created_at desc, d.id desc
      limit $6`,
    [orgId, f.entityId, f.kind, f.direction, f.partyId, f.limit]);
  return rows.map((r) => ({
    documentId: str(r.document_id), version: Number(r.version), header: fromJson(str(r.header)), lines: fromJson(str(r.lines)),
    subtotal: BigInt(str(r.subtotal)), savedBy: str(r.saved_by), savedAt: str(r.saved_at),
  }));
}

/** Keeps outcomes judged at an approval; the same one twice is kept once. */
export async function saveOutcomes(c: SqlClient, orgId: Id, outcomes: readonly SuggestionOutcome[]): Promise<void> {
  for (const o of outcomes) {
    await c.query(
      `insert into suggestion_outcome (org_id, suggestion_id, document_id, entity_id, party_id, kind, direction, approval_key, approval_hash,
                                       event_count, version, line_no, field, source, rule_id, template_id, model_version, suggested, approved,
                                       outcome, recorded_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       on conflict (org_id, suggestion_id, approval_key, approval_hash) do nothing`,
      [orgId, o.suggestionId, o.documentId, o.entityId, o.partyId ?? null, o.kind, o.direction, o.approvalKey, o.approvalHash,
       o.eventCount, o.version, o.lineNo, o.field, o.source, o.ruleId ?? null, o.templateId ?? null, o.modelVersion ?? null,
       o.suggested, o.approved ?? null, o.outcome, o.recordedAt]);
  }
}

/**
 * The outcomes that count, as `countedOutcomes` reads them in memory: of
 * approvals whose posting exists under the same key and hash, and of each
 * suggestion only its latest; then those of this entity or party.
 */
export async function loadOutcomes(c: SqlClient, orgId: Id, f: { entityId?: Id; partyId?: Id }): Promise<SuggestionOutcome[]> {
  const { rows } = await c.query(
    `select * from (
       select distinct on (o.suggestion_id) o.*, to_char(o.recorded_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as recorded
         from suggestion_outcome o
         join posting p on p.org_id = o.org_id and p.key_scope = 'natural' and p.request_key = o.approval_key and p.request_hash = o.approval_hash
        where o.org_id = $1
        order by o.suggestion_id, o.event_count desc
     ) latest
     where ($2::uuid is null or entity_id = $2) and ($3::uuid is null or party_id = $3)
     order by recorded, suggestion_id`,
    [orgId, f.entityId ?? null, f.partyId ?? null]);
  return rows.map((r) => ({
    suggestionId: str(r.suggestion_id), documentId: str(r.document_id), entityId: str(r.entity_id), partyId: opt(r.party_id),
    kind: r.kind as DocumentKind, direction: r.direction as Direction, approvalKey: str(r.approval_key), approvalHash: str(r.approval_hash),
    eventCount: Number(r.event_count), version: Number(r.version), lineNo: Number(r.line_no), field: str(r.field),
    source: r.source as SuggestionOutcome["source"], ruleId: opt(r.rule_id), templateId: opt(r.template_id), modelVersion: opt(r.model_version),
    suggested: str(r.suggested), approved: opt(r.approved), outcome: r.outcome as SuggestionOutcome["outcome"], recordedAt: str(r.recorded),
  }));
}
