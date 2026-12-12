export interface DeskUser {
  id: string; email: string; name: string;
  kind: "staff" | "client"; role: string; partyId: string | null;
}
export interface Me { user: DeskUser; can: string[]; timeZone?: string; /** A client's company, for the portal header; null for the team. */ company?: string | null }

import type { LeadRow } from "./csv";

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

/** The menu's workspace line and counts (B4 slice 0). A client gets no counts and no people. */
export interface MenuFacts {
  people: number | null;
  counts: { leads?: number; tickets?: number; ideas?: number; bills?: number; expenses?: number };
}
export const menuApi = { facts: () => request<MenuFacts>("GET", "/api/menu") };

/** Hides a suggestion card for the person signed in until the data behind it changes (B3 rule 4). */
export const cardsApi = {
  dismiss: (key: string, fingerprint: string) => request<{ ok: true }>("POST", "/api/cards/dismiss", { key, fingerprint }),
  /** The cards one screen shows the person signed in (B4 slice 2). */
  forScreen: (screen: string, q: Record<string, string | undefined> = {}) => {
    const params = new URLSearchParams({ screen });
    for (const [k, v] of Object.entries(q)) if (v) params.set(k, v);
    return request<{ cards: ScreenCard[] }>("GET", `/api/cards?${params.toString()}`);
  },
  /** A card's own button that sends a request (Workload's "Move it"), as the person pressing it. */
  act: (path: string, body: Record<string, unknown>) => request<unknown>("POST", path, body),
};

/** A button on a card: open a screen (maybe at one thing on it), or send one request. */
export type CardAction = { label: string; go: string; id?: string } | { label: string; post: string; body: Record<string, unknown>; done: string };
/** A suggestion card as the server words it (B3, B4 slice 2). */
export interface ScreenCard {
  key: string; fingerprint: string; kind: string;
  title: string; body: string; because: string;
  actions: CardAction[];
  phoneOnly?: boolean;
  /** Workload's "Ways to fix" (B4 slice 12). */
  fix?: OverloadFix;
}
export interface FixOption { kind: "move" | "details"; toId: string; toName: string; hours: number; skill: string | null; title: string; body: string }
export interface OverloadFix { week: string; weekLabel: string; personId: string; personName: string; itemId: string; itemNumber: number; itemTitle: string; options: FixOption[] }

export interface AccessChange {
  at: string; userId: string; userName: string; byId: string | null; byName: string | null;
  event: "created" | "role" | "disabled" | "enabled" | "password_set"; fromRole: string | null; toRole: string | null;
}
export interface TeamCheck { kind: "bills" | "expenses" | "timesheets" | "ideas"; found: number; label: string; screen: string }

export interface AccessUser extends DeskUser {
  status: "invited" | "active" | "disabled";
  companyName: string | null; lockedUntil: string | null; lastSignIn: string | null; createdAt: string | null;
}
export interface SignInEvent { kind: "signed_in" | "failed" | "login_made"; who: string; email: string; companyName: string | null; count: number; at: string }
export interface AccessOverview {
  clientLogins: number; neverSignedIn: number; activeIn30: number; activeByWeek: number[];
  failed30: number; lastFailedCompany: string | null; companiesWithLogins: number; recent: SignInEvent[];
}
export interface RoleInfo { role: string; kind: "staff" | "client"; actions: string[] }
export interface Policy {
  minPasswordLength: number; maxFailedAttempts: number; lockoutMinutes: number; sessionHours: number; clientSessionHours: number;
}
export interface NewLogin { name: string; email: string; role: string; password: string; partyId?: string }

export const access = {
  users: () => request<{ users: AccessUser[] }>("GET", "/api/access/users").then((r) => r.users),
  overview: () => request<{ overview: AccessOverview }>("GET", "/api/access/overview").then((r) => r.overview),
  /** Recent changes to team logins (B4 slice 13). */
  changes: () => request<{ changes: AccessChange[] }>("GET", "/api/access/changes").then((r) => r.changes),
  /** Separation-of-duties checks over the last 90 days (B4 slice 13). */
  checks: () => request<{ checks: TeamCheck[] }>("GET", "/api/access/checks").then((r) => r.checks),
  companies: () => request<{ companies: { id: string; name: string }[] }>("GET", "/api/access/companies").then((r) => r.companies),
  roles: () => request<{ roles: RoleInfo[]; policy: Policy | null }>("GET", "/api/access/roles"),
  create: (login: NewLogin) => request<{ user: AccessUser }>("POST", "/api/access/users", login),
  setRole: (id: string, role: string) => request<{ ok: true }>("POST", `/api/access/users/${id}/role`, { role }),
  setStatus: (id: string, status: "active" | "disabled") => request<{ ok: true }>("POST", `/api/access/users/${id}/status`, { status }),
  resetPassword: (id: string, password: string) => request<{ ok: true }>("POST", `/api/access/users/${id}/password`, { password }),
  savePolicy: (policy: Partial<Policy>) => request<{ policy: Policy }>("POST", "/api/access/policy", policy).then((r) => r.policy),
  changeMyPassword: (oldPassword: string, newPassword: string) => request<{ ok: true }>("POST", "/api/me/password", { oldPassword, newPassword }),
};

