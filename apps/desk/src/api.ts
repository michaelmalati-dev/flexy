export interface DeskUser {
  id: string; email: string; name: string;
  kind: "staff" | "client"; role: string; partyId: string | null;
}
export interface Me { user: DeskUser; can: string[] }

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method, credentials: "same-origin",
    headers: method === "GET" ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? "ERROR", data.message ?? "Something went wrong.");
  return data as T;
}

export const api = {
  me: () => request<Me>("GET", "/api/me"),
  signIn: (email: string, password: string) => request<Me>("POST", "/api/sign-in", { email, password }),
  signOut: () => request<{ ok: true }>("POST", "/api/sign-out", {}),
};
