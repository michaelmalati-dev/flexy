// Run by pool.test.ts in its own process: ends one of the pool's connections
// from outside, then checks the pool still answers. Exits 0 when it does.

import pg from "pg";
import { appTransaction } from "@flexy/db";
import { createDeskPool } from "../server/pool";

const url = process.env.DATABASE_URL!;
const scenario = process.argv[2];
const pool = createDeskPool({ connectionString: url, max: 2 });
const admin = new pg.Client({ connectionString: url });
await admin.connect();
const end = (pid: number) => admin.query("select pg_terminate_backend($1)", [pid]);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (scenario === "in-use") {
  const c = await pool.connect();
  const pid = (await c.query("select pg_backend_pid() as pid")).rows[0].pid as number;
  const slow = c.query("select pg_sleep(10)").then(() => "finished", (e: Error) => `failed: ${e.message}`);
  await pause(200);
  await end(pid);
  console.log(`the query ${await slow}`);
  c.release(true);
} else if (scenario === "idle") {
  const c = await pool.connect();
  const pid = (await c.query("select pg_backend_pid() as pid")).rows[0].pid as number;
  c.release();
  await end(pid);
  await pause(500);
} else {
  const pids: number[] = [];
  const work = appTransaction(pool, "00000000-0000-0000-0000-000000000000", async (c) => {
    pids.push((await c.query("select pg_backend_pid() as pid")).rows[0].pid as number);
    await c.query("select pg_sleep(10)");
  }).then(() => "finished", (e: Error) => `failed: ${e.message}`);
  await pause(300);
  await end(pids[0]!);
  console.log(`the transaction ${await work}`);
}
await pause(200);
const n = (await pool.query("select 1 as n")).rows[0].n;
console.log(n === 1 ? "still serving" : "wrong answer");
await admin.end();
await pool.end();