export interface Customer {
  id: string; name: string; email: string | null; termsDays: number; contacts: number; logins: number; activeLogins: number;
  /** The hourly rate in force now, in cents (B1). */
  hourlyRate: { cents: number; isDefault: boolean };
  /** The plan in force now (decision 41). */
  plan: CustomerPlan | null;
}
export interface CustomerPlan { name: string; monthlyCents: number; currency: string; setByName: string | null; setAt: string }
export type CustomerHealth = "good" | "watch" | "at_risk";
export interface CustomerBoardRow extends Customer {
  since: string | null; openTickets: number; health: CustomerHealth; healthNote: string | null; note: string | null; weeks: number[]; lastContact: string | null;
}
export interface CustomerBoard {
  today: string; rows: CustomerBoardRow[]; openTickets: number; addedThisQuarter: number; countHistory: number[];
  monthlyCents: number; monthlyHistory: number[]; books: { month: string; subscriptionsCents: number } | null; needAttention: { id: string; name: string }[];
}
export interface CustomerMoney { owedCents: number; lateCents: number; maxDaysLate: number; paidCount: number; avgDaysLate: number | null }
export interface CustomerProfile {
  since: string | null; health: CustomerHealth; healthNote: string | null; openTickets: number; last90: number; last90Escalated: number; avgFirstReplyMinutes: number | null;
  tickets: { id: string; number: number; subject: string; status: TicketStatus; createdAt: string; replyDueAt: string; fixDueAt: string; firstResponseAt: string | null; devOpen: number; devActive: number }[];
  money: CustomerMoney | null; supportMinutesThisYear: number | null; canChangePlan: boolean;
}
export interface RateInForce { cents: number; currency: string; isDefault: boolean; from: string | null; setByName: string | null; setAt: string | null }
export interface CustomerRate extends RateInForce {
  costCents: number; canChange: boolean;
  history: { cents: number; from: string; setByName: string | null; setAt: string }[];
}
export interface CustomerDetail extends Customer {
  profile: CustomerProfile;
  version: number;
  rate: CustomerRate;
  taxId: string | null;
  contactList: { id: string; name: string; email: string | null; phone: string | null; roles: string[] }[];
  addresses: { id: string; kind: "billing" | "shipping"; label: string | null; lines: string[]; city: string | null; region: string | null; postalCode: string | null; country: string; isDefault: boolean }[];
}
export interface CustomerContactInput { id?: string; name: string; email?: string | null; phone?: string | null; roles: string[] }
export interface BillingAddressInput { lines: string[]; city?: string | null; region?: string | null; postalCode?: string | null; country?: string }
export interface CustomerFields {
  name: string; email?: string | null; taxId?: string | null; termsDays: number;
  contacts: CustomerContactInput[]; billingAddress: BillingAddressInput | null; shippingAddress?: BillingAddressInput | null;
}
export const customers = {
  list: () => request<{ customers: Customer[] }>("GET", "/api/customers").then((r) => r.customers),
  board: () => request<{ board: CustomerBoard }>("GET", "/api/customers/board").then((r) => r.board),
  setPlan: (id: string, requestId: string, name: string | null, monthlyCents: number) =>
    request<{ customer: CustomerDetail }>("POST", `/api/customers/${id}/plan`, { requestId, name, monthlyCents }).then((r) => r.customer),
  get: (id: string) => request<{ customer: CustomerDetail }>("GET", `/api/customers/${id}`).then((r) => r.customer),
  create: (id: string, f: CustomerFields) => request<{ customer: CustomerDetail }>("POST", "/api/customers", { id, ...f }).then((r) => r.customer),
  update: (id: string, requestId: string, expectedVersion: number, f: CustomerFields) =>
    request<{ customer: CustomerDetail }>("POST", `/api/customers/${id}`, { requestId, expectedVersion, ...f }).then((r) => r.customer),
  archive: (id: string, requestId: string, expectedVersion: number) => request<{ ok: true }>("POST", `/api/customers/${id}/archive`, { requestId, expectedVersion }),
  setRate: (id: string, requestId: string, cents: number) => request<{ customer: CustomerDetail }>("POST", `/api/customers/${id}/rate`, { requestId, cents }).then((r) => r.customer),
};

export type Priority = "highest" | "high" | "medium" | "low";
export type TicketStatus = "new" | "open" | "waiting_on_client" | "resolved" | "closed";
export interface Ticket {
  id: string; number: number; subject: string; priority: Priority; status: TicketStatus;
  companyName: string; openedBy: string; createdAt: string; updatedAt: string; resolvedAt: string | null;
  /** A developer is working on it: the client's "Fix in progress" step. */
  inProgress?: boolean;
  // The team's view only.
  /** The number the client sees (its company's own count); `number` is the team's. */
  clientNumber?: number;
  /** When the client last saw it change; the staff Client view shows this, not the team's updatedAt. */
  clientUpdatedAt?: string;
  partyId?: string; assigneeId?: string | null; assigneeName?: string | null;
  replyDueAt?: string; fixDueAt?: string; firstResponseAt?: string | null; replyOverdue?: boolean; fixOverdue?: boolean;
  /** Linked work items (Escalate to dev): not done; in progress or review; done. */
  devOpen?: number; devActive?: number; devDone?: number;
}
export interface TicketMessage { id: string; authorName: string; fromTeam: boolean; mine: boolean; body: string; createdAt: string; visibility?: "client" | "internal" }
export interface TicketEvent { kind: "status" | "priority" | "assignee"; actorName: string; from: string | null; to: string | null; createdAt: string }
/** A work item linked to a ticket by "Escalate to dev" (B4 slice 3). */
export interface LinkedWork { id: string; number: number; title: string; kind: string; status: string }
/** The company behind a ticket: its open tickets, and those of the last 90 days with how many went to dev. */
export interface TicketCustomer { id: string; name: string; openTickets: number; last90: number; last90Escalated: number; plan: CustomerPlan | null; since: string | null }
export interface TicketDetail {
  kind: "client" | "staff"; ticket: Ticket; messages: TicketMessage[]; events?: TicketEvent[]; team?: { id: string; name: string }[];
  work?: LinkedWork[]; customer?: TicketCustomer;
}
export interface TargetPriorityRow { priority: Priority; replyHours: number; fixHours: number; tickets: number; replyOnTime: number | null; fixOnTime: number | null }
export interface TargetsSummary {
  windowDays: number; replyOnTime: number | null; fixOnTime: number | null; avgFirstReplyMinutes: number | null; priorAvgFirstReplyMinutes: number | null;
  replyByWeek: (number | null)[]; fixByWeek: (number | null)[]; avgReplyByWeek: (number | null)[];
  weeks: { label: string; replyOnTime: number | null }[]; byPriority: TargetPriorityRow[];
}
export interface TargetRow { priority: Priority; replyHours: number; fixHours: number; open: number; awaitingReply: number; replyOverdue: number; fixOverdue: number }

const qs = (q: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};

export const ticketsApi = {
  list: (q: { view?: string | undefined; company?: string | undefined; mine?: string | undefined; order?: "client" | undefined }) => request<{ tickets: Ticket[] }>("GET", `/api/tickets${qs(q)}`).then((r) => r.tickets),
  get: (id: string) => request<TicketDetail>("GET", `/api/tickets/${id}`),
  create: (t: { id: string; subject: string; body: string; priority: Priority; partyId?: string }) => request<{ ticket: Ticket }>("POST", "/api/tickets", t).then((r) => r.ticket),
  send: (ticketId: string, m: { id: string; body: string; visibility: "client" | "internal" }) => request<{ message: TicketMessage }>("POST", `/api/tickets/${ticketId}/messages`, m).then((r) => r.message),
  update: (ticketId: string, patch: { status?: TicketStatus; priority?: Priority; assigneeId?: string | null }) => request<{ ticket: Ticket }>("POST", `/api/tickets/${ticketId}`, patch).then((r) => r.ticket),
  targets: () => request<{ targets: TargetRow[] }>("GET", "/api/tickets/targets").then((r) => r.targets),
  targetsSummary: () => request<{ summary: TargetsSummary }>("GET", "/api/tickets/targets/summary").then((r) => r.summary),
};

