// Every application transaction runs as the restricted role flexy_app
// (issue #22). The connection may log in as the database owner, but inside
// the transaction it has only flexy_app's grants: row-level security scopes
// every read and write to one organization, posted rows can't be updated or
// deleted, and no trigger can be switched off. Migrations still run as the
// owner, outside these transactions.

import type { Id } from "@flexy/ledger";
import type { SqlClient, SqlPool } from "./pg-store";

export const APP_ROLE = "flexy_app";

/** Begin a transaction on `c` as the application role, scoped to `orgId`. */
export async function beginAppTransaction(c: SqlClient, orgId: Id, readOnly = false): Promise<void> {
  await c.query(readOnly ? "begin read only" : "begin");
  await c.query(`set local role ${APP_ROLE}`);
  await c.query("select set_config('app.org_id', $1, true)", [orgId]);
}

/** Run `work` in one application transaction: commit on success, roll back on error. */
export async function appTransaction<T>(
  pool: SqlPool, orgId: Id, work: (c: SqlClient) => Promise<T>, options: { readOnly?: boolean } = {},
): Promise<T> {
  const c = await pool.connect();
  try {
    await beginAppTransaction(c, orgId, options.readOnly ?? false);
    const result = await work(c);
    await c.query("commit");
    return result;
  } catch (e) {
    try { await c.query("rollback"); } catch { /* connection gone */ }
    throw e;
  } finally {
    c.release();
  }
}
