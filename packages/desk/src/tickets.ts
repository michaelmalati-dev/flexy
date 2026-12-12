// Help tickets and the client chat.
//
// A ticket belongs to one customer company. The team sees every ticket; a
// client login sees only its own company's tickets, and of their messages only
// the ones written for the client. Internal notes and the change history never
// leave the team.
//
// Every transaction here sets app.desk_scope ('staff' or the client's company
// id), so the database's own policy (migration 0045) narrows each read and
// write to that company as well. Client answers are built field by field from
// an allow-list, never by passing a row through.
//
// Ticket and message ids come from the caller, so sending the same request
// twice (a double click, a retry after a lost answer) adds nothing new.

import { customersSince, plansNow, type CustomerPlan } from "./customer-board";
import { deskTimeZone } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";
import { addBusinessHours } from "./business-hours";
import { activeTeam, mailText, queueMail, ticketTeam } from "./mail";

/** Tickets a client company's logins may open in an hour. */
export const CLIENT_TICKETS_PER_HOUR = 10;
/** Messages one client login may write in any CLIENT_WINDOW_MS (QA round 1, M1). */
export const CLIENT_WINDOW_MS = 10 * 60_000;
export const CLIENT_MESSAGES_PER_WINDOW = 30;
export const PRIORITIES = ["highest", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const STATUSES = ["new", "open", "waiting_on_client", "resolved", "closed"] as const;
export type TicketStatus = (typeof STATUSES)[number];
export type Visibility = "client" | "internal";

/** Response targets by priority, in hours (decided in the handoff, Dec 9). */
export const TARGETS: Record<Priority, { replyHours: number; fixHours: number }> = {
  highest: { replyHours: 1, fixHours: 8 },
  high: { replyHours: 4, fixHours: 24 },
  medium: { replyHours: 8, fixHours: 72 },
  low: { replyHours: 24, fixHours: 168 },
};

const OPEN: TicketStatus[] = ["new", "open", "waiting_on_client"];
const DONE: TicketStatus[] = ["resolved", "closed"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a client may see of a ticket. */
export interface ClientTicket {
  id: string;
  /** For a client, its company's own count (#1, #2, ...); for the team, the one number across all companies. */
  number: number;
  subject: string;
  priority: Priority;
  status: TicketStatus;
  companyName: string;
  openedBy: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  /** True while a developer is working on it (linked work in progress or review): the client's "Fix in progress" step. Says nothing more about the work (B4 slice 11). */
  inProgress: boolean;
}

/** What the team sees. */
export interface StaffTicket extends ClientTicket {
  /** The number the client sees: its company's own count. `number` is the team's number across all companies. */
  clientNumber: number;
  /** When the client last saw the ticket change (client_activity_at): what "Updated …" says in the client's portal. Team-only activity (internal notes) doesn't move it. */
  clientUpdatedAt: string;
  partyId: string;
  assigneeId: string | null;
  assigneeName: string | null;
  replyDueAt: string;
  fixDueAt: string;
  firstResponseAt: string | null;
  replyOverdue: boolean;
  fixOverdue: boolean;
  /** Work items linked to it by "Escalate to dev" (B4 slice 3): not done, and of those in progress or in review; done. */
  devOpen: number;
  devActive: number;
  devDone: number;
}

/** A work item linked to a ticket, for the ticket page's Dev work card. */
export interface LinkedWork { id: string; number: number; title: string; kind: string; status: string }

/** The company behind a ticket, for the ticket page's customer card. */
export interface TicketCustomer {
  id: string; name: string; openTickets: number; last90: number; last90Escalated: number;
  /** The plan in force (decision 41) and when the ledger recorded the customer (B4 slice 4). */
  plan: CustomerPlan | null; since: string | null;
}

export interface TicketMessage {
  id: string;
  authorName: string;
  fromTeam: boolean;
  mine: boolean;
  body: string;
  createdAt: string;
  /** Present for the team only. */
  visibility?: Visibility;
}

export interface TicketEvent {
  kind: "status" | "priority" | "assignee";
  actorName: string;
  from: string | null;
  to: string | null;
  createdAt: string;
}

export type TicketDetail =
  | { kind: "client"; ticket: ClientTicket; messages: TicketMessage[] }
  | { kind: "staff"; ticket: StaffTicket; messages: TicketMessage[]; events: TicketEvent[]; team: { id: string; name: string }[]; work: LinkedWork[]; customer: TicketCustomer };

export interface TicketFilter {
  view?: "open" | "done" | "all";
  partyId?: string;
  mine?: boolean;
  /** In the client's order (client_activity_at), as the staff Client view shows it (decision 42; QA round 6, R6-12). */
  clientOrder?: boolean;
}

/** One priority's last 30 days on the Targets screen (B4 slice 10). `null` where nothing was counted. */
export interface TargetPriorityRow {
  priority: Priority;
  replyHours: number;
  fixHours: number;
  tickets: number;
  replyOnTime: number | null;
  fixOnTime: number | null;
}
/** The Targets screen's four number cards and chart: the last 30 days, worked out on read from the tickets. */
export interface TargetsSummary {
  windowDays: number;
  /** Share of first replies on time and of fixes on time, whole percent; null with nothing counted. */
  replyOnTime: number | null;
  fixOnTime: number | null;
  /** Minutes from opening to the first reply, averaged; null with no replied ticket. */
  avgFirstReplyMinutes: number | null;
  priorAvgFirstReplyMinutes: number | null;
  /** Six weekly points, oldest first, each null with nothing counted that week. */
  replyByWeek: (number | null)[];
  fixByWeek: (number | null)[];
  avgReplyByWeek: (number | null)[];
  /** The last four weeks for the bar chart: the label is the Monday-style start day of the week, as "Nov 9". */
  weeks: { label: string; replyOnTime: number | null }[];
  byPriority: TargetPriorityRow[];
}

export interface TargetRow {
  priority: Priority;
  replyHours: number;
  fixHours: number;
  open: number;
  awaitingReply: number;
  replyOverdue: number;
  fixOverdue: number;
}

type Row = Record<string, unknown>;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(v as string).toISOString());
const isoOrNull = (v: unknown) => (v == null ? null : iso(v));
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => {
  throw new DeskAuthError(code, message);
};

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== "string" || v.trim() === "") fail("BAD_INPUT", `Enter the ${field}.`);
  const t = (v as string).trim();
  if (t.length > max) fail("BAD_INPUT", `The ${field} can be at most ${max} characters.`);
  return t;
}
function id(v: unknown, what: string): string {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
}
function priority(v: unknown): Priority {
  if (!PRIORITIES.includes(v as Priority)) fail("BAD_INPUT", "Priority must be highest, high, medium or low.");
  return v as Priority;
}