export type WorkStatus = "todo" | "in_progress" | "review" | "done";
export type WorkKind = "task" | "bug" | "story";
export interface WorkItem {
  id: string; number: number; kind: WorkKind; title: string; description: string | null; status: WorkStatus; priority: Priority;
  assigneeId: string | null; assigneeName: string | null; sprintId: string | null; sprintName: string | null; points: number | null;
  ticketId: string | null; ticketNumber: number | null; createdByName: string; createdAt: string; updatedAt: string; doneAt: string | null;
  projectId: string | null; projectName: string | null;
}
export interface Sprint {
  id: string; name: string; goal: string | null; startsOn: string; endsOn: string; status: "planned" | "active" | "completed";
  items: number; doneItems: number; points: number; donePoints: number;
}
export interface WorkEvent { kind: "status" | "priority" | "assignee" | "sprint"; actorName: string; from: string | null; to: string | null; createdAt: string }
export interface WorkDetail { item: WorkItem; events: WorkEvent[]; team: { id: string; name: string }[]; sprints: Sprint[] }
export interface WorkPatch {
  title?: string; kind?: WorkKind; description?: string | null; status?: WorkStatus; priority?: Priority;
  points?: number | null; assigneeId?: string | null; sprintId?: string | null;
}
export interface NewWorkItem {
  id: string; title: string; kind?: WorkKind; description?: string; priority?: Priority; points?: number | null;
  assigneeId?: string | null; sprintId?: string | null; ticketNumber?: number;
}

/** Worked out on read from the project schedule (decision 13), never stored (B4 slice 8). */
export interface ItemPlan { dueOn: string | null; hoursLeft: number | null; blocks: number; blocked: boolean }
export interface BoardItem extends WorkItem, ItemPlan { waitingDays: number | null; likelyCarryOver: boolean }
export interface SprintFacts {
  id: string; name: string; startsOn: string; endsOn: string; goal: string | null; day: number; length: number;
  points: number; donePoints: number; items: number; doneItems: number; paceLine: number;
  expected: number | null; carryOver: string[]; burndown: number[];
}
export interface BoardView { sprint: SprintFacts | null; items: BoardItem[]; team: { id: string; name: string }[] }
export type Readiness = { state: "ready" } | { state: "needs_estimate" } | { state: "away"; from: string; to: string };
export interface BacklogRowData extends WorkItem { ready: Readiness }
export interface Epic { key: string; projectId: string | null; name: string; total: number; done: number; left: number; percent: number }
export interface CapacityRow { userId: string; name: string; assigned: number; capacity: number | null }
export interface BacklogView {
  epics: Epic[]; capacitySprint: Sprint | null; capacity: CapacityRow[]; capacityTotal: number | null;
  sprints: { sprint: Sprint; items: BacklogRowData[] }[]; backlog: BacklogRowData[]; completed: Sprint[];
  team: { id: string; name: string }[]; canSetCapacity: boolean;
}

export const work = {
  board: () => request<BoardView>("GET", "/api/work/board"),
  backlog: () => request<BacklogView>("GET", "/api/work/backlog"),
  mine: () => request<{ items: (WorkItem & ItemPlan)[] }>("GET", "/api/work/mine").then((r) => r.items),
  setPoints: (userId: string, points: number | null) => request<{ ok: true }>("POST", "/api/workload/points", { userId, points }),
  list: (sprint: string) => request<{ items: WorkItem[] }>("GET", `/api/work/items${qs({ sprint })}`).then((r) => r.items),
  get: (id: string) => request<WorkDetail>("GET", `/api/work/items/${id}`),
  create: (i: NewWorkItem) => request<{ item: WorkItem }>("POST", "/api/work/items", i).then((r) => r.item),
  update: (id: string, patch: WorkPatch) => request<{ item: WorkItem }>("POST", `/api/work/items/${id}`, patch).then((r) => r.item),
  /** Undoes a ticket's "Escalate to dev": the item stays in the backlog without the link (B4 slice 3). */
  unlinkTicket: (id: string, ticketId: string) => request<{ item: WorkItem }>("POST", `/api/work/items/${id}/unlink-ticket`, { ticketId }).then((r) => r.item),
  sprints: () => request<{ sprints: Sprint[] }>("GET", "/api/work/sprints").then((r) => r.sprints),
  createSprint: (s: { id: string; name: string; goal?: string; startsOn: string; endsOn: string }) => request<{ sprint: Sprint }>("POST", "/api/work/sprints", s).then((r) => r.sprint),
  start: (id: string) => request<{ sprint: Sprint }>("POST", `/api/work/sprints/${id}/start`, {}).then((r) => r.sprint),
  complete: (id: string, moveTo: string) => request<{ sprint: Sprint; moved: number }>("POST", `/api/work/sprints/${id}/complete`, { moveTo }),
};

// ---- Time ---------------------------------------------------------------------------

export interface TimeEntry {
  id: string; userId: string; userName: string; workDate: string; minutes: number;
  partyId: string | null; companyName: string | null; workItemId: string | null; workItemNumber: number | null; workItemTitle: string | null;
  ticketId: string | null; ticketNumber: number | null; description: string | null; costMinor: number; currency: string;
  /** B1: when it was logged, and the client rate then in force with the value at it (null for internal time). */
  costRateCents: number; loggedAt: string; clientRateCents: number | null; valueMinor: number | null;
  /** Meetings or admin, for internal time only (B4 slice 1). */
  internalKind: InternalKind | null;
  ticketSubject: string | null; projectName: string | null;
}
export type InternalKind = "meetings" | "admin";
export type SheetStatus = "open" | "submitted" | "approved" | "rejected";
export interface Week {
  weekStart: string; userId: string; userName: string; status: SheetStatus; decidedByName: string | null; decidedAt: string | null; decisionNote: string | null;
  entries: TimeEntry[]; days: number[]; minutes: number; costMinor: number; currency: string;
  submittedAt: string | null;
  /** The hours this person works a week (Workload): 40 unless set. */
  weeklyHours: number;
}
export interface Timer {
  startedAt: string; partyId: string | null; companyName: string | null; workItemId: string | null; workItemNumber: number | null; workItemTitle: string | null;
  ticketId: string | null; ticketNumber: number | null; description: string | null; internalKind: InternalKind | null;
}
export interface PendingSheet { userId: string; userName: string; weekStart: string; submittedAt: string; minutes: number; costMinor: number; currency: string }
export interface ReportRow { key: string; label: string; minutes: number; approvedMinutes: number; costMinor: number; entries: number; productMinutes: number }
export interface ReportPerson { userId: string; name: string; role: string; minutes: number; productMinutes: number; otherMinutes: number; overMinutes: number; missingWeeks: number }
export interface ApprovalRow {
  userId: string; userName: string; role: string; status: SheetStatus; minutes: number; productMinutes: number; supportMinutes: number; internalMinutes: number;
  costMinor: number; weeklyHours: number; submittedAt: string | null; decidedByName: string | null; mine: boolean;
}
export interface Approvals { weekStart: string; rows: ApprovalRow[]; otherWeeks: PendingSheet[]; currency: string }
/** B3 card 6: a project that has used most of its hours. */
export interface ProjectHoursCard {
  kind: "project-hours"; key: string; fingerprint: string; projectId: string; projectName: string;
  usedPct: number; hoursUsed: number; budgetHours: number; progress: number; projectedHours: number | null;
}
export interface ClientHours {
  rows: { key: string; label: string; minutes: number; rates: number[]; valueMinor: number; isDefault: boolean }[];
  minutes: number; valueMinor: number; costMinor: number; costRateCents: number; costRates: number[]; aboveCostMinor: number;
}
export interface TimeReport {
  from: string; to: string; groupBy: string; rows: ReportRow[]; minutes: number; approvedMinutes: number; costMinor: number; currency: string; everyone: boolean;
  clientHours: ClientHours;
  productMinutes: number; supportMinutes: number; previousMinutes: number; capacityMinutes: number;
  people: ReportPerson[]; daily: { day: string; minutes: number; productMinutes: number }[];
}
export interface RateFrom { at: string; cents: number }
export interface TimeChoices {
  customers: { id: string; name: string; rates: RateFrom[] }[]; workItems: { id: string; number: number; title: string }[];
  tickets: { id: string; number: number; subject: string; companyName: string; partyId: string }[];
  defaultRates: RateFrom[]; baseRateCents: number; costRateCents: number; currency: string;
}
export interface TimeTarget { partyId?: string | null; workItemId?: string | null; ticketId?: string | null; description?: string | null; internalKind?: InternalKind | null }

