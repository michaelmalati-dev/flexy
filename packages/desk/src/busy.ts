// Short leases on things being changed (desk_busy, migration 0068).
//
// A lease is taken in a short transaction that commits before the work starts,
// so no connection waits on another while the ledger posts on its own
// connections. Several are taken together, in id order, in one transaction: if
// any is already held, none is taken and the caller is refused, since someone
// else is changing that thing right now. A lease left behind by a crash expires
// after BUSY_SECONDS.
//
// Used for bills and expenses (QA round 3, M-1, M-2), for a customer while it
// is archived or one of its logins is switched back on (QA round 3, L-2), and
// for an invoice while a payment is recorded on it or it is voided (QA round 4,
// C-1). Those two wait their turn for a moment instead of being refused at
// once, so the second one runs its checks after the first has finished.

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

const HELD = Symbol("held");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs work holding a lease on each id. If any is already held, calls onBusy
 * (which throws); with waitMs, first tries again for up to that long.
 */
export async function whileBusy<T>(pool: SqlPool, orgId: string, ids: readonly string[], work: () => Promise<T>, onBusy: () => never, options: { waitMs?: number } = {}): Promise<T> {
  const token = randomUUID();
  const sorted = [...new Set(ids)].sort();
  const take = () => leaseTx(pool, orgId, async (c) => {
    for (const id of sorted) {
      const r = await c.query(
        `insert into desk_busy (org_id, subject_id, token, until) values ($1, $2, $3, now() + make_interval(secs => $4))
         on conflict (org_id, subject_id) do update set token = excluded.token, until = excluded.until where desk_busy.until <= now()
         returning subject_id`, [orgId, id, token, BUSY_SECONDS]);
      // Thrown so the transaction rolls back any lease already taken in it.
      if (!r.rows.length) throw HELD;
    }
  });
  const deadline = Date.now() + (options.waitMs ?? 0);
  for (let attempt = 0; ; attempt++) {
    try { await take(); break; } catch (e) {
      if (e !== HELD) throw e;
      if (Date.now() >= deadline) onBusy();
      await pause(Math.min(20 + attempt * 10, 100));
    }
  }
  try {
    return await work();
  } finally {
    await leaseTx(pool, orgId, (c) => c.query("delete from desk_busy where org_id = $1 and token = $2", [orgId, token]));
  }
}
