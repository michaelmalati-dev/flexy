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

export type Priority = "highest" | "high" | "medium" | "low";
export type TicketStatus = "new" | "open" | "waiting_on_client" | "resolved" | "closed";
export interface Ticket {
  id: string; number: number; subject: string; priority: Priority; status: TicketStatus;
  companyName: string; openedBy: string; createdAt: string; updatedAt: string; resolvedAt: string | null;
  // The team's view only.
  partyId?: string; assigneeId?: string | null; assigneeName?: string | null;
  replyDueAt?: string; fixDueAt?: string; firstResponseAt?: string | null; replyOverdue?: boolean; fixOverdue?: boolean;
}
export interface TicketMessage { id: string; authorName: string; fromTeam: boolean; mine: boolean; body: string; createdAt: string; visibility?: "client" | "internal" }
export interface TicketEvent { kind: "status" | "priority" | "assignee"; actorName: string; from: string | null; to: string | null; createdAt: string }
export interface TicketDetail { kind: "client" | "staff"; ticket: Ticket; messages: TicketMessage[]; events?: TicketEvent[]; team?: { id: string; name: string }[] }
export interface TargetRow { priority: Priority; replyHours: number; fixHours: number; open: number; awaitingReply: number; replyOverdue: number; fixOverdue: number }

const qs = (q: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};

export const ticketsApi = {
  list: (q: { view?: string | undefined; company?: string | undefined; mine?: string | undefined }) => request<{ tickets: Ticket[] }>("GET", `/api/tickets${qs(q)}`).then((r) => r.tickets),
  get: (id: string) => request<TicketDetail>("GET", `/api/tickets/${id}`),
  create: (t: { id: string; subject: string; body: string; priority: Priority; partyId?: string }) => request<{ ticket: Ticket }>("POST", "/api/tickets", t).then((r) => r.ticket),
  send: (ticketId: string, m: { id: string; body: string; visibility: "client" | "internal" }) => request<{ message: TicketMessage }>("POST", `/api/tickets/${ticketId}/messages`, m).then((r) => r.message),
  update: (ticketId: string, patch: { status?: TicketStatus; priority?: Priority; assigneeId?: string | null }) => request<{ ticket: Ticket }>("POST", `/api/tickets/${ticketId}`, patch).then((r) => r.ticket),
  targets: () => request<{ targets: TargetRow[] }>("GET", "/api/tickets/targets").then((r) => r.targets),
};