export const time = {
  choices: () => request<TimeChoices>("GET", "/api/time/choices"),
  week: (week: string, user?: string) => request<{ week: Week }>("GET", `/api/time/week${qs({ week, user })}`).then((r) => r.week),
  add: (e: TimeTarget & { id: string; workDate: string; minutes: number }) => request<{ entry: TimeEntry }>("POST", "/api/time/entries", e).then((r) => r.entry),
  update: (id: string, patch: TimeTarget & { workDate?: string; minutes?: number }) => request<{ entry: TimeEntry }>("POST", `/api/time/entries/${id}`, patch).then((r) => r.entry),
  remove: (id: string) => request<{ ok: true }>("POST", `/api/time/entries/${id}/delete`, {}),
  submit: (week: string) => request<{ week: Week }>("POST", "/api/time/submit", { week }).then((r) => r.week),
  pending: () => request<{ sheets: PendingSheet[] }>("GET", "/api/time/pending").then((r) => r.sheets),
  decide: (userId: string, week: string, decision: "approve" | "reject", note?: string) =>
    request<{ week: Week }>("POST", "/api/time/decide", { userId, week, decision, note }).then((r) => r.week),
  timer: () => request<{ timer: Timer | null }>("GET", "/api/time/timer").then((r) => r.timer),
  start: (t: TimeTarget) => request<{ timer: Timer }>("POST", "/api/time/timer/start", t).then((r) => r.timer),
  stop: (id: string, workDate: string) => request<{ entry: TimeEntry }>("POST", "/api/time/timer/stop", { id, workDate }).then((r) => r.entry),
  discard: () => request<{ ok: true }>("POST", "/api/time/timer/discard", {}),
  report: (q: { from: string; to: string; groupBy: string }) => request<{ report: TimeReport }>("GET", `/api/time/report${qs(q)}`).then((r) => r.report),
  /** The report with the suggestion cards that go with it (B3 card 6). */
  reportWithCards: (q: { from: string; to: string; groupBy: string }) => request<{ report: TimeReport; cards: ProjectHoursCard[] }>("GET", `/api/time/report${qs(q)}`),
  approvals: (week?: string) => request<Approvals>("GET", `/api/time/approvals${qs({ week })}`),
};

export type ProjectStatus = "planned" | "active" | "done";
export type ProjectHealth = "on_track" | "at_risk" | "late" | "planned" | "done";
export interface Project {
  id: string; name: string; description: string | null; status: ProjectStatus; health: ProjectHealth;
  ownerId: string | null; ownerName: string | null; partyId: string | null; companyName: string | null;
  startsOn: string | null; targetOn: string | null; budgetHours: number | null;
  items: number; doneItems: number; progress: number; hoursUsed: number; version: number;
  /** B4 slice 5: the short code (decision 41), the people on its work, hours a week for six weeks, open work past its milestone. */
  code: string | null; team: { id: string; name: string }[]; weeklyHours: number[]; overdueItems: number;
}
export interface ProjectItem { id: string; number: number; title: string; status: string; priority: string; assigneeName: string | null; points: number | null }
export interface ProjectTask extends ProjectItem { assigneeId: string | null; milestoneId: string | null; estimateHours: number | null; doneOn: string | null }
export interface ProjectMoney { minutes: number; costCents: number; valueCents: number | null; budgetCostCents: number | null; costPerHourCents: number }
export interface ProjectActivity { at: string; actorName: string; itemNumber: number; itemTitle: string; kind: string; from: string | null; to: string | null }
export interface ProjectDetail {
  project: Project; items: ProjectTask[]; available: ProjectItem[]; money: ProjectMoney | null; activity: ProjectActivity[];
  team: { id: string; name: string }[]; customers: { id: string; name: string }[];
}
export interface ProjectInput {
  name?: string; code?: string | null; description?: string | null; status?: ProjectStatus; ownerId?: string | null; partyId?: string | null;
  startsOn?: string | null; targetOn?: string | null; budgetHours?: number | null; expectedVersion?: number;
}

export const projects = {
  list: (status?: string) => request<{ projects: Project[] }>("GET", `/api/projects${qs({ status })}`).then((r) => r.projects),
  get: (id: string) => request<ProjectDetail>("GET", `/api/projects/${id}`),
  create: (p: ProjectInput & { id: string; name: string }) => request<{ project: Project }>("POST", "/api/projects", p).then((r) => r.project),
  update: (id: string, p: ProjectInput) => request<{ project: Project }>("POST", `/api/projects/${id}`, p).then((r) => r.project),
  addItem: (id: string, workItemId: string) => request<{ project: Project }>("POST", `/api/projects/${id}/items`, { workItemId }).then((r) => r.project),
  removeItem: (id: string, workItemId: string) => request<{ project: Project }>("POST", `/api/projects/${id}/remove-item`, { workItemId }).then((r) => r.project),
  /** Put a work item in a project, move it to another, or take it out (null). */
  moveItem: (workItemId: string, projectId: string | null) => request<{ projectId: string | null }>("POST", `/api/work/items/${workItemId}/project`, { projectId }),
};

export interface ScheduleTask {
  id: string; number: number; title: string; status: string; assigneeName: string | null; hours: number | null; dependsOn: string[];
  done: boolean; estimated: boolean; days: number; startsOn: string; finishesOn: string; slackDays: number; critical: boolean;
}
export interface ProjectSchedule {
  projectId: string; projectName: string; today: string; startsOn: string | null; targetOn: string | null; tasks: ScheduleTask[];
  releaseOn: string | null; baselineReleaseOn: string | null; shiftDays: number; because: string;
}
export const schedule = {
  get: (id: string, slip?: { itemId: string; days: number }) =>
    request<ProjectSchedule>("GET", `/api/schedule/projects/${id}${qs(slip ? { slip: slip.itemId, days: String(slip.days) } : {})}`),
  setEstimate: (itemId: string, hours: number | null) => request<{ ok: true }>("POST", `/api/schedule/items/${itemId}/estimate`, { hours }),
  addLink: (itemId: string, dependsOnId: string) => request<{ ok: true }>("POST", "/api/schedule/links", { itemId, dependsOnId }),
  removeLink: (itemId: string, dependsOnId: string) => request<{ ok: true }>("POST", "/api/schedule/links/remove", { itemId, dependsOnId }),
};

