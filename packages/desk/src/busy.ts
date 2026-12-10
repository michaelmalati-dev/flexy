// Short leases on things being changed (desk_busy, migration 0068).
//
// A lease is taken in a short transaction that commits before the work starts,
// so no connection waits on another while the ledger posts on its own
// connections. Several are taken together, in id order, in one transaction: if
// any is already held, none is taken and the caller is refused, since someone
// else is changing that thing right now. A lease left behind by a crash expires
// after BUSY_SECONDS.
//
// Used for bills and expenses (QA round 3, M-1, M-2) and for a customer while it
// is archived or one of its logins is switched back on (QA round 3, L-2).

import { randomUUID } from "node:crypto";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";

/** How long a lease lasts if its holder never lets go. */
export const BUSY_SECONDS = 60;

/** The lease table is Desk's own bookkeeping, kept under the staff scope whoever's request takes the lease. */
function leaseTx<T>(pool: SqlPool, orgId: string, work: (c: SqlClient) => Promise<T>): Promise<T> {
  return appTransaction(pool, orgId, async (c) => {
    await c.query("select set_config('app.desk_scope', 'staff', true)");
    return work(c);
  });
}

/** Runs work holding a lease on each id; calls onBusy (which throws) if any is already held. */
export async function whileBusy<T>(pool: SqlPool, orgId: string, ids: readonly string[], work: () => Promise<T>, onBusy: () => never): Promise<T> {
  const token = randomUUID();
  const sorted = [...new Set(ids)].sort();
  await leaseTx(pool, orgId, async (c) => {
    for (const id of sorted) {
      const r = await c.query(
        `insert into desk_busy (org_id, subject_id, token, until) values ($1, $2, $3, now() + make_interval(secs => $4))
         on conflict (org_id, subject_id) do update set token = excluded.token, until = excluded.until where desk_busy.until <= now()
         returning subject_id`, [orgId, id, token, BUSY_SECONDS]);
      if (!r.rows.length) onBusy();
    }
  });
  try {
    return await work();
  } finally {
    await leaseTx(pool, orgId, (c) => c.query("delete from desk_busy where org_id = $1 and token = $2", [orgId, token]));
  }
}
