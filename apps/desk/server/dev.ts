// A small Node server for the Desk API. It is only a wrapper: the routes live
// in packages/desk (createApi), so a Netlify Function can call the same code.
//
//   DATABASE_URL  the API's login (docs/database-roles.md: a member of flexy_app that owns nothing)
//   DESK_ORG_ID   the one organization this deployment serves. It comes from
//                 configuration, never from a request.
//   PORT          default 8787
//   DESK_ALLOWED_ORIGINS  development only: comma-separated origins besides this host (default the Vite dev server)

import { createServer } from "node:http";
import { TOO_LARGE, maxBodyBytes } from "./web";
import pg from "pg";
import { checkSiteUrl, createApi } from "@flexy/desk";
import { createServices } from "./services";
import type { SqlPool } from "@flexy/db";

const url = process.env.DATABASE_URL;
const orgId = process.env.DESK_ORG_ID;
if (!url || !orgId) {
  console.error("Set DATABASE_URL and DESK_ORG_ID.");
  process.exit(1);
}

try { checkSiteUrl(); } catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 10 }) as unknown as SqlPool;
const production = process.env.NODE_ENV === "production";
// Development: the Vite dev server is another origin. Production is same-site only.
const allowedOrigins = production ? [] : (process.env.DESK_ALLOWED_ORIGINS ?? "http://localhost:5173").split(",").map((o) => o.trim()).filter(Boolean);
const { auth, services } = createServices(pool, orgId);
const api = createApi(auth, { secureCookies: production, allowedOrigins }, services);

createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > maxBodyBytes(new URL(req.url ?? "/", "http://x").pathname)) { res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify(TOO_LARGE)); return; }
      chunks.push(chunk as Buffer);
    }
    let body: unknown = undefined;
    const text = Buffer.concat(chunks).toString("utf8");
    if (text) {
      try { body = JSON.parse(text); } catch { res.writeHead(400, { "content-type": "application/json" }).end('{"error":"BAD_REQUEST"}'); return; }
    }
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(", ") : v;
    const url = new URL(req.url ?? "/", "http://x");
    const r = await api({ method: req.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body });
    res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
    res.end(JSON.stringify(r.body));
  } catch {
    res.writeHead(500, { "content-type": "application/json" }).end('{"error":"SERVER_ERROR"}');
  }
}).listen(Number(process.env.PORT ?? 8787), () => console.log("Desk API on port", process.env.PORT ?? 8787));
