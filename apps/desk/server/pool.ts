// The API's Postgres pool (QA round 4, M-8). The database can end any of its
// connections: a restart, a failover, an idle timeout or pg_terminate_backend.
// pg reports that as an "error" event on the pool (an idle connection) or on
// the connection itself (one a request is using). An "error" event nobody
// listens to ends the Node process, so the API went down with the connection.
// Here both are listened to: the request using that connection fails (500),
// the connection is dropped instead of being reused, and the server keeps
// serving with a fresh one.

import pg from "pg";
import type { SqlPool } from "@flexy/db";

export type Logger = (message: string) => void;

/** A pool that survives the database ending a connection. */
export function createDeskPool(config: pg.PoolConfig, log: Logger = (m) => console.error(m)): pg.Pool & SqlPool {
  const pool = new pg.Pool({
    // A connection left open in a transaction ends instead of holding locks for every other request.
    idle_in_transaction_session_timeout: 60_000,
    ...config,
  });
  const report = (where: string) => (e: Error & { code?: string }) => log(`Database connection ${where} ended: ${e.code ? `${e.code} ` : ""}${e.message}`);
  pool.on("error", report("(idle)"));
  // A connection in use: its query rejects on its own, and the transaction code drops it rather than pooling it again.
  pool.on("connect", (client) => { client.on("error", report("(in use)")); });
  return pool as pg.Pool & SqlPool;
}
