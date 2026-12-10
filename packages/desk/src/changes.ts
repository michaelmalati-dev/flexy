// Who changed a bill, an expense or an idea (migration 0065). Whoever changed
// one can't approve or decide it, the same as whoever entered it: otherwise one
// person could edit an amount (or swap a receipt, or rewrite an idea's scores)
// and then approve their own change. The table is append only, so it is also
// the history of receipt changes.

import type { SqlClient } from "@flexy/db";

export type ChangeSubject = "bill" | "expense" | "idea";
export type ChangeKind = "edited" | "receipt" | "resubmitted";

export async function recordChange(c: SqlClient, orgId: string, kind: ChangeSubject, subjectId: string, actorId: string, what: ChangeKind, detail: string | null = null): Promise<void> {
  await c.query(
    "insert into desk_change (org_id, subject_kind, subject_id, actor_id, what, detail) values ($1, $2, $3, $4, $5, $6)",
    [orgId, kind, subjectId, actorId, what, detail === null ? null : detail.slice(0, 1000)]);
}

/** Everyone who changed each of these items (edits and receipts; resubmitting changes nothing). */
export async function changers(c: SqlClient, kind: ChangeSubject, ids: readonly string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!ids.length) return out;
  const { rows } = await c.query(
    "select subject_id, actor_id from desk_change where subject_kind = $1 and subject_id = any($2::uuid[]) and what <> 'resubmitted'", [kind, ids]);
  for (const r of rows) {
    const k = String(r.subject_id);
    if (!out.has(k)) out.set(k, new Set());
    out.get(k)!.add(String(r.actor_id));
  }
  return out;
}
