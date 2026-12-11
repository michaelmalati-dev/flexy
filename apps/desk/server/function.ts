// The Netlify Function behind /api/*: the same createApi as the dev server.
//
//   DESK_DATABASE_URL  the API's login (docs/database-roles.md: a member of flexy_app that owns nothing).
//                      Never the owner's URL, and not Netlify's own NETLIFY_DATABASE_URL, which is the owner.
//   DESK_ORG_ID        the one organization this deployment serves (from configuration, never from a request)
//   DESK_TIME_ZONE     optional: the company's time zone for "today" (default America/Chicago)
//   DESK_RESEND_API_KEY, DESK_MAIL_FROM, DESK_SITE_URL  optional: email through Resend (packages/desk/src/mail.ts);
//                      the scheduled function desk-mail.ts sends the outbox every five minutes
//
// Until both are set the function answers 503 and says so, and the sign-in page shows that error.

import { createApi, isTimeZone, siteUrlProblem } from "@flexy/desk";
import type { SqlPool } from "@flexy/db";
import { createDeskPool } from "./pool";
import { createServices } from "./services";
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
  const tz = env.DESK_TIME_ZONE?.trim();
  if (tz && !isTimeZone(tz)) {
    return async () => new Response(
      JSON.stringify({ error: "NOT_CONFIGURED", message: `Taper Desk's time zone setting (DESK_TIME_ZONE "${tz}") isn't a time zone it knows. Use a name like America/Chicago.` }),
      { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }
  const site = env.DESK_SITE_URL?.trim();
  const siteProblem = site ? siteUrlProblem(site) : null;
  if (siteProblem) {
    return async () => new Response(
      JSON.stringify({ error: "NOT_CONFIGURED", message: `Taper Desk's site address setting isn't right: ${siteProblem}` }),
      { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }
  // One small pool per warm function instance: a function holds few connections, and the database is shared.
  const pool: SqlPool = createDeskPool({ connectionString: url, max: 3, idleTimeoutMillis: 10_000 });
  const { auth, services } = createServices(pool, orgId);
  const api = createApi(auth, { secureCookies: true, allowedOrigins: [] }, services);
  return toWebHandler(api);
}