export type LoadBand = "off" | "under" | "ok" | "full" | "over";
export interface LoadCell {
  weekStart: string; capacityHours: number; assignedHours: number; percent: number | null; band: LoadBand;
  items: { id: string; number: number; title: string; hours: number; project: string | null }[];
}
export interface WorkloadPerson {
  id: string; name: string; role: string; skills: string[]; weeklyHours: number; cells: LoadCell[]; unscheduledItems: number; unscheduledHours: number;
  timeOff: { id: string; startsOn: string; endsOn: string; note: string | null }[];
}
export interface Workload { weeks: string[]; people: WorkloadPerson[]; today: string }
export const workload = {
  get: (from?: string) => request<Workload>("GET", `/api/workload${qs({ from })}`),
  setHours: (userId: string, weeklyHours: number) => request<{ ok: true }>("POST", "/api/workload/hours", { userId, weeklyHours }),
  /** A team login's skills (decision 41); partners and owners only. An empty list takes them away. */
  setSkills: (userId: string, skills: string[]) => request<{ skills: string[] }>("POST", "/api/workload/skills", { userId, skills }).then((r) => r.skills),
  addTimeOff: (t: { id: string; userId?: string; startsOn: string; endsOn: string; note?: string }) => request<{ ok: true }>("POST", "/api/workload/time-off", t),
  removeTimeOff: (id: string) => request<{ ok: true }>("POST", `/api/workload/time-off/${id}/remove`, {}),
};

export type UpdateHealth = "on_track" | "at_risk" | "late";
export interface UpdateContent { health: UpdateHealth; summary: string; done: string[]; next: string[]; risks: string[]; decisions: string[] }
export interface WeeklyUpdate extends UpdateContent {
  id: string; weekStart: string; status: "draft" | "published"; createdByName: string; publishedByName: string | null;
  publishedAt: string | null; updatedAt: string; version: number;
}
export interface UpdateStats {
  tasksFinished: number; newTickets: number; hoursLogged: number; projectsActive: number; onTrack: number; atRisk: number; late: number;
  forecast: { projectName: string; forecastOn: string; targetOn: string | null; daysLate: number | null } | null;
}
export interface UpdateDraft { weekStart: string; content: UpdateContent; stats: UpdateStats; existingId: string | null }
export const updates = {
  list: () => request<{ updates: WeeklyUpdate[] }>("GET", "/api/updates").then((r) => r.updates),
  /** The updates and how many people a published one is emailed to (B4 slice 12). */
  listAll: () => request<{ updates: WeeklyUpdate[]; recipients: number }>("GET", "/api/updates"),
  /** A week's numbers, for anyone who can read updates. */
  stats: (week?: string) => request<UpdateStats & { weekStart: string }>("GET", `/api/updates/stats${qs({ week })}`),
  draft: (week?: string) => request<UpdateDraft>("GET", `/api/updates/draft${qs({ week })}`),
  save: (u: UpdateContent & { id: string; weekStart: string; expectedVersion?: number }) => request<{ update: WeeklyUpdate }>("POST", "/api/updates", u).then((r) => r.update),
  publish: (id: string) => request<{ update: WeeklyUpdate }>("POST", `/api/updates/${id}/publish`, {}).then((r) => r.update),
};

export type IdeaStatus = "needs_decision" | "approved" | "parked" | "declined";
export interface IdeaInput { title: string; problem: string; build: string | null; doneWhen: string | null; reach: number; impact: number; sure: number; weeks: number }
export interface Idea extends IdeaInput {
  id: string; status: IdeaStatus; score: number; submittedBy: string; submittedByName: string; createdAt: string; decidedByName: string | null; decidedAt: string | null;
  decisionNote: string | null; workItemNumber: number | null; demand: { tickets: number; clients: number }; version: number;
  tickets: { number: number; subject: string; company: string }[];
}
export const ideas = {
  list: () => request<{ ideas: Idea[] }>("GET", "/api/ideas").then((r) => r.ideas),
  get: (id: string) => request<{ idea: Idea }>("GET", `/api/ideas/${id}`).then((r) => r.idea),
  create: (i: IdeaInput & { id: string; ticketNumbers: number[] }) => request<{ idea: Idea }>("POST", "/api/ideas", i).then((r) => r.idea),
  update: (id: string, i: IdeaInput & { expectedVersion: number }) => request<{ idea: Idea }>("POST", `/api/ideas/${id}`, i).then((r) => r.idea),
  setTickets: (id: string, t: { add?: number[]; remove?: number[] }) => request<{ idea: Idea }>("POST", `/api/ideas/${id}/tickets`, t).then((r) => r.idea),
  decide: (id: string, decision: "approve" | "park" | "decline", note?: string) => request<{ idea: Idea }>("POST", `/api/ideas/${id}/decide`, { decision, note }).then((r) => r.idea),
};

export type MilestoneState = "reached" | "on_track" | "late" | "missed";
export interface RoadmapMilestone {
  id: string; name: string; dueOn: string; state: MilestoneState; reachedOn: string | null; forecastOn: string | null; daysLate: number | null; items: number; doneItems: number;
}
export interface RoadmapProject {
  id: string; name: string; status: "active" | "planned"; health: string; ownerName: string | null; companyName: string | null; code: string | null;
  startsOn: string | null; targetOn: string | null; forecastOn: string | null; daysLate: number | null; because: string;
  milestones: RoadmapMilestone[];
}
export interface Roadmap {
  today: string; from: string; to: string; projects: RoadmapProject[]; lateCount: number; latestTarget: string | null; latestForecast: string | null;
  upcoming: (RoadmapMilestone & { projectId: string; projectName: string })[]; behindCount: number;
}
export interface Milestone {
  id: string; projectId: string; name: string; dueOn: string; state: MilestoneState; reachedOn: string | null; forecastOn: string | null; daysLate: number | null;
  items: { id: string; number: number; title: string; status: string }[]; doneItems: number; markedReached: boolean; version: number;
}
export const milestones = {
  list: (projectId: string) => request<{ milestones: Milestone[] }>("GET", `/api/projects/${projectId}/milestones`).then((r) => r.milestones),
  create: (projectId: string, m: { name: string; dueOn: string; itemIds: string[] }) =>
    request<{ milestone: Milestone }>("POST", `/api/projects/${projectId}/milestones`, { id: crypto.randomUUID(), ...m }).then((r) => r.milestone),
  update: (id: string, patch: { name?: string; dueOn?: string; itemIds?: string[]; reached?: boolean; expectedVersion?: number }) =>
    request<{ milestone: Milestone }>("POST", `/api/milestones/${id}`, patch).then((r) => r.milestone),
  remove: (id: string) => request<{ ok: true }>("POST", `/api/milestones/${id}/delete`, {}),
};
export const roadmap = { get: () => request<Roadmap>("GET", "/api/roadmap") };