const TICKET_SQL = `
  select t.*, p.name as company_name, c.name as opened_by, a.name as assignee_name, dv.dev_open, dv.dev_active, dv.dev_done
    from desk_ticket t
    join party p on p.id = t.party_id and p.org_id = t.org_id
    join desk_person c on c.id = t.created_by and c.org_id = t.org_id
    left join desk_person a on a.id = t.assignee_id and a.org_id = t.org_id
    left join lateral (
      select count(*) filter (where w.status <> 'done') as dev_open,
             count(*) filter (where w.status in ('in_progress', 'review')) as dev_active,
             count(*) filter (where w.status = 'done') as dev_done
        from desk_work_item w where w.ticket_id = t.id and w.org_id = t.org_id) dv on true`;

export class DeskTickets {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {}

  // ---- the scope ------------------------------------------------------------

  private tx<T>(by: DeskUser, work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    const scope = by.kind === "staff" ? "staff" : by.partyId;
    if (!scope) fail("ROLE_NOT_ALLOWED", "This login has no company.");
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }

  /**
   * The company holidays, read in a team transaction of their own: a client's
   * session can't read the holidays table, and response targets skip holidays
   * whoever opens the ticket.
   */
  private holidays(): Promise<string[]> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      return (await c.query("select day::text as day from desk_holiday")).rows.map((r) => String(r.day));
    }, { readOnly: true });
  }

  /** When a ticket's reply and fix fall due: its targets in business hours from when it was opened (decision 34). */
  private dueTimes(created: Date, prio: Priority, holidays: readonly string[]): { reply: Date; fix: Date } {
    const t = TARGETS[prio];
    return { reply: addBusinessHours(created, t.replyHours, holidays), fix: addBusinessHours(created, t.fixHours, holidays) };
  }

  /**
   * The emails a message sends (decision 35): a team reply goes to the client
   * who opened the ticket; a client's reply goes to whoever has the ticket, or
   * the team when nobody does. Internal notes send nothing.
   */
  private async mailFor(c: SqlClient, t: Row, by: DeskUser, body: string, team: readonly { id: string; name: string; email: string; role: string }[]): Promise<void> {
    const company = String((await c.query("select name from party where id = $1", [t.party_id])).rows[0]?.name ?? "A client");
    if (by.kind === "staff") {
      // The client who opened it hears; on a ticket the team opened for the
      // company (QA round 2, Low), the company's client admins do.
      const ticket = { id: t.id as string, clientNumber: t.client_number as number, subject: t.subject as string, company };
      const opener = (await c.query("select name, email from desk_user where id = $1 and kind = 'client' and status = 'active'", [t.created_by])).rows[0];
      const to = opener ? [opener] : (await c.query(
        "select name, email from desk_user where kind = 'client' and party_id = $1 and role = 'client_admin' and status = 'active' order by name", [t.party_id])).rows;
      const m = mailText.teamReply(ticket, by.name, body, !!opener);
      await queueMail(c, this.orgId, to.map((x) => ({ kind: "ticket_reply" as const, to: { email: String(x.email), name: String(x.name) }, ...m, refId: t.id as string })));
    } else {
      // Only members and above hear about client replies: a ticket assigned to a
      // viewer (allowed before QA round 2) goes to the team instead.
      const people = ticketTeam(team);
      const assignee = people.find((x) => x.id === t.assignee_id);
      const to = assignee ? [assignee] : people;
      const m = mailText.clientReply({ id: t.id as string, number: t.number as number, subject: t.subject as string, company }, by.name, body);
      await queueMail(c, this.orgId, to.map((x) => ({ kind: "ticket_client_reply" as const, to: { email: x.email, name: x.name }, ...m, refId: t.id as string })));
    }
  }

  /** A client's company, for the code's own filter; null for the team. */
  private own(by: DeskUser): string | null {
    return by.kind === "staff" ? null : by.partyId;
  }

  private requireView(by: DeskUser): void {
    const ok = by.kind === "staff" ? can(by, "tickets:view_all") : can(by, "portal:view_own");
    if (!ok) fail("ROLE_NOT_ALLOWED", "You can't see tickets.");
  }

  // ---- shaping answers --------------------------------------------------------

  private clientTicket(r: Row): ClientTicket {
    return {
      // A client sees its company's own count; the team's number is set in staffTicket.
      id: r.id as string, number: r.client_number as number, subject: r.subject as string,
      priority: r.priority as Priority, status: r.status as TicketStatus,
      companyName: r.company_name as string, openedBy: r.opened_by as string,
      createdAt: iso(r.created_at), updatedAt: iso(r.client_activity_at), resolvedAt: isoOrNull(r.resolved_at),
      inProgress: Number(r.dev_active ?? 0) > 0,
    };
  }

  private staffTicket(r: Row): StaffTicket {
    const now = this.now().getTime();
    const firstResponse = r.first_response_at == null ? null : new Date(r.first_response_at as string).getTime();
    const resolved = r.resolved_at == null ? null : new Date(r.resolved_at as string).getTime();
    const replyDue = new Date(r.reply_due_at as string).getTime();
    const fixDue = new Date(r.fix_due_at as string).getTime();
    return {
      ...this.clientTicket(r),
      number: r.number as number,
      clientNumber: r.client_number as number,
      updatedAt: iso(r.last_activity_at),
      clientUpdatedAt: iso(r.client_activity_at),
      partyId: r.party_id as string,
      assigneeId: (r.assignee_id as string | null) ?? null,
      assigneeName: (r.assignee_name as string | null) ?? null,
      replyDueAt: iso(r.reply_due_at), fixDueAt: iso(r.fix_due_at),
      firstResponseAt: isoOrNull(r.first_response_at),
      replyOverdue: (firstResponse ?? now) > replyDue,
      fixOverdue: (resolved ?? now) > fixDue,
      devOpen: Number(r.dev_open ?? 0), devActive: Number(r.dev_active ?? 0), devDone: Number(r.dev_done ?? 0),
    };
  }

  private shape(by: DeskUser, r: Row): ClientTicket | StaffTicket {
    return by.kind === "staff" ? this.staffTicket(r) : this.clientTicket(r);
  }

  // ---- reading ------------------------------------------------------------------

  async list(by: DeskUser, filter: TicketFilter = {}): Promise<(ClientTicket | StaffTicket)[]> {
    this.requireView(by);
    const statuses = filter.view === "done" ? DONE : filter.view === "all" ? [...STATUSES] : OPEN;
    const staff = by.kind === "staff";
    // A client's own company only, whatever the filter asks for.
    const party = staff ? (filter.partyId ? id(filter.partyId, "company") : null) : by.partyId;
    const mine = staff && filter.mine ? by.id : null;
    return this.tx(by, async (c) => {
      const { rows } = await c.query(
        `${TICKET_SQL}
          where t.status = any($1) and ($2::uuid is null or t.party_id = $2) and ($3::uuid is null or t.assignee_id = $3)
          order by ${staff && !filter.clientOrder ? "t.last_activity_at" : "t.client_activity_at"} desc, t.number desc
          limit 500`,
        [statuses, party, mine]);
      return rows.map((r) => this.shape(by, r));
    }, true).then((list) => this.withProgress(by, list));
  }

  /**
   * A client can't read the team's work items, so "a developer is on it" is
   * looked up as the team, for the tickets the client's own company already
   * sees, and kept to one yes or no (B4 slice 11).
   */
  private async withProgress<T extends ClientTicket | StaffTicket>(by: DeskUser, list: T[]): Promise<T[]> {
    if (by.kind === "staff" || list.length === 0) return list;
    const ids = list.map((t) => t.id);
    const active = await appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      const { rows } = await c.query("select distinct ticket_id from desk_work_item where ticket_id = any($1::uuid[]) and status in ('in_progress', 'review')", [ids]);
      return new Set(rows.map((r) => r.ticket_id as string));
    }, { readOnly: true });
    return list.map((t) => ({ ...t, inProgress: active.has(t.id) }));
  }

  async get(ticketId: string, by: DeskUser): Promise<TicketDetail> {
    const d = await this.getRaw(ticketId, by);
    if (d.kind !== "client") return d;
    return { ...d, ticket: (await this.withProgress(by, [d.ticket]))[0]! };
  }

  private async getRaw(ticketId: string, by: DeskUser): Promise<TicketDetail> {
    this.requireView(by);
    const tid = id(ticketId, "ticket");
    return this.tx(by, async (c) => {
      const { rows } = await c.query(`${TICKET_SQL} where t.id = $1 and ($2::uuid is null or t.party_id = $2)`, [tid, this.own(by)]);
      // Another company's ticket reads as missing, not as forbidden.
      if (!rows[0]) fail("NOT_FOUND", "No such ticket.");
      const m = await c.query(
        `select m.id, m.author_id, m.visibility, m.body, m.created_at, u.name as author_name, u.kind as author_kind
           from desk_ticket_message m join desk_person u on u.id = m.author_id and u.org_id = m.org_id
          where m.ticket_id = $1 ${by.kind === "staff" ? "" : "and m.visibility = 'client' and m.party_id = $2"}
          order by m.seq`, by.kind === "staff" ? [tid] : [tid, this.own(by)]);
      const messages: TicketMessage[] = m.rows.map((r) => ({
        id: r.id as string, authorName: r.author_name as string, fromTeam: r.author_kind === "staff",
        mine: r.author_id === by.id, body: r.body as string, createdAt: iso(r.created_at),
        ...(by.kind === "staff" ? { visibility: r.visibility as Visibility } : {}),
      }));
      if (by.kind !== "staff") return { kind: "client", ticket: this.clientTicket(rows[0]!), messages };
      const e = await c.query(
        `select e.kind, e.from_value, e.to_value, e.created_at, u.name as actor_name
           from desk_ticket_event e join desk_user u on u.id = e.actor_id and u.org_id = e.org_id
          where e.ticket_id = $1 order by e.id`, [tid]);
      const team = await c.query("select id, name from desk_user where kind = 'staff' and status = 'active' and role <> 'viewer' order by lower(name)");
      const w = await c.query("select id, number, title, kind, status from desk_work_item where ticket_id = $1 order by number", [tid]);
      const ticket = this.staffTicket(rows[0]!);
      // The company's tickets: open now, and opened in the last 90 days with how many of those went to dev.
      const k = await c.query(
        `select count(*) filter (where t.status = any($2)) as open,
                count(*) filter (where t.created_at > $3) as last90,
                count(*) filter (where t.created_at > $3 and exists (select 1 from desk_work_item w where w.ticket_id = t.id and w.org_id = t.org_id)) as escalated
           from desk_ticket t where t.party_id = $1`, [ticket.partyId, OPEN, new Date(this.now().getTime() - 90 * 86_400_000)]);
      return {
        kind: "staff", ticket, messages,
        work: w.rows.map((r) => ({ id: r.id as string, number: r.number as number, title: r.title as string, kind: r.kind as string, status: r.status as string })),
        customer: {
          id: ticket.partyId, name: ticket.companyName, openTickets: Number(k.rows[0]!.open), last90: Number(k.rows[0]!.last90), last90Escalated: Number(k.rows[0]!.escalated),
          plan: (await plansNow(c)).get(ticket.partyId) ?? null, since: (await customersSince(c)).get(ticket.partyId) ?? null,
        },
        events: e.rows.map((r) => ({
          kind: r.kind as TicketEvent["kind"], actorName: r.actor_name as string,
          from: (r.from_value as string | null) ?? null, to: (r.to_value as string | null) ?? null, createdAt: iso(r.created_at),
        })),
        team: team.rows.map((r) => ({ id: r.id as string, name: r.name as string })),
      };
    }, true);
  }

  /** Open tickets against the response targets, per priority. Team only. */
  async targets(by: DeskUser): Promise<TargetRow[]> {
    if (by.kind !== "staff" || !can(by, "tickets:view_all")) fail("ROLE_NOT_ALLOWED", "You can't see the targets.");
    return this.tx(by, async (c) => {
      const { rows } = await c.query(
        `select priority,
                count(*) as open,
                count(*) filter (where first_response_at is null) as awaiting_reply,
                count(*) filter (where coalesce(first_response_at, $2) > reply_due_at) as reply_overdue,
                count(*) filter (where $2 > fix_due_at) as fix_overdue
           from desk_ticket where status = any($1) group by priority`, [OPEN, this.now()]);
      return PRIORITIES.map((p) => {
        const r = rows.find((x) => x.priority === p);
        return {
          priority: p, ...TARGETS[p],
          open: Number(r?.open ?? 0), awaitingReply: Number(r?.awaiting_reply ?? 0),
          replyOverdue: Number(r?.reply_overdue ?? 0), fixOverdue: Number(r?.fix_overdue ?? 0),
        };
      });
    }, true);
  }

  /**
   * The last 30 days of response targets (B4 slice 10): a reply counts as on time
   * when it came by its due time, and a ticket still unanswered past its due time
   * counts as missed; fixes the same. Clocks and due times are the ticket's own
   * (decision 34), so nothing is re-derived here. Team only.
   */
  async targetsSummary(by: DeskUser): Promise<TargetsSummary> {
    if (by.kind !== "staff" || !can(by, "tickets:view_all")) fail("ROLE_NOT_ALLOWED", "You can't see the targets.");
    const nowMs = this.now().getTime();
    const DAY = 86_400_000;
    return this.tx(by, async (c) => {
      const { rows } = await c.query(
        `select priority, created_at, first_response_at, reply_due_at, resolved_at, fix_due_at
           from desk_ticket where created_at >= $1 and created_at <= $2`, [new Date(nowMs - 42 * DAY).toISOString(), new Date(nowMs).toISOString()]);
      const t = (v: unknown) => (v == null ? null : new Date(v as string).getTime());
      type Row = { priority: Priority; made: number; reply: number | null; replyDue: number; fixed: number | null; fixDue: number };
      const all: Row[] = rows.map((r) => ({ priority: r.priority as Priority, made: t(r.created_at)!, reply: t(r.first_response_at), replyDue: t(r.reply_due_at)!, fixed: t(r.resolved_at), fixDue: t(r.fix_due_at)! }));
      const replyCount = (r: Row): 0 | 1 | null => (r.reply !== null ? (r.reply <= r.replyDue ? 1 : 0) : nowMs > r.replyDue ? 0 : null);
      const fixCount = (r: Row): 0 | 1 | null => (r.fixed !== null ? (r.fixed <= r.fixDue ? 1 : 0) : nowMs > r.fixDue ? 0 : null);
      const pct = (list: Row[], f: (r: Row) => 0 | 1 | null): number | null => {
        const counted = list.map(f).filter((x): x is 0 | 1 => x !== null);
        return counted.length ? Math.round((100 * counted.reduce<number>((a, b) => a + b, 0)) / counted.length) : null;
      };
      const avgMin = (list: Row[]): number | null => {
        const m = list.filter((r) => r.reply !== null).map((r) => Math.max(0, r.reply! - r.made) / 60_000);
        return m.length ? Math.round(m.reduce((a, b) => a + b, 0) / m.length) : null;
      };
      const inWindow = (from: number, to: number) => all.filter((r) => r.made > from && r.made <= to);
      const last30 = inWindow(nowMs - 30 * DAY, nowMs), prior30 = inWindow(nowMs - 60 * DAY, nowMs - 30 * DAY);
      const week = (i: number) => inWindow(nowMs - (i + 1) * 7 * DAY, nowMs - i * 7 * DAY); // i = 0 is the latest seven days
      const six = [5, 4, 3, 2, 1, 0].map(week);
      const fmt = (ms: number) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: deskTimeZone() }).format(new Date(ms));
      return {
        windowDays: 30, replyOnTime: pct(last30, replyCount), fixOnTime: pct(last30, fixCount),
        avgFirstReplyMinutes: avgMin(last30), priorAvgFirstReplyMinutes: avgMin(prior30),
        replyByWeek: six.map((w) => pct(w, replyCount)), fixByWeek: six.map((w) => pct(w, fixCount)), avgReplyByWeek: six.map(avgMin),
        weeks: [3, 2, 1, 0].map((i) => ({ label: fmt(nowMs - (i + 1) * 7 * DAY), replyOnTime: pct(week(i), replyCount) })),
        byPriority: PRIORITIES.map((p) => {
          const mine = last30.filter((r) => r.priority === p);
          return { priority: p, ...TARGETS[p], tickets: mine.length, replyOnTime: pct(mine, replyCount), fixOnTime: pct(mine, fixCount) };
        }),
      };
    }, true);
  }

  // ---- writing ------------------------------------------------------------------

  /**
   * Open a ticket with its first message. A client opens one for its own
   * company (any company named in the request is ignored); the team names the
   * company and the ticket starts as answered.
   */
  async create(by: DeskUser, input: { id: unknown; partyId?: unknown; subject: unknown; priority?: unknown; body: unknown }): Promise<ClientTicket | StaffTicket> {
    const staff = by.kind === "staff";
    if (!(staff ? can(by, "tickets:reply") : can(by, "portal:create_ticket"))) fail("ROLE_NOT_ALLOWED", "You can't open tickets.");
    const tid = id(input.id, "ticket");
    const partyId = staff ? id(input.partyId, "company") : by.partyId!;
    const subject = text(input.subject, "subject", 200);
    const prio = input.priority === undefined ? "medium" : priority(input.priority);
    const body = text(input.body, "message", 10000);
    const holidays = await this.holidays();
    const team = staff ? [] : await activeTeam(this.pool, this.orgId);

    return this.tx(by, async (c) => {
      const again = await this.retried(c, by, tid);
      if (again) return again;
      const company = await c.query(
        `select 1 from party p join party_role r on r.party_id = p.id and r.org_id = p.org_id and r.role = 'customer'
          where p.id = $1 and not p.archived`, [partyId]);
      if (!company.rows[0]) fail("UNKNOWN_COMPANY", "No such customer.");
      if (!staff) {
        // A new ticket's first message is a client message too (QA round 4, M-9): a login at its message
        // limit can't keep writing (and emailing the team) by opening new tickets instead.
        await this.clientMessageLimit(c, by, this.now());
        await this.clientFlood(c, partyId);
      }
      // The shared number is the team's (migration 0070, QA round 4, L-7): taken as the team, then back to this scope.
      if (!staff) await c.query("select set_config('app.desk_scope', 'staff', true)");
      const n = await c.query(
        `insert into desk_ticket_counter (org_id, last_number) values ($1, 1)
           on conflict (org_id) do update set last_number = desk_ticket_counter.last_number + 1
         returning last_number`, [this.orgId]);
      if (!staff) await c.query("select set_config('app.desk_scope', $1, true)", [partyId]);
      const cn = await c.query(
        `insert into desk_ticket_client_counter (org_id, party_id, last_number) values ($1, $2, 1)
           on conflict (org_id, party_id) do update set last_number = desk_ticket_client_counter.last_number + 1
         returning last_number`, [this.orgId, partyId]);
      const now = this.now();
      const due = this.dueTimes(now, prio, holidays);
      const inserted = await c.query(
        `insert into desk_ticket (id, org_id, number, client_number, party_id, subject, priority, status, created_by, created_at,
                                  reply_due_at, fix_due_at, first_response_at, last_activity_at, client_activity_at)
         values ($1, $2, $3, $13, $4, $5, $6, $7, $8, $9, $10, $11, $12, $9, $9)
         on conflict (id) do nothing returning id`,
        [tid, this.orgId, n.rows[0]!.last_number, partyId, subject, prio, staff ? "open" : "new", by.id, now,
         due.reply, due.fix, staff ? now : null, cn.rows[0]!.last_number]);
      // The id belongs to a ticket this login can't see, or didn't open.
      if (!inserted.rows[0]) fail("ID_TAKEN", "That ticket id is already used.");
      await c.query(
        `insert into desk_ticket_message (id, org_id, ticket_id, party_id, author_id, visibility, body, created_at)
         values (gen_random_uuid(), $1, $2, $3, $4, 'client', $5, $6)`,
        [this.orgId, tid, partyId, by.id, body, now]);
      if (!staff) {
        // A client opened it: the team hears about it by email (decision 35).
        const company = String((await c.query("select name from party where id = $1", [partyId])).rows[0]?.name ?? "A client");
        const m = mailText.newTicket({ id: tid, number: n.rows[0]!.last_number as number, subject, company, priority: prio }, by.name, body);
        await queueMail(c, this.orgId, ticketTeam(team).map((t) => ({ kind: "ticket_new" as const, to: { email: t.email, name: t.name }, ...m, refId: tid })));
      }
      return this.load(c, by, tid);
    });
  }

  /**
   * A client company opens at most CLIENT_TICKETS_PER_HOUR tickets an hour, so
   * a stuck script or a bad actor can't bury the team. Only tickets a client
   * login opened count (QA round 2, Low): tickets the team opens for the
   * company don't use up its allowance. Serialized per company, so parallel
   * requests can't all slip under the count.
   */
  private async clientFlood(c: SqlClient, partyId: string): Promise<void> {
    await c.query("select pg_advisory_xact_lock(hashtext($1))", [`desk-ticket-flood:${partyId}`]);
    const since = new Date(this.now().getTime() - 3600_000);
    const { rows } = await c.query(
      `select count(*)::int as n, min(t.created_at) as oldest from desk_ticket t join desk_user u on u.id = t.created_by and u.org_id = t.org_id
        where t.party_id = $1 and u.kind = 'client' and t.created_at > $2`, [partyId, since]);
    if (Number(rows[0]!.n) >= CLIENT_TICKETS_PER_HOUR) {
      const wait = Math.max(60, Math.ceil((new Date(rows[0]!.oldest as string).getTime() + 3600_000 - this.now().getTime()) / 1000));
      throw new DeskAuthError("TOO_MANY", `Your company has opened ${CLIENT_TICKETS_PER_HOUR} tickets in the last hour. Add to an open ticket, or try again later.`, wait);
    }
  }

  /**
   * A client login writes at most CLIENT_MESSAGES_PER_WINDOW messages in any
   * ten minutes, counting the first message of each ticket it opens, so a
   * stuck script can't flood the team's inboxes. Serialized per login, so
   * parallel requests can't slip past.
   */
  private async clientMessageLimit(c: SqlClient, by: DeskUser, now: Date): Promise<void> {
    await c.query("select pg_advisory_xact_lock(hashtext($1))", [`desk-client-messages:${by.id}`]);
    const { rows: recent } = await c.query(
      "select count(*)::int as n, min(created_at) as oldest from desk_ticket_message where author_id = $1 and created_at > $2",
      [by.id, new Date(now.getTime() - CLIENT_WINDOW_MS)]);
    if (Number(recent[0]!.n) >= CLIENT_MESSAGES_PER_WINDOW) {
      const wait = Math.max(1, Math.ceil((new Date(recent[0]!.oldest as string).getTime() + CLIENT_WINDOW_MS - now.getTime()) / 1000));
      throw new DeskAuthError("TOO_MANY", "That's a lot of messages at once. Wait a few minutes before writing again.", wait);
    }
  }

  /** The same create sent again: the ticket it made, if this login made it. */
  private async retried(c: SqlClient, by: DeskUser, tid: string): Promise<ClientTicket | StaffTicket | null> {
    const { rows } = await c.query("select created_by from desk_ticket where id = $1 and ($2::uuid is null or party_id = $2)", [tid, this.own(by)]);
    if (!rows[0]) return null;
    if (rows[0].created_by !== by.id) fail("ID_TAKEN", "That ticket id is already used.");
    return this.load(c, by, tid);
  }

  private async load(c: SqlClient, by: DeskUser, tid: string): Promise<ClientTicket | StaffTicket> {
    const { rows } = await c.query(`${TICKET_SQL} where t.id = $1 and ($2::uuid is null or t.party_id = $2)`, [tid, this.own(by)]);
    return this.shape(by, rows[0]!);
  }

  /**
   * Add a message. The team writes to the client or an internal note; a client
   * writes to the team. A client's message reopens a ticket that was waiting
   * on them or resolved. Nobody writes to the client on a closed ticket.
   */
  async addMessage(by: DeskUser, ticketId: string, input: { id: unknown; body: unknown; visibility?: unknown }): Promise<TicketMessage> {
    this.requireView(by);
    const staff = by.kind === "staff";
    const visibility: Visibility = input.visibility === "internal" ? "internal" : "client";
    if (input.visibility !== undefined && input.visibility !== "internal" && input.visibility !== "client") {
      fail("BAD_INPUT", "A message is for the client or an internal note.");
    }
    if (visibility === "internal" && !(staff && can(by, "tickets:internal_notes"))) fail("ROLE_NOT_ALLOWED", "You can't write internal notes.");
    if (visibility === "client" && !(staff ? can(by, "tickets:reply") : can(by, "portal:reply"))) fail("ROLE_NOT_ALLOWED", "You can't reply on tickets.");
    const tid = id(ticketId, "ticket");
    const mid = id(input.id, "message");
    const body = text(input.body, "message", 10000);
    const team = staff || visibility === "internal" ? [] : await activeTeam(this.pool, this.orgId);

    return this.tx(by, async (c) => {
      const { rows } = await c.query("select * from desk_ticket where id = $1 and ($2::uuid is null or party_id = $2) for update", [tid, this.own(by)]);
      const t = rows[0];
      if (!t) fail("NOT_FOUND", "No such ticket.");
      const existing = await c.query(
        `select author_id, ticket_id, created_at, body, visibility from desk_ticket_message
          where id = $1 ${staff ? "" : "and visibility = 'client' and party_id = $2"}`, staff ? [mid] : [mid, this.own(by)]);
      if (existing.rows[0]) {
        const e = existing.rows[0];
        if (e.author_id !== by.id || e.ticket_id !== tid) fail("ID_TAKEN", "That message id is already used.");
        return { id: mid, authorName: by.name, fromTeam: staff, mine: true, body: e.body as string, createdAt: iso(e.created_at), ...(staff ? { visibility: e.visibility as Visibility } : {}) };
      }
      if (t!.status === "closed" && visibility === "client") {
        fail("TICKET_CLOSED", staff ? "This ticket is closed. Reopen it to write to the client." : "This ticket is closed. Open a new ticket.");
      }
      const now = this.now();
      if (!staff) await this.clientMessageLimit(c, by, now);
      const inserted = await c.query(
        `insert into desk_ticket_message (id, org_id, ticket_id, party_id, author_id, visibility, body, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (id) do nothing returning id`,
        [mid, this.orgId, tid, t!.party_id, by.id, visibility, body, now]);
      if (!inserted.rows[0]) fail("ID_TAKEN", "That message id is already used.");

      let status = t!.status as TicketStatus;
      if (visibility === "client") {
        if (staff && status === "new") status = "open";
        if (!staff && (status === "waiting_on_client" || status === "resolved")) status = "open";
      }
      await c.query(
        `update desk_ticket set
            status = $2,
            resolved_at = case when $2 in ('resolved', 'closed') then resolved_at end,
            first_response_at = case when $3 then coalesce(first_response_at, $4) else first_response_at end,
            client_activity_at = case when $5 then $4 else client_activity_at end,
            last_activity_at = $4,
            version = version + 1
          where id = $1`,
        [tid, status, staff && visibility === "client", now, visibility === "client"]);
      if (status !== t!.status) await this.event(c, t!, by, "status", t!.status as string, status, now);
      if (visibility === "client") await this.mailFor(c, t!, by, body, team);
      return { id: mid, authorName: by.name, fromTeam: staff, mine: true, body, createdAt: now.toISOString(), ...(staff ? { visibility } : {}) };
    });
  }

  /** Change a ticket's status, priority or assignee. Team only. */
  async update(by: DeskUser, ticketId: string, patch: { status?: unknown; priority?: unknown; assigneeId?: unknown }): Promise<StaffTicket> {
    if (by.kind !== "staff" || !can(by, "tickets:reply")) fail("ROLE_NOT_ALLOWED", "You can't change tickets.");
    const tid = id(ticketId, "ticket");
    const status = patch.status === undefined ? undefined : patch.status as TicketStatus;
    if (status !== undefined && (!STATUSES.includes(status) || status === "new")) {
      fail("BAD_INPUT", "Status must be open, waiting on client, resolved or closed.");
    }
    const prio = patch.priority === undefined ? undefined : priority(patch.priority);
    const assignee = patch.assigneeId === undefined ? undefined : patch.assigneeId === null ? null : id(patch.assigneeId, "assignee");
    const holidays = await this.holidays();

    return this.tx(by, async (c) => {
      const { rows } = await c.query("select * from desk_ticket where id = $1 for update", [tid]);
      const t = rows[0];
      if (!t) fail("NOT_FOUND", "No such ticket.");
      const now = this.now();
      if (assignee) {
        // Viewers only read tickets (they can't reply), so they can't hold one.
        const a = await c.query("select 1 from desk_user where id = $1 and kind = 'staff' and status = 'active' and role <> 'viewer'", [assignee]);
        if (!a.rows[0]) fail("BAD_INPUT", "Assign the ticket to an active team member who can reply.");
      }
      const next = {
        status: status ?? (t!.status as TicketStatus),
        priority: prio ?? (t!.priority as Priority),
        assignee: assignee === undefined ? (t!.assignee_id as string | null) : assignee,
      };
      const due = this.dueTimes(new Date(t!.created_at as string), next.priority, holidays);
      await c.query(
        `update desk_ticket set
            status = $2, priority = $3, assignee_id = $4,
            resolved_at = case when $2 in ('resolved', 'closed') then coalesce(resolved_at, $5) end,
            reply_due_at = $6, fix_due_at = $7,
            last_activity_at = $5,
            client_activity_at = case when $2 <> status then $5 else client_activity_at end,
            version = version + 1
          where id = $1`,
        [tid, next.status, next.priority, next.assignee, now,
         due.reply, due.fix]);
      if (next.status !== t!.status) await this.event(c, t!, by, "status", t!.status as string, next.status, now);
      if (next.priority !== t!.priority) await this.event(c, t!, by, "priority", t!.priority as string, next.priority, now);
      if (next.assignee !== t!.assignee_id) await this.event(c, t!, by, "assignee", await this.nameOf(c, t!.assignee_id), await this.nameOf(c, next.assignee), now);
      return this.staffTicket((await c.query(`${TICKET_SQL} where t.id = $1`, [tid])).rows[0]!);
    });
  }

  private async nameOf(c: SqlClient, userId: unknown): Promise<string | null> {
    if (!userId) return null;
    const { rows } = await c.query("select name from desk_person where id = $1", [userId]);
    return (rows[0]?.name as string | undefined) ?? null;
  }

  // No RETURNING: a client scope may add history for its own tickets but never read it.
  private async event(c: SqlClient, t: Row, by: DeskUser, kind: TicketEvent["kind"], from: string | null, to: string | null, at: Date): Promise<void> {
    await c.query(
      `insert into desk_ticket_event (org_id, ticket_id, party_id, actor_id, kind, from_value, to_value, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [this.orgId, t.id, t.party_id, by.id, kind, from, to, at]);
  }
}
