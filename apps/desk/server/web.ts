// Adapts createApi's plain request→response function to the standard web
// Request and Response, which is what a Netlify Function receives. The routes
// and every rule stay in packages/desk; this only reads the request and writes
// the answer, with the same limits as the Node dev server.

import type { ApiRequest, ApiResponse } from "@flexy/desk";

export const MAX_BODY_BYTES = 64 * 1024;
/** A lead import carries up to 500 rows, so it may be larger (QA M11). */
export const MAX_IMPORT_BODY_BYTES = 1024 * 1024;
export const maxBodyBytes = (path: string): number => (path === "/api/deals/import" ? MAX_IMPORT_BODY_BYTES : MAX_BODY_BYTES);
export const TOO_LARGE = { error: "TOO_LARGE", message: "That's too much to send at once. Split it into smaller parts." };

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export function toWebHandler(api: (req: ApiRequest) => Promise<ApiResponse>): (req: Request) => Promise<Response> {
  return async (req) => {
    try {
      const url = new URL(req.url);
      let body: unknown = undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        const limit = maxBodyBytes(url.pathname);
        const declared = Number(req.headers.get("content-length") ?? 0);
        if (declared > limit) return jsonResponse(413, TOO_LARGE);
        const text = await req.text();
        if (new TextEncoder().encode(text).length > limit) return jsonResponse(413, TOO_LARGE);
        if (text) {
          try { body = JSON.parse(text); } catch { return jsonResponse(400, { error: "BAD_REQUEST" }); }
        }
      }
      const headers: Record<string, string | undefined> = {};
      req.headers.forEach((v, k) => { headers[k] = v; });
      // The same-site check compares Origin with the host; take it from the URL when the platform sends none.
      headers.host = headers.host ?? url.host;
      const r = await api({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body });
      return jsonResponse(r.status, r.body, r.headers);
    } catch {
      return jsonResponse(500, { error: "SERVER_ERROR" });
    }
  };
}