export type DealStage = "lead" | "demo" | "trial" | "proposal" | "won" | "lost";
export interface DealInput { company: string; contactName: string | null; contactEmail: string | null; source: string | null; industry: string | null; users: number | null; plan: string | null; monthlyCents: number; score: number | null; scoreNote: string | null; ownerId: string | null }
export interface Deal extends DealInput {
  id: string; currency: string; stage: DealStage; odds: number | null; ownerName: string | null; lastContactOn: string | null; quietDays: number | null;
  lostReason: string | null; createdAt: string; closedAt: string | null; version: number;
  customerId: string | null; customerName: string | null;
}
export interface DealEvent { kind: "created" | "stage" | "contact"; fromStage: DealStage | null; toStage: DealStage | null; note: string | null; actorName: string; createdAt: string }
export interface Pipeline { today: string; deals: Deal[]; forecast: { openDeals: number; monthlyCents: number; weightedCents: number; winRatePct: number | null; closedLast90: number; avgDaysToClose: number | null; avgDaysToClosePrev: number | null; history: { openDeals: number[]; weightedCents: number[] } }; team: { id: string; name: string }[] }
export const deals = {
  pipeline: () => request<Pipeline>("GET", "/api/deals"),
  get: (id: string) => request<{ deal: Deal; events: DealEvent[] }>("GET", `/api/deals/${id}`),
  create: (d: DealInput & { id: string; lastContactOn?: string | null }) => request<{ deal: Deal }>("POST", "/api/deals", d).then((r) => r.deal),
  update: (id: string, d: DealInput & { expectedVersion: number }) => request<{ deal: Deal }>("POST", `/api/deals/${id}`, d).then((r) => r.deal),
  move: (id: string, stage: DealStage, note?: string, customer?: { customerId?: string; newCustomer?: boolean }) =>
    request<{ deal: Deal }>("POST", `/api/deals/${id}/move`, { stage, note, ...customer }).then((r) => r.deal),
  contact: (id: string, note?: string) => request<{ deal: Deal }>("POST", `/api/deals/${id}/contact`, { note }).then((r) => r.deal),
  importLeads: (id: string, rows: LeadRow[]) => request<{ added: number; skipped: { row: number; company: string; reason: string }[] }>("POST", "/api/deals/import", { id, rows }),
};

export interface BookAccount { id: string; code: string; name: string; type: string }
export type InvoiceStatus = "draft" | "owed" | "late" | "part_paid" | "paid" | "voided";
export interface InvoiceRow {
  id: string; number: string | null; customerId: string | null; customerName: string | null; issuedOn: string; dueOn: string | null;
  totalCents: number; openCents: number; status: InvoiceStatus; daysLate: number | null; paidOn: string | null; version: number;
  createdBy: string; createdByName: string | null;
}
export interface InvoiceDetail extends InvoiceRow {
  reference: string | null; memo: string | null;
  lines: { accountId: string | null; accountName: string | null; description: string; quantity: string; unitPrice: string; amountCents: number }[];
  posting: { accountId: string; accountCode: string; accountName: string; debitCents: number; creditCents: number }[];
  payments: { date: string; amountCents: number }[];
}
export interface InvoiceList { today: string; invoices: InvoiceRow[]; owedCents: number; lateCents: number; avgDaysToPay: number | null; paysLate: { customerId: string; avgDaysLate: number; paidCount: number }[] }
export interface InvoiceFields {
  customerId: string; issuedOn: string; dueOn?: string | null; reference?: string | null; memo?: string | null;
  lines: { accountId: string; description: string; quantity: string; unitPrice: string }[];
}
export const books = {
  accounts: () => request<{ revenue: BookAccount[]; expense: BookAccount[] }>("GET", "/api/books/accounts"),
};
export const invoices = {
  list: (status?: string) => request<InvoiceList>("GET", `/api/invoices${status ? `?status=${status}` : ""}`),
  get: (id: string) => request<{ invoice: InvoiceDetail }>("GET", `/api/invoices/${id}`).then((r) => r.invoice),
  createDraft: (id: string, f: InvoiceFields) => request<{ invoice: InvoiceDetail }>("POST", "/api/invoices", { id, ...f }).then((r) => r.invoice),
  updateDraft: (id: string, expectedVersion: number, f: InvoiceFields) => request<{ invoice: InvoiceDetail }>("POST", `/api/invoices/${id}`, { expectedVersion, ...f }).then((r) => r.invoice),
  deleteDraft: (id: string, expectedVersion: number) => request<{ ok: true }>("POST", `/api/invoices/${id}/delete`, { expectedVersion }),
  create: (id: string, expectedVersion: number) => request<{ invoice: InvoiceDetail }>("POST", `/api/invoices/${id}/create`, { expectedVersion }).then((r) => r.invoice),
  void: (id: string, expectedVersion: number) => request<{ invoice: InvoiceDetail }>("POST", `/api/invoices/${id}/void`, { expectedVersion }).then((r) => r.invoice),
  receivePayment: (id: string, p: { id: string; date: string; amountCents: number; reference?: string }) =>
    request<{ invoice: InvoiceDetail }>("POST", `/api/invoices/${id}/payment`, p).then((r) => r.invoice),
};

