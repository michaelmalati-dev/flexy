// The Taper Desk web API as one plain function: request in, response out. A
// Netlify Function, a Node server and the tests all call the same function, so
// moving hosts changes the wrapper and nothing else.
//
// The session token travels only in an HttpOnly cookie, so page scripts never
// see it. Posts must be JSON from the same site (a cross-site form can send
// neither), and answer a wrong password and an unknown email alike.

import { DeskAuth, DeskAuthError } from "./auth";
import { actionsOf } from "./permissions";

export interface ApiRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: unknown;
}
export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const COOKIE = "desk_session";

function cookieOf(headers: ApiRequest["headers"], name: string): string | undefined {
  for (const part of (headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): ApiResponse =>
  ({ status, body, headers: { "cache-control": "no-store", ...headers } });

export interface ApiOptions {
  secureCookies: boolean;
  /**
   * Origins, besides the API's own host, that may post to it, such as the
   * Vite dev server's http://localhost:5173. Leave empty in production.
   */
  allowedOrigins?: string[];
}

export function createApi(auth: DeskAuth, options: ApiOptions) {
  const setCookie = (token: string, maxAgeSeconds: number) =>
    `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${options.secureCookies ? "; Secure" : ""}`;

  return async function handle(req: ApiRequest): Promise<ApiResponse> {
    const method = req.method.toUpperCase();
    if (method !== "GET") {
      const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (type !== "application/json") return json(415, { error: "BAD_REQUEST", message: "Send JSON." });
      const origin = req.headers.origin;
      if (origin) {
        let host = "";
        try { host = new URL(origin).host; } catch { /* refused below */ }
        const allowed = host !== "" && (host === req.headers.host || (options.allowedOrigins ?? []).includes(origin));
        if (!allowed) return json(403, { error: "FORBIDDEN", message: "Cross-site request refused." });
      }
    }
    try {
      if (method === "POST" && req.path === "/api/sign-in") {
        const b = (req.body ?? {}) as { email?: unknown; password?: unknown };
        if (typeof b.email !== "string" || typeof b.password !== "string") return json(400, { error: "BAD_REQUEST", message: "Email and password are required." });
        const s = await auth.signIn(b.email, b.password);
        const seconds = Math.max(1, Math.floor((s.expiresAt.getTime() - Date.now()) / 1000));
        return json(200, { user: s.user, can: actionsOf(s.user) }, { "set-cookie": setCookie(s.token, seconds) });
      }
      if (method === "POST" && req.path === "/api/sign-out") {
        const token = cookieOf(req.headers, COOKIE);
        if (token) await auth.signOut(token);
        return json(200, { ok: true }, { "set-cookie": setCookie("", 0) });
      }
      if (method === "GET" && req.path === "/api/me") {
        const token = cookieOf(req.headers, COOKIE);
        const user = token ? await auth.authenticate(token) : null;
        if (!user) return json(401, { error: "SIGNED_OUT", message: "Sign in to continue." });
        return json(200, { user, can: actionsOf(user) });
      }
      return json(404, { error: "NOT_FOUND", message: "No such page." });
    } catch (e) {
      if (e instanceof DeskAuthError) {
        if (e.code === "INVALID_CREDENTIALS") return json(401, { error: e.code, message: e.message });
        if (e.code === "ACCOUNT_LOCKED") {
          return json(429, { error: e.code, message: e.message }, e.retryAfterSeconds ? { "retry-after": String(e.retryAfterSeconds) } : {});
        }
        return json(400, { error: e.code, message: e.message });
      }
      return json(500, { error: "SERVER_ERROR", message: "Something went wrong. Try again." });
    }
  };
}
