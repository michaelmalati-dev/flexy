// The Netlify Function behind /api/*: the same createApi as the dev server.
//
//   DESK_DATABASE_URL  the API's login (docs/database-roles.md: a member of flexy_app that owns nothing).
//                      Never the owner's URL, and not Netlify's own NETLIFY_DATABASE_URL, which is the owner.
//   DESK_ORG_ID        the one organization this deployment serves (from configuration, never from a request)
//
// Until both are set the function answers 503 and says so, and the sign-in page shows that error.

import pg from "pg";
import { DeskAuth, DeskCustomers, DeskTickets, DeskTime, DeskWork, createApi } from "@flexy/desk";
import type { SqlPool } from "@flexy/db";
import { toWebHandler } from "./web";

type Env = Record<string, string | undefined>;

export function createDeskFunction(env: Env): (req: Request) => Promise<Response> {
  const url = env.DESK_DATABASE_URL;
  const orgId = env.DESK_ORG_ID;
  if (!url || !orgId) {
    return async () => new Response(
      JSON.stringify({ error: "NOT_CONFIGURED", message: "Taper Desk isn't set up on this site yet." }),
      { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }
  // One small pool per warm function instance: a function holds few connections, and the database is shared.
  const pool = new pg.Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10_000 }) as unknown as SqlPool;
  const api = createApi(new DeskAuth(pool, orgId), { secureCookies: true, allowedOrigins: [] },
    { customers: new DeskCustomers(pool, orgId), tickets: new DeskTickets(pool, orgId), work: new DeskWork(pool, orgId), time: new DeskTime(pool, orgId) });
  return toWebHandler(api);
}