export type BillStatus = "draft" | "sent_back" | "needs_approval" | "to_pay" | "late" | "part_paid" | "paid" | "voided";
export interface PossibleDuplicate { id: string; number: string | null; reference: string | null; supplierName: string | null; billDate: string; totalCents: number; status: BillStatus; reason: string }
export interface BillRow {
  id: string; number: string | null; supplierId: string | null; supplierName: string | null; reference: string | null; billDate: string; dueOn: string | null;
  totalCents: number; openCents: number; status: BillStatus; daysLate: number | null; paidOn: string | null; version: number;
  enteredBy: string; enteredByName: string | null; approvedByName: string | null; sentBackNote: string | null;
  duplicates: PossibleDuplicate[]; approvalTier: "member" | "partner"; cannotApprove: string | null;
}
export interface BillDetail extends BillRow {
  memo: string | null; lines: InvoiceDetail["lines"]; posting: InvoiceDetail["posting"]; payments: InvoiceDetail["payments"];
  history: { kind: "entered" | "approved" | "sent_back" | "undone" | "duplicate_approved"; note: string | null; actorName: string | null; at: string }[];
}
export interface BillList { today: string; bills: BillRow[]; needsApprovalCount: number; needsApprovalCents: number; toPayCents: number; lateCents: number }
export interface Supplier { id: string; name: string; email: string | null; termsDays: number; defaultAccountId: string | null; defaultAccountName: string | null; version: number; owedCents: number; bills: number; openBills: number; paidThisYearCents: number; type: string | null }
export interface BillFields {
  supplierId: string; reference?: string | null; billDate: string; dueOn?: string | null; memo?: string | null;
  lines: { accountId: string; description: string; quantity: string; unitPrice: string }[];
}
export const bills = {
  list: (view?: string) => request<BillList>("GET", `/api/bills${view ? `?view=${view}` : ""}`),
  get: (id: string) => request<{ bill: BillDetail }>("GET", `/api/bills/${id}`).then((r) => r.bill),
  enter: (id: string, f: BillFields) => request<{ bill: BillDetail }>("POST", "/api/bills", { id, ...f }).then((r) => r.bill),
  update: (id: string, expectedVersion: number, f: BillFields) => request<{ bill: BillDetail }>("POST", `/api/bills/${id}`, { expectedVersion, ...f }).then((r) => r.bill),
  approve: (id: string, expectedVersion: number, approveDuplicate = false) => request<{ bill: BillDetail }>("POST", `/api/bills/${id}/approve`, { expectedVersion, approveDuplicate }).then((r) => r.bill),
  sendBack: (id: string, expectedVersion: number, note: string) => request<{ bill: BillDetail }>("POST", `/api/bills/${id}/send-back`, { expectedVersion, note }).then((r) => r.bill),
  undo: (id: string, expectedVersion: number) => request<{ bill: BillDetail }>("POST", `/api/bills/${id}/undo`, { expectedVersion }).then((r) => r.bill),
  resubmit: (id: string, expectedVersion: number) => request<{ bill: BillDetail }>("POST", `/api/bills/${id}/resubmit`, { expectedVersion }).then((r) => r.bill),
  pay: (id: string, date: string, billIds: string[]) => request<{ paid: BillRow[] }>("POST", "/api/bills/pay", { id, date, billIds }),
  suppliers: () => request<{ suppliers: Supplier[] }>("GET", "/api/suppliers").then((r) => r.suppliers),
  updateSupplier: (id: string, requestId: string, expectedVersion: number, s: { name: string; email: string | null; termsDays: number; defaultAccountId: string | null; type?: string | null }) =>
    request<{ supplier: Supplier }>("POST", `/api/suppliers/${id}`, { requestId, expectedVersion, ...s }).then((r) => r.supplier),
  archiveSupplier: (id: string, requestId: string, expectedVersion: number) => request<{ ok: true }>("POST", `/api/suppliers/${id}/archive`, { requestId, expectedVersion }),
  addSupplier: (s: { id: string; name: string; email?: string | null; termsDays?: number; defaultAccountId?: string | null; type?: string | null }) =>
    request<{ supplier: Supplier }>("POST", "/api/suppliers", s).then((r) => r.supplier),
};

export type ExpenseStatus = "draft" | "sent_back" | "needs_approval" | "on_card" | "card_paid" | "to_pay_back" | "paid_back" | "voided";
export interface Expense {
  id: string; number: string | null; spenderId: string; spenderName: string | null; date: string; description: string;
  accountId: string | null; accountName: string | null; amountCents: number; miles: string | null; owedCents: number; paidWith: "card" | "own"; receipt: string | null;
  status: ExpenseStatus; version: number; enteredByName: string | null; approvedByName: string | null; sentBackNote: string | null; cannotApprove: string | null;
}
export interface ExpenseList {
  today: string; expenses: Expense[]; waitingCount: number; waitingCents: number; toPayBackCents: number; toPayBackPeople: number;
  cardWithoutReceiptCount: number; cardWithoutReceiptCents: number; cardOwedCount: number; cardOwedCents: number; team: { id: string; name: string }[]; thisMonthCount: number;
}
export interface ExpenseFields { spenderId?: string | null; date: string; accountId: string; description: string; amountCents?: number; miles?: string; receipt?: string | null }
export const expenses = {
  list: (view?: string) => request<ExpenseList>("GET", `/api/expenses${view ? `?view=${view}` : ""}`),
  add: (id: string, paidWith: "card" | "own", f: ExpenseFields) => request<{ expense: Expense }>("POST", "/api/expenses", { id, paidWith, ...f }).then((r) => r.expense),
  update: (id: string, expectedVersion: number, f: ExpenseFields) => request<{ expense: Expense }>("POST", `/api/expenses/${id}`, { expectedVersion, ...f }).then((r) => r.expense),
  approve: (id: string, expectedVersion: number) => request<{ expense: Expense }>("POST", `/api/expenses/${id}/approve`, { expectedVersion }).then((r) => r.expense),
  sendBack: (id: string, expectedVersion: number, note: string) => request<{ expense: Expense }>("POST", `/api/expenses/${id}/send-back`, { expectedVersion, note }).then((r) => r.expense),
  resubmit: (id: string, expectedVersion: number) => request<{ expense: Expense }>("POST", `/api/expenses/${id}/resubmit`, { expectedVersion }).then((r) => r.expense),
  setReceipt: (id: string, receipt: string) => request<{ expense: Expense }>("POST", `/api/expenses/${id}/receipt`, { receipt }).then((r) => r.expense),
  payBack: (id: string, date: string, expenseIds: string[]) => request<{ paid: Expense[] }>("POST", "/api/expenses/pay-back", { id, date, expenseIds }),
  payCard: (id: string, date: string, expenseIds?: string[]) => request<{ paid: Expense[]; totalCents: number }>("POST", "/api/expenses/pay-card", { id, date, expenseIds }),
};

export type ReminderStep = "before_due" | "day_1" | "day_14" | "day_30" | "day_60";
export interface CollectionRow {
  invoiceId: string; number: string | null; customerId: string | null; customerName: string | null; dueOn: string; owedCents: number; daysLate: number;
  bucket: string; stepsDone: { step: ReminderStep; on: string; byName: string | null; note: string | null }[];
  notes: { on: string; byName: string | null; text: string }[];
  hold: { reason: string; ticketNumber: number | null; byName: string | null; since: string } | null;
  next: { kind: "due" | "upcoming" | "done" | "on_hold"; step: ReminderStep | null; label: string; on: string | null };
}
export interface Collections {
  today: string; rows: CollectionRow[]; buckets: { id: string; label: string; cents: number }[]; totalCents: number; lateCents: number; onHoldCents: number;
  receivablesCents: number; matchesBooks: boolean; dueNow: number;
}
export const collections = {
  get: () => request<Collections>("GET", "/api/collections"),
  logStep: (invoiceId: string, step: ReminderStep, note?: string, send?: boolean) => request<Collections>("POST", `/api/collections/${invoiceId}/step`, { id: crypto.randomUUID(), step, note, send }),
  note: (invoiceId: string, note: string) => request<Collections>("POST", `/api/collections/${invoiceId}/note`, { id: crypto.randomUUID(), note }),
  hold: (invoiceId: string, reason: string, ticketNumber?: number) => request<Collections>("POST", `/api/collections/${invoiceId}/hold`, { id: crypto.randomUUID(), reason, ticketNumber }),
  release: (invoiceId: string) => request<Collections>("POST", `/api/collections/${invoiceId}/release`, { id: crypto.randomUUID() }),
};

