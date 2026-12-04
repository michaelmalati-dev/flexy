// Every application transaction runs as the restricted role flexy_app
// (issue #22). Inside the transaction the store's SQL has only flexy_app's
// grants: row-level security scopes every read and write to one
// organization, posted rows can't be updated or deleted, and triggers can't
// be switched off.
//
// This guards against mistakes in the stores' fixed SQL (a missing
// `where org_id`), not against hostile SQL on the same connection: RESET ROLE
// returns to the login role, and app.org_id can be set again. So the API
// should log in as a role that owns nothing and is only a member of
// flexy_app, and the org ID passed to the stores must come from the
// authenticated session. See docs/database-roles.md.

import type { Id } from "@flexy/ledger";
import type { SqlClient, SqlPool } from "./pg-store";

export const APP_ROLE = "flexy_app";

/**
 * Begin a transaction on `c` as the application role, scoped to `orgId`.
 *
 * Read-only work runs at REPEATABLE READ, so every statement in it reads one
 * snapshot ("readers use one snapshot"; LED-14, #23 L1). At the default READ
 * COMMITTED each statement sees whatever committed just before it: the
 * invariant reader could load the journals, then a balance cache that
 * already includes a posting those journals don't. A read-only transaction
 * at this level takes no extra locks and can't fail to serialize.
 */
export async function beginAppTransaction(c: SqlClient, orgId: Id, readOnly = false): Promise<void> {
  await c.query(readOnly ? "begin isolation level repeatable read read only" : "begin");
  await c.query(`set local role ${APP_ROLE}`);
  // Dates are read back as text, which Postgres writes in the session's
  // DateStyle. Pinned for this transaction, as app.org_id is, so a date reads
  // as YYYY-MM-DD whatever the server or role default (LED-2, LED-11), and a
  // transaction pooler that shares sessions can't carry it to another.
  await c.query("select set_config('app.org_id', $1, true), set_config('datestyle', 'ISO, MDY', true)", [orgId]);
}

/** Run `work` in one application transaction: commit on success, roll back on error. */
export async function appTransaction<T>(
  pool: SqlPool, orgId: Id, work: (c: SqlClient) => Promise<T>, options: { readOnly?: boolean } = {},
): Promise<T> {
  const c = await pool.connect();
  let broken = false;
  try {
    await beginAppTransaction(c, orgId, options.readOnly ?? false);
    const result = await work(c);
    await c.query("commit");
    return result;
  } catch (e) {
    // A connection whose rollback fails may still hold the role: don't pool it.
    try { await c.query("rollback"); } catch { broken = true; }
    throw e;
  } finally {
    c.release(broken ? true : undefined);
  }
}
