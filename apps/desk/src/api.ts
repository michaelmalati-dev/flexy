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

export interface AccessUser extends DeskUser {
  status: "invited" | "active" | "disabled";
  companyName: string | null; lockedUntil: string | null; lastSignIn: string | null;
}
export interface RoleInfo { role: string; kind: "staff" | "client"; actions: string[] }
export interface Policy {
  minPasswordLength: number; maxFailedAttempts: number; lockoutMinutes: number; sessionHours: number; clientSessionHours: number;
}
export interface NewLogin { name: string; email: string; role: string; password: string; partyId?: string }

export const access = {
  users: () => request<{ users: AccessUser[] }>("GET", "/api/access/users").then((r) => r.users),
  companies: () => request<{ companies: { id: string; name: string }[] }>("GET", "/api/access/companies").then((r) => r.companies),
  roles: () => request<{ roles: RoleInfo[]; policy: Policy | null }>("GET", "/api/access/roles"),
  create: (login: NewLogin) => request<{ user: AccessUser }>("POST", "/api/access/users", login),
  setRole: (id: string, role: string) => request<{ ok: true }>("POST", `/api/access/users/${id}/role`, { role }),
  setStatus: (id: string, status: "active" | "disabled") => request<{ ok: true }>("POST", `/api/access/users/${id}/status`, { status }),
  resetPassword: (id: string, password: string) => request<{ ok: true }>("POST", `/api/access/users/${id}/password`, { password }),
  savePolicy: (policy: Partial<Policy>) => request<{ policy: Policy }>("POST", "/api/access/policy", policy).then((r) => r.policy),
  changeMyPassword: (oldPassword: string, newPassword: string) => request<{ ok: true }>("POST", "/api/me/password", { oldPassword, newPassword }),
};

export interface Customer { id: string; name: string; email: string | null; termsDays: number; contacts: number; logins: number; activeLogins: number }
export interface CustomerDetail extends Customer {
  taxId: string | null;
  contactList: { id: string; name: string; email: string | null; phone: string | null; roles: string[] }[];
  addresses: { id: string; kind: "billing" | "shipping"; label: string | null; lines: string[]; city: string | null; region: string | null; postalCode: string | null; country: string; isDefault: boolean }[];
}
export const customers = {
  list: () => request<{ customers: Customer[] }>("GET", "/api/customers").then((r) => r.customers),
  get: (id: string) => request<{ customer: CustomerDetail }>("GET", `/api/customers/${id}`).then((r) => r.customer),
};