export interface StatementLine { accountId: string; code: string; name: string; cents: number; priorCents: number; months: number[] }
export interface BalanceLine { accountId: string; code: string; name: string; cents: number }
export interface Statements {
  today: string;
  profitAndLoss: {
    from: string; to: string; priorFrom: string; priorTo: string; months: string[]; revenue: StatementLine[]; expenses: StatementLine[];
    revenueCents: number; priorRevenueCents: number; expenseCents: number; priorExpenseCents: number; profitCents: number; priorProfitCents: number;
  };
  balanceSheet: {
    asOf: string; assets: BalanceLine[]; liabilities: BalanceLine[]; equity: BalanceLine[]; profitThisYearCents: number; profitEarlierCents: number;
    totalAssetsCents: number; totalLiabilitiesCents: number; totalEquityCents: number; balanced: boolean;
  };
  cashFlow: {
    accountId: string; from: string; to: string; openingCents: number; closingCents: number; inCents: number; outCents: number; ties: boolean;
    groups: { id: string; label: string; inCents: number; outCents: number }[];
  };
}
export interface AccountLines {
  accountId: string; code: string; name: string; kind: string; from: string; to: string; openingCents: number; closingCents: number; cut: boolean;
  lines: { date: string; journalId: string; journalNo: number; what: string; reversal: boolean; partyName: string | null; description: string | null; debitCents: number; creditCents: number; balanceCents: number }[];
}
export interface BooksOverview {
  today: string; cashCents: number; cashChangeCents: number; owedToUsCents: number; owedToUsLateCents: number; collectionStepsDue: number;
  weOweCents: number; billsToApprove: number; billsToApproveCents: number;
  possibleDuplicates: { billId: string; number: string | null; supplierName: string | null; totalCents: number; matches: string }[];
  expensesWaiting: number; expensesWaitingCents: number; cardWithoutReceipt: number; profitThisMonthCents: number; profitLastMonthCents: number;
  cashAhead: { weekOf: string; inCents: number; outCents: number; endCents: number }[]; cashLow: { weekOf: string; cents: number }; lateNotCountedCents: number;
  history: { on: string; cashCents: number; owedToUsCents: number; weOweCents: number }[]; profitByMonth: number[];
  aging: { id: "not_due" | "d1_30" | "d31_60" | "over_60"; label: string; cents: number; invoices: number }[]; owedInvoices: number; expensesThisMonth: number;
}
const range = (from?: string, to?: string) => qs({ from, to });
export const statements = {
  overview: () => request<BooksOverview>("GET", "/api/books/overview"),
  get: (from?: string, to?: string) => request<Statements>("GET", `/api/statements${range(from, to)}`),
  lines: (accountId: string, from?: string, to?: string) => request<AccountLines>("GET", `/api/books/accounts/${accountId}/lines${range(from, to)}`),
};

export interface Reports {
  today: string;
  window: { days: number; from: string; to: string; priorFrom: string; priorTo: string };
  delivery: {
    itemsDone: number; priorItemsDone: number; pointsDone: number; priorPointsDone: number;
    cycleDays: number | null; priorCycleDays: number | null; reviewDays: number | null; priorReviewDays: number | null;
    sprints: { id: string; name: string; status: "active" | "completed"; points: number; items: number }[];
    burndown: { sprintName: string; startsOn: string; endsOn: string; totalPoints: number; days: { date: string; left: number; ideal: number }[]; expected: number | null } | null;
    weekly: { weekOf: string; cycleDays: number | null; reviewDays: number | null }[];
  };
  support: {
    opened: number; priorOpened: number; solved: number; priorSolved: number;
    perWeek: { weekOf: string; opened: number; solved: number }[];
    solvedWeekly: { weekOf: string; solved: number }[];
    targets: { priority: string; replyHours: number; fixHours: number; tickets: number; replyMet: number; replyCounted: number; fixMet: number; fixCounted: number }[];
  };
  money: {
    rows: { customerId: string | null; customerName: string; revenueCents: number; minutes: number; timeCostCents: number; marginCents: number }[];
    revenueCents: number; timeCostCents: number; marginCents: number; minutes: number;
  } | null;
}
export const reports = { get: (days: number) => request<Reports>("GET", `/api/reports?days=${days}`) };

export interface Overview {
  today: string; name: string;
  cash: { cents: number; changeCents: number; weekly: number[] } | null;
  tickets: { open: number; firstRepliesOnTimePct: number | null; perDay: number[] } | null;
  sprint: { name: string; donePoints: number; points: number; endsOn: string; aheadBy: number; doneByDay: number[] } | null;
  forecast: { projectName: string; forecastOn: string; targetOn: string | null; daysLate: number | null; weeklyHours: number[] } | null;
  slipping: { name: string; forecastOn: string; targetOn: string; daysLate: number; because: string }[];
  overloaded: { name: string; weekStart: string; assignedHours: number; capacityHours: number; items: { number: number; title: string; hours: number }[] }[];
  todayList: { kind: string; title: string; detail: string; page: string; late: boolean }[];
}
export const overview = { get: () => request<Overview>("GET", "/api/overview") };

export interface Settings {
  timeZone: string; today: string; costRateCents: number; currency: string; canChange: boolean;
  defaultClientRate: RateInForce;
  mileageRates: { from: string; perMile: string; inForce: boolean }[] | null;
  holidays: { day: string; name: string; byName: string | null }[];
  closedThrough: string | null; monthEnds: string[];
}
export const settings = {
  closeBooks: (through: string) => request<Settings>("POST", "/api/settings/close", { through }),
  reopenBooks: (through: string | null) => request<Settings>("POST", "/api/settings/reopen", { through }),
  get: () => request<Settings>("GET", "/api/settings"),
  setCostRate: (cents: number) => request<Settings>("POST", "/api/settings/cost-rate", { cents }),
  setDefaultClientRate: (requestId: string, cents: number) => request<Settings>("POST", "/api/settings/client-rate", { requestId, cents }),
  addHoliday: (day: string, name: string) => request<Settings>("POST", "/api/settings/holidays", { day, name }),
  removeHoliday: (day: string) => request<Settings>("POST", "/api/settings/holidays/remove", { day }),
  addMileageRate: (id: string, perMile: string, from: string) => request<Settings>("POST", "/api/settings/mileage-rates", { id, perMile, from }),
};

export interface OutboxRow {
  id: string; kind: string; toEmail: string; toName: string | null; subject: string; body: string;
  status: "queued" | "sent" | "failed"; attempts: number; lastError: string | null; createdAt: string; sentAt: string | null;
  nextAttemptAt: string | null;
}
export interface Outbox { configured: boolean; from: string | null; queued: number; failed: number; sentThisWeek: number; retrying: number; waiting: number; rows: OutboxRow[]; stopped: { reason: string; at: string } | null }
export const outbox = {
  list: (status?: string) => request<Outbox>("GET", `/api/outbox${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  send: () => request<{ sent: number; failed: number; retrying: number; configured: boolean; stopped?: string }>("POST", "/api/outbox/send"),
  retry: (id: string) => request<Outbox>("POST", "/api/outbox/retry", { id }),
};
