// Time tracking: entries, a running timer, weekly timesheets and their approval.
//
// Time is internal (cost and capacity, not client billing). Team only. Members
// log their own time and see only their own; partners and owners (`time:approve`)
// see everyone's, approve timesheets and run the report. Nobody approves their
// own timesheet. Money is integer minor units: each entry keeps the cost it
// was worth when logged (minutes at the loaded hourly cost then in force).
//
// A week is Monday to Sunday and one timesheet per person. Submitted or
// approved weeks are locked (migration 0047 enforces it as well). Ids come from
// the caller, so a retried request adds nothing.

import { deskTimeZone, localDay, realDay } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";
import { DEFAULT_WEEKLY_HOURS } from "./workload";
import { companyHolidays } from "./schedule";
import { CLIENT_RATE_DEFAULT_CENTS, ownRateSql, rateSql, valueOf } from "./rates";

export interface TimeEntry {
  id: string;
  userId: string;
  userName: string;
  workDate: string;
  minutes: number;
  partyId: string | null;
  companyName: string | null;
  workItemId: string | null;
  workItemNumber: number | null;
  workItemTitle: string | null;
  ticketId: string | null;
  ticketNumber: number | null;
  description: string | null;
  costMinor: number;
  currency: string;
  /** The loaded cost of an hour the entry was logged at, in cents. */
  costRateCents: number;
  /** When the entry was logged: it keeps the client rate in force then (B1). */
  loggedAt: string;
  /** The customer's hourly rate in force when the entry was logged, in cents; null for internal time (B1). */
  clientRateCents: number | null;
  /** The entry at that rate, worked out on read; null for internal time. */
  valueMinor: number | null;
  /** What internal time went on: meetings, admin, or neither (B4 slice 1, migration 0073). Null for time tied to a customer, work item or ticket. */
  internalKind: InternalKind | null;
  /** The ticket's subject and the work item's project, for the Time screen's rows (B4 slice 1). */
  ticketSubject: string | null;
  projectName: string | null;
}

/** Meetings and admin, the two kinds of internal time the Time screen names. */
export const INTERNAL_KINDS = ["meetings", "admin"] as const;
export type InternalKind = (typeof INTERNAL_KINDS)[number];

/** A rate from the moment it was set, for working out a value on the entry form before saving. */
export interface RateFrom { at: string; cents: number }

export interface TimeChoices {
  /** Each customer with its own rates, oldest first (empty: it always used the default). */
  customers: { id: string; name: string; rates: RateFrom[] }[];
  workItems: { id: string; number: number; title: string }[];
  tickets: { id: string; number: number; subject: string; companyName: string; partyId: string }[];
  /** The company default's history, oldest first; before the first, $120. */
  defaultRates: RateFrom[];
  /** The default before anyone set one. */
  baseRateCents: number;
  costRateCents: number;
  currency: string;
}

/** Client hours valued at each customer's rate (B1), for the time report. */
export interface ClientHours {
  rows: { key: string; label: string; minutes: number; rates: number[]; valueMinor: number; isDefault: boolean }[];
  minutes: number;
  valueMinor: number;
  /** What those hours cost, as logged. */
  costMinor: number;
  /** The loaded cost of an hour today. */
  costRateCents: number;
  /** The cost rates these hours were logged at (QA round 4, L-11): one, or several when the rate changed in the range. */
  costRates: number[];
  aboveCostMinor: number;
}

export type SheetStatus = "open" | "submitted" | "approved" | "rejected";

export interface Week {
  weekStart: string;
  userId: string;
  userName: string;
  status: SheetStatus;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  entries: TimeEntry[];
  /** Minutes per day, Monday first. */
  days: number[];
  minutes: number;
  costMinor: number;
  currency: string;
  /** When it was sent for approval; null while open. */
  submittedAt: string | null;
  /** The hours this person works a week (Workload, decision 14): 40 unless a partner or owner set another. */
  weeklyHours: number;
}

export interface TimerState {
  startedAt: string;
  partyId: string | null;
  companyName: string | null;
  workItemId: string | null;
  workItemNumber: number | null;
  workItemTitle: string | null;
  ticketId: string | null;
  ticketNumber: number | null;
  description: string | null;
  internalKind: InternalKind | null;
}

export interface PendingSheet {
  userId: string;
  userName: string;
  weekStart: string;
  submittedAt: string;
  minutes: number;
  costMinor: number;
  currency: string;
}

export interface ReportRow {
  key: string;
  label: string;
  minutes: number;
  approvedMinutes: number;
  costMinor: number;
  entries: number;
  /** Time on work items (product work, B4 slice 1). */
  productMinutes: number;
}

/** One person over the report's dates (B4 slice 1): logged, product and other time, and what needs a look. */
export interface ReportPerson {
  userId: string;
  name: string;
  role: string;
  minutes: number;
  productMinutes: number;
  otherMinutes: number;
  /** Minutes past the person's weekly hours, added up over the weeks in the range. */
  overMinutes: number;
  /** Weeks wholly inside the range and already over that were never submitted. */
  missingWeeks: number;
}

export const REPORT_GROUPS = ["customer", "project", "person", "work_item"] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

export interface TimeReport {
  from: string;
  to: string;
  groupBy: ReportGroup;
  rows: ReportRow[];
  minutes: number;
  approvedMinutes: number;
  costMinor: number;
  currency: string;
  /** False when the report covers only the caller's own time. */
  everyone: boolean;
  clientHours: ClientHours;
  /** Time on work items. */
  productMinutes: number;
  /** Time on tickets not also on a work item. */
  supportMinutes: number;
  /** The same people's time over as many days just before "from", to compare with. */
  previousMinutes: number;
  /** Working hours in the range up to today (weekly hours over five days, holidays out), for "Capacity used". */
  capacityMinutes: number;
  people: ReportPerson[];
  /** Each day from "from" to "to": all time, and time on work items, for the number cards' sparklines. */
  daily: { day: string; minutes: number; productMinutes: number }[];
}

/** One person's week for the approvals screen (B4 slice 1). */
export interface ApprovalRow {
  userId: string;
  userName: string;
  role: string;
  status: SheetStatus;
  minutes: number;
  productMinutes: number;
  supportMinutes: number;
  internalMinutes: number;
  costMinor: number;
  weeklyHours: number;
  submittedAt: string | null;
  decidedByName: string | null;
  /** The approver's own sheet: they can't decide it. */
  mine: boolean;
}
export interface Approvals {
  weekStart: string;
  rows: ApprovalRow[];
  /** Sheets waiting in other weeks, so none is missed. */
  otherWeeks: PendingSheet[];
  currency: string;
}

export interface TimeTarget {
  partyId?: unknown;
  workItemId?: unknown;
  ticketId?: unknown;
  description?: unknown;
  /** Meetings or admin, for internal time only. */
  internalKind?: unknown;
}

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(v as string).toISOString());
const date = (v: unknown) => (typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => {
  throw new DeskAuthError(code, message);
};

function id(v: unknown, what: string): string {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
}
function optionalId(v: unknown, what: string): string | null {
  return v === undefined || v === null || v === "" ? null : id(v, what);
}
function day(v: unknown, field: string): string {
  if (typeof v !== "string" || !DATE.test(v) || !realDay(v)) {
    fail("BAD_INPUT", `The ${field} must be a date like 2026-12-09.`);
  }
  return v as string;
}
function minutesOf(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1440) fail("BAD_INPUT", "Time must be a whole number of minutes, from 1 to 1,440.");
  return v as number;
}
function kindOf(v: unknown): InternalKind | null {
  if (v === undefined || v === null || v === "") return null;
  if (!INTERNAL_KINDS.includes(v as InternalKind)) fail("BAD_INPUT", "Internal time is meetings, admin or neither.");
  return v as InternalKind;
}
function note(v: unknown, max: number): string | null {
  if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) return null;
  if (typeof v !== "string") fail("BAD_INPUT", "That note isn't text.");
  const t = (v as string).trim();
  if (t.length > max) fail("BAD_INPUT", `A note can be at most ${max} characters.`);
  return t;
}

/** The Monday of the week a date falls in. */
export function weekStartOf(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  const dow = (t.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(t.getTime() - dow * DAY_MS).toISOString().slice(0, 10);
}
const addDays = (d: string, n: number) => new Date(new Date(`${d}T00:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);

const ENTRY_SQL = `
  select e.*, ${rateSql("e.party_id", "e.created_at")} as client_rate, u.name as user_name, p.name as company_name, w.number as work_item_number, w.title as work_item_title,
         t.number as ticket_number, t.subject as ticket_subject, pr.name as project_name
    from desk_time_entry e
    join desk_user u on u.id = e.user_id and u.org_id = e.org_id
    left join party p on p.id = e.party_id and p.org_id = e.org_id
    left join desk_work_item w on w.id = e.work_item_id and w.org_id = e.org_id
    left join desk_project pr on pr.id = w.project_id and pr.org_id = w.org_id
    left join desk_ticket t on t.id = e.ticket_id and t.org_id = e.org_id`;

const entry = (r: Row): TimeEntry => ({
  id: r.id as string, userId: r.user_id as string, userName: r.user_name as string, workDate: date(r.work_date), minutes: r.minutes as number,
  partyId: (r.party_id as string | null) ?? null, companyName: (r.company_name as string | null) ?? null,
  workItemId: (r.work_item_id as string | null) ?? null, workItemNumber: (r.work_item_number as number | null) ?? null, workItemTitle: (r.work_item_title as string | null) ?? null,
  ticketId: (r.ticket_id as string | null) ?? null, ticketNumber: (r.ticket_number as number | null) ?? null,
  description: (r.description as string | null) ?? null, costMinor: Number(r.cost_minor), currency: (r.currency as string).trim(),
  costRateCents: Number(r.rate_minor_per_hour ?? 9000),
  loggedAt: new Date(r.created_at as string).toISOString(),
  clientRateCents: r.client_rate == null ? null : Number(r.client_rate),
  valueMinor: r.client_rate == null ? null : valueOf(r.minutes as number, Number(r.client_rate)),
  internalKind: (r.internal_kind as InternalKind | null) ?? null,
  ticketSubject: (r.ticket_subject as string | null) ?? null,
  projectName: (r.project_name as string | null) ?? null,
});

export class DeskTime {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly }).catch(lockedWeek);
  }

  private track(by: DeskUser): void {
    if (by.kind !== "staff" || !can(by, "time:track")) fail("ROLE_NOT_ALLOWED", "You can't track time.");
  }
  private approver(by: DeskUser): boolean {
    return by.kind === "staff" && can(by, "time:approve");
  }
  private today(): string {
    return localDay(this.now());
  }

  private async rate(c: SqlClient): Promise<{ perHour: number; currency: string }> {
    const { rows } = await c.query("select loaded_cost_minor_per_hour, currency from desk_time_setting");
    // No row yet: the $90 an hour decided for everyone.
    return rows[0] ? { perHour: rows[0].loaded_cost_minor_per_hour as number, currency: (rows[0].currency as string).trim() } : { perHour: 9000, currency: "USD" };
  }
  private cost(minutes: number, perHour: number): number {
    return Math.floor((minutes * perHour + 30) / 60);
  }

  /** What an entry can be tied to, resolved and checked. A ticket brings its company along. */
  private async target(c: SqlClient, t: TimeTarget): Promise<{ partyId: string | null; workItemId: string | null; ticketId: string | null; description: string | null; internalKind: InternalKind | null }> {
    let partyId = optionalId(t.partyId, "customer");
    const workItemId = optionalId(t.workItemId, "work item");
    const ticketId = optionalId(t.ticketId, "ticket");
    const description = note(t.description, 500);
    const internalKind = kindOf(t.internalKind);
    if (internalKind && (partyId || workItemId || ticketId)) fail("BAD_INPUT", "Meetings and admin are internal time: leave out the customer, work item and ticket.");
    if (partyId) {
      const p = await c.query(
        `select 1 from party p join party_role r on r.party_id = p.id and r.org_id = p.org_id and r.role = 'customer' where p.id = $1 and not p.archived`, [partyId]);
      if (!p.rows[0]) fail("UNKNOWN_COMPANY", "No such customer.");
    }
    if (workItemId && !(await c.query("select 1 from desk_work_item where id = $1", [workItemId])).rows[0]) fail("NOT_FOUND", "No such work item.");
    if (ticketId) {
      const t2 = await c.query("select party_id from desk_ticket where id = $1", [ticketId]);
      if (!t2.rows[0]) fail("NOT_FOUND", "No such ticket.");
      partyId = partyId ?? (t2.rows[0]!.party_id as string);
    }
    return { partyId, workItemId, ticketId, description, internalKind };
  }

  // ---- choices for the entry form ------------------------------------------------

  async choices(by: DeskUser): Promise<TimeChoices> {
    this.track(by);
    return this.tx(async (c) => {
      const cs = await c.query(
        `select p.id, p.name from party p join party_role r on r.party_id = p.id and r.org_id = p.org_id and r.role = 'customer'
          where not p.archived order by lower(p.name)`);
      const ws = await c.query("select id, number, title from desk_work_item where status <> 'done' order by number desc limit 200");
      const ts = await c.query(
        `select t.id, t.number, t.subject, t.party_id, p.name as company from desk_ticket t join party p on p.id = t.party_id and p.org_id = t.org_id
          where t.status in ('new', 'open', 'waiting_on_client') order by t.number desc limit 200`);
      const rs = await c.query("select party_id, created_at, rate_minor_per_hour as cents from desk_client_rate order by created_at, seq");
      const rates = new Map<string, RateFrom[]>();
      for (const r of rs.rows) {
        const k = (r.party_id as string | null) ?? "";
        rates.set(k, [...(rates.get(k) ?? []), { at: new Date(r.created_at as string).toISOString(), cents: Number(r.cents) }]);
      }
      const r = await this.rate(c);
      return {
        customers: cs.rows.map((x) => ({ id: x.id as string, name: x.name as string, rates: rates.get(x.id as string) ?? [] })),
        workItems: ws.rows.map((x) => ({ id: x.id as string, number: x.number as number, title: x.title as string })),
        tickets: ts.rows.map((x) => ({ id: x.id as string, number: x.number as number, subject: x.subject as string, companyName: x.company as string, partyId: x.party_id as string })),
        defaultRates: rates.get("") ?? [], baseRateCents: CLIENT_RATE_DEFAULT_CENTS,
        costRateCents: r.perHour, currency: r.currency,
      };
    }, true);
  }

  // ---- entries ------------------------------------------------------------------

  async addEntry(by: DeskUser, input: TimeTarget & { id: unknown; workDate: unknown; minutes: unknown }): Promise<TimeEntry> {
    this.track(by);
    const eid = id(input.id, "entry");
    const workDate = day(input.workDate, "date");
    const minutes = minutesOf(input.minutes);
    if (workDate > this.today()) fail("BAD_INPUT", "You can't log time for a day that hasn't happened yet.");
    return this.tx(async (c) => {
      // One at a time per person and week, then day (QA round 4, M-4, M-5; QA round 6, R6-02): a submit
      // of the week waits for this entry or this entry sees the submit, and the 24-hour check and the
      // retry check below each see what the one before committed.
      await this.lockWeeks(c, by.id, [workDate]);
      await this.lockDay(c, by.id, workDate);
      const again = await this.existing(c, eid, by.id);
      if (again) return again;
      await this.requireOpenWeek(c, by.id, workDate);
      await this.checkDayRoom(c, by.id, workDate, minutes, null);
      const t = await this.target(c, input);
      const r = await this.rate(c);
      const added = await c.query(
        `insert into desk_time_entry (id, org_id, user_id, work_date, minutes, party_id, work_item_id, ticket_id, description, cost_minor, currency, created_at, updated_at, rate_minor_per_hour, internal_kind)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, $14) on conflict (id) do nothing returning id`,
        [eid, this.orgId, by.id, workDate, minutes, t.partyId, t.workItemId, t.ticketId, t.description, this.cost(minutes, r.perHour), r.currency, this.now(), r.perHour, t.internalKind]);
      // The id was taken meanwhile on another day, or by another organization: the key decides, never a 500.
      if (!added.rows.length) return (await this.existing(c, eid, by.id)) ?? fail("ID_TAKEN", "That entry id is already used.");
      return entry((await c.query(`${ENTRY_SQL} where e.id = $1`, [eid])).rows[0]!);
    });
  }

  async updateEntry(by: DeskUser, entryId: string, patch: TimeTarget & { workDate?: unknown; minutes?: unknown }): Promise<TimeEntry> {
    this.track(by);
    const eid = id(entryId, "entry");
    return this.tx(async (c) => {
      const { rows } = await c.query("select * from desk_time_entry where id = $1 and user_id = $2 for update", [eid, by.id]);
      const cur = rows[0];
      if (!cur) fail("NOT_FOUND", "No such time entry.");
      const workDate = patch.workDate === undefined ? date(cur!.work_date) : day(patch.workDate, "date");
      const minutes = patch.minutes === undefined ? (cur!.minutes as number) : minutesOf(patch.minutes);
      if (workDate > this.today()) fail("BAD_INPUT", "You can't log time for a day that hasn't happened yet.");
      await this.lockWeeks(c, by.id, [date(cur!.work_date), workDate]);
      await this.requireOpenWeek(c, by.id, date(cur!.work_date));
      await this.requireOpenWeek(c, by.id, workDate);
      await this.lockDay(c, by.id, workDate);
      await this.checkDayRoom(c, by.id, workDate, minutes, eid);
      const touched = ["partyId", "workItemId", "ticketId", "description", "internalKind"].some((k) => k in patch);
      const next = {
        partyId: "partyId" in patch ? patch.partyId : cur!.party_id, workItemId: "workItemId" in patch ? patch.workItemId : cur!.work_item_id,
        ticketId: "ticketId" in patch ? patch.ticketId : cur!.ticket_id, description: "description" in patch ? patch.description : cur!.description,
      };
      // Tied to a customer, work item or ticket now and the kind not given: the entry stops being internal, so its kind goes.
      const linked = [next.partyId, next.workItemId, next.ticketId].some((v) => v !== undefined && v !== null && v !== "");
      const internalKind = "internalKind" in patch ? patch.internalKind : linked ? null : cur!.internal_kind;
      const t = touched
        ? await this.target(c, { ...next, internalKind })
        : { partyId: cur!.party_id as string | null, workItemId: cur!.work_item_id as string | null, ticketId: cur!.ticket_id as string | null, description: cur!.description as string | null, internalKind: (cur!.internal_kind as InternalKind | null) ?? null };
      // An entry keeps the rate it was logged at (decision 29): a later rate
      // change never reprices it, and new minutes are priced from that rate,
      // not by scaling the already rounded cost (QA round 2). An entry logged
      // before rates were kept on entries keeps its cost unless its minutes change.
      const rate = cur!.rate_minor_per_hour as number | null;
      const oldMinutes = cur!.minutes as number;
      const cost = rate !== null ? this.cost(minutes, rate)
        : minutes === oldMinutes ? Number(cur!.cost_minor)
        : this.cost(minutes, Math.round((Number(cur!.cost_minor) * 60) / oldMinutes));
      await c.query(
        `update desk_time_entry set work_date = $2, minutes = $3, party_id = $4, work_item_id = $5, ticket_id = $6, description = $7,
                cost_minor = $8, updated_at = $9, internal_kind = $10, version = version + 1 where id = $1`,
        [eid, workDate, minutes, t.partyId, t.workItemId, t.ticketId, t.description, cost, this.now(), t.internalKind]);
      return entry((await c.query(`${ENTRY_SQL} where e.id = $1`, [eid])).rows[0]!);
    });
  }

  async deleteEntry(by: DeskUser, entryId: string): Promise<void> {
    this.track(by);
    const eid = id(entryId, "entry");
    await this.tx(async (c) => {
      const { rows } = await c.query("select work_date, user_id from desk_time_entry where id = $1 for update", [eid]);
      if (!rows[0]) return; // already gone: deleting twice is fine
      // Someone else's entry: not found, as editing it answers (QA round 4, L-8), not a quiet "ok".
      if (rows[0].user_id !== by.id) fail("NOT_FOUND", "No such time entry.");
      await this.lockWeeks(c, by.id, [date(rows[0].work_date)]);
      await this.requireOpenWeek(c, by.id, date(rows[0].work_date));
      await c.query("delete from desk_time_entry where id = $1", [eid]);
    });
  }

  /** The hours a person works a week (Workload, decision 14): 40 unless a partner or owner set another. */
  private async weeklyHours(c: SqlClient, userId: string): Promise<number> {
    const { rows } = await c.query("select weekly_hours from desk_capacity where user_id = $1", [userId]);
    return rows[0] ? Number(rows[0].weekly_hours) : DEFAULT_WEEKLY_HOURS;
  }

  private async requireOpenWeek(c: SqlClient, userId: string, workDate: string): Promise<void> {
    const { rows } = await c.query("select status from desk_timesheet where user_id = $1 and week_start = $2", [userId, weekStartOf(workDate)]);
    const st = rows[0]?.status as string | undefined;
    if (st === "submitted" || st === "approved") fail("TIMESHEET_LOCKED", `The week of ${weekLabel(weekStartOf(workDate))} is ${st}. It takes no changes.`);
  }

  /**
   * Holds this person's weeks until the transaction ends (QA round 6, R6-02).
   * Submitting and deciding a week take the same lock, so time is never added
   * to a week while it is being submitted: one waits for the other, and the
   * later one sees what the earlier committed. Weeks are locked in date order,
   * always before the day lock, so two requests can't wait on each other.
   */
  private async lockWeeks(c: SqlClient, userId: string, days: readonly string[]): Promise<void> {
    for (const ws of [...new Set(days.map(weekStartOf))].sort()) {
      await c.query("select pg_advisory_xact_lock(hashtext('desk_time_week:' || $1::text), hashtext($2::text))", [userId, ws]);
    }
  }

  /**
   * Holds this person's day until the transaction ends, so two entries for the
   * same day are checked and saved one after the other (QA round 4, M-4).
   */
  private async lockDay(c: SqlClient, userId: string, workDate: string): Promise<void> {
    await c.query("select pg_advisory_xact_lock(hashtext('desk_time_day:' || $1::text), hashtext($2::text))", [userId, workDate]);
  }

  /** The caller's own entry with this id, as a retry finds it; another person's id is taken (409). */
  private async existing(c: SqlClient, eid: string, userId: string): Promise<TimeEntry | null> {
    const again = await c.query("select user_id from desk_time_entry where id = $1", [eid]);
    if (!again.rows[0]) return null;
    if (again.rows[0].user_id !== userId) fail("ID_TAKEN", "That entry id is already used.");
    return entry((await c.query(`${ENTRY_SQL} where e.id = $1`, [eid])).rows[0]!);
  }

  private async checkDayRoom(c: SqlClient, userId: string, workDate: string, minutes: number, except: string | null): Promise<void> {
    const { rows } = await c.query(
      "select coalesce(sum(minutes), 0) as total from desk_time_entry where user_id = $1 and work_date = $2 and ($3::uuid is null or id <> $3)",
      [userId, workDate, except]);
    if (Number(rows[0]!.total) + minutes > 1440) fail("BAD_INPUT", "That would be more than 24 hours on one day.");
  }

  // ---- the week -----------------------------------------------------------------

  /** One person's week. Anyone sees their own; an approver sees anyone's. */
  async week(by: DeskUser, weekStart: unknown, userId?: unknown): Promise<Week> {
    this.track(by);
    const ws = weekStartOf(day(weekStart, "week"));
    const uid = userId === undefined || userId === by.id ? by.id : id(userId, "person");
    if (uid !== by.id && !this.approver(by)) fail("ROLE_NOT_ALLOWED", "You can see only your own time.");
    return this.tx(async (c) => {
      const u = await c.query("select id, name from desk_user where id = $1 and kind = 'staff'", [uid]);
      if (!u.rows[0]) fail("NOT_FOUND", "No such person.");
      const e = await c.query(`${ENTRY_SQL} where e.user_id = $1 and e.work_date between $2 and $3 order by e.work_date, e.created_at, e.id`, [uid, ws, addDays(ws, 6)]);
      const s = await c.query(
        `select s.*, d.name as decided_by_name from desk_timesheet s left join desk_user d on d.id = s.decided_by and d.org_id = s.org_id
          where s.user_id = $1 and s.week_start = $2`, [uid, ws]);
      const entries = e.rows.map(entry);
      const days = [0, 1, 2, 3, 4, 5, 6].map((n) => entries.filter((x) => x.workDate === addDays(ws, n)).reduce((a, x) => a + x.minutes, 0));
      const r = await this.rate(c);
      const sh = s.rows[0];
      const weeklyHours = await this.weeklyHours(c, uid);
      return {
        weekStart: ws, userId: uid, userName: u.rows[0]!.name as string,
        status: (sh?.status as SheetStatus | undefined) ?? "open",
        decidedByName: (sh?.decided_by_name as string | null) ?? null,
        decidedAt: sh?.decided_at ? iso(sh.decided_at) : null,
        decisionNote: (sh?.decision_note as string | null) ?? null,
        entries, days, minutes: days.reduce((a, b) => a + b, 0), costMinor: entries.reduce((a, x) => a + x.costMinor, 0), currency: entries[0]?.currency ?? r.currency,
        submittedAt: sh?.submitted_at ? iso(sh.submitted_at) : null, weeklyHours,
      };
    }, true);
  }

  /** Send the week for approval. An empty week can't be submitted; a rejected one can be sent again. */
  async submitWeek(by: DeskUser, weekStart: unknown): Promise<Week> {
    this.track(by);
    const ws = weekStartOf(day(weekStart, "week"));
    if (ws > weekStartOf(this.today())) fail("BAD_INPUT", "That week hasn't started yet.");
    await this.tx(async (c) => {
      // Waits for time being added to this week, and makes later adds wait for this submit (R6-02).
      await this.lockWeeks(c, by.id, [ws]);
      const { rows } = await c.query("select status from desk_timesheet where user_id = $1 and week_start = $2 for update", [by.id, ws]);
      const st = rows[0]?.status as string | undefined;
      if (st === "submitted" || st === "approved") fail("TIMESHEET_LOCKED", `That week is already ${st}.`);
      const total = await c.query("select coalesce(sum(minutes), 0) as m from desk_time_entry where user_id = $1 and work_date between $2 and $3", [by.id, ws, addDays(ws, 6)]);
      const minutes = Number(total.rows[0]!.m);
      if (minutes === 0) fail("BAD_INPUT", "There's no time in that week to submit.");
      const now = this.now();
      if (st === "rejected") {
        await c.query("update desk_timesheet set status = 'submitted', submitted_at = $3, decided_by = null, decided_at = null, decision_note = null, version = version + 1 where user_id = $1 and week_start = $2", [by.id, ws, now]);
      } else {
        // Two submits at once both found no timesheet; the second is refused as already submitted (QA round 4, M-5).
        const added = await c.query("insert into desk_timesheet (org_id, user_id, week_start, status, submitted_at) values ($1, $2, $3, 'submitted', $4) on conflict do nothing returning week_start", [this.orgId, by.id, ws, now]);
        if (!added.rows.length) fail("TIMESHEET_LOCKED", "That week is already submitted.");
      }
      await c.query("insert into desk_timesheet_event (org_id, user_id, week_start, actor_id, event, minutes, created_at) values ($1, $2, $3, $2, 'submitted', $4, $5)", [this.orgId, by.id, ws, minutes, now]);
    });
    return this.week(by, ws);
  }

  /** Weeks waiting for a decision. Approvers only. */
  async pending(by: DeskUser): Promise<PendingSheet[]> {
    if (!this.approver(by)) fail("ROLE_NOT_ALLOWED", "You can't approve timesheets.");
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select s.user_id, s.week_start, s.submitted_at, u.name,
                (select coalesce(sum(e.minutes), 0) from desk_time_entry e where e.user_id = s.user_id and e.work_date between s.week_start and s.week_start + 6) as minutes,
                (select coalesce(sum(e.cost_minor), 0) from desk_time_entry e where e.user_id = s.user_id and e.work_date between s.week_start and s.week_start + 6) as cost
           from desk_timesheet s join desk_user u on u.id = s.user_id and u.org_id = s.org_id
          where s.status = 'submitted' order by s.week_start, lower(u.name)`);
      const r = await this.rate(c);
      return rows.map((x) => ({
        userId: x.user_id as string, userName: x.name as string, weekStart: date(x.week_start), submittedAt: iso(x.submitted_at),
        minutes: Number(x.minutes), costMinor: Number(x.cost), currency: r.currency,
      }));
    }, true);
  }

  /**
   * Everyone who logs time, for one week (last week unless asked): their status,
   * hours split into product, support and internal, and cost. Approvers only.
   */
  async approvals(by: DeskUser, weekStart?: unknown): Promise<Approvals> {
    if (!this.approver(by)) fail("ROLE_NOT_ALLOWED", "You can't approve timesheets.");
    const ws = weekStart === undefined || weekStart === "" ? addDays(weekStartOf(this.today()), -7) : weekStartOf(day(weekStart, "week"));
    return this.tx(async (c) => {
      const people = (await c.query(
        `select u.id, u.name, u.role, coalesce(k.weekly_hours, $1) as weekly_hours,
                s.status, s.submitted_at, d.name as decided_by_name,
                coalesce(sum(e.minutes), 0) as minutes,
                coalesce(sum(e.minutes) filter (where e.work_item_id is not null), 0) as product,
                coalesce(sum(e.minutes) filter (where e.work_item_id is null and e.ticket_id is not null), 0) as support,
                coalesce(sum(e.cost_minor), 0) as cost
           from desk_user u
           left join desk_capacity k on k.user_id = u.id and k.org_id = u.org_id
           left join desk_timesheet s on s.user_id = u.id and s.org_id = u.org_id and s.week_start = $2
           left join desk_user d on d.id = s.decided_by and d.org_id = s.org_id
           left join desk_time_entry e on e.user_id = u.id and e.org_id = u.org_id and e.work_date between $2 and $3
          where u.kind = 'staff' and (u.status = 'active' or e.id is not null)
          group by u.id, u.name, u.role, k.weekly_hours, s.status, s.submitted_at, d.name
          order by lower(u.name), u.id`, [DEFAULT_WEEKLY_HOURS, ws, addDays(ws, 6)])).rows
        .filter((x) => can({ kind: "staff", role: x.role as DeskUser["role"], partyId: null }, "time:track"));
      const r = await this.rate(c);
      const rows: ApprovalRow[] = people.map((x) => {
        const minutes = Number(x.minutes), product = Number(x.product), support = Number(x.support);
        return {
          userId: x.id as string, userName: x.name as string, role: x.role as string,
          status: (x.status as SheetStatus | null) ?? "open", minutes, productMinutes: product, supportMinutes: support, internalMinutes: minutes - product - support,
          costMinor: Number(x.cost), weeklyHours: Number(x.weekly_hours), submittedAt: x.submitted_at ? iso(x.submitted_at) : null,
          decidedByName: (x.decided_by_name as string | null) ?? null, mine: x.id === by.id,
        };
      });
      const others = (await c.query(
        `select s.user_id, s.week_start, s.submitted_at, u.name,
                (select coalesce(sum(e.minutes), 0) from desk_time_entry e where e.user_id = s.user_id and e.work_date between s.week_start and s.week_start + 6) as minutes,
                (select coalesce(sum(e.cost_minor), 0) from desk_time_entry e where e.user_id = s.user_id and e.work_date between s.week_start and s.week_start + 6) as cost
           from desk_timesheet s join desk_user u on u.id = s.user_id and u.org_id = s.org_id
          where s.status = 'submitted' and s.week_start <> $1 order by s.week_start, lower(u.name)`, [ws])).rows;
      return {
        weekStart: ws, rows, currency: r.currency,
        otherWeeks: others.map((x) => ({
          userId: x.user_id as string, userName: x.name as string, weekStart: date(x.week_start), submittedAt: iso(x.submitted_at),
          minutes: Number(x.minutes), costMinor: Number(x.cost), currency: r.currency,
        })),
      };
    }, true);
  }

  /** Approve or reject a submitted week. Nobody decides their own. */
  async decide(by: DeskUser, userId: unknown, weekStart: unknown, decision: unknown, decisionNote?: unknown): Promise<Week> {
    if (!this.approver(by)) fail("ROLE_NOT_ALLOWED", "You can't approve timesheets.");
    const uid = id(userId, "person");
    const ws = weekStartOf(day(weekStart, "week"));
    if (decision !== "approve" && decision !== "reject") fail("BAD_INPUT", "Decide to approve or reject.");
    const text = note(decisionNote, 500);
    if (decision === "reject" && !text) fail("BAD_INPUT", "Say why you're sending it back.");
    if (uid === by.id) fail("SELF_CHANGE", "You can't approve or reject your own timesheet.");
    await this.tx(async (c) => {
      await this.lockWeeks(c, uid, [ws]);
      const { rows } = await c.query("select status from desk_timesheet where user_id = $1 and week_start = $2 for update", [uid, ws]);
      if (!rows[0]) fail("NOT_FOUND", "No such timesheet.");
      // Decided already, by a quicker approver or this one twice: a conflict (409), not bad input (QA round 4, L-10).
      if (rows[0]!.status !== "submitted") fail("TIMESHEET_LOCKED", `That timesheet is already ${rows[0]!.status as string}.`);
      const now = this.now();
      const status = decision === "approve" ? "approved" : "rejected";
      const total = await c.query("select coalesce(sum(minutes), 0) as m from desk_time_entry where user_id = $1 and work_date between $2 and $3", [uid, ws, addDays(ws, 6)]);
      await c.query(
        "update desk_timesheet set status = $3, decided_by = $4, decided_at = $5, decision_note = $6, version = version + 1 where user_id = $1 and week_start = $2",
        [uid, ws, status, by.id, now, text]);
      await c.query(
        "insert into desk_timesheet_event (org_id, user_id, week_start, actor_id, event, note, minutes, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
        [this.orgId, uid, ws, by.id, status, text, Number(total.rows[0]!.m), now]);
    });
    return this.week(by, ws, uid);
  }

  // ---- the timer ----------------------------------------------------------------

  async timer(by: DeskUser): Promise<TimerState | null> {
    this.track(by);
    return this.tx(async (c) => this.loadTimer(c, by.id), true);
  }

  private async loadTimer(c: SqlClient, userId: string): Promise<TimerState | null> {
    const { rows } = await c.query(
      `select m.*, p.name as company_name, w.number as work_item_number, w.title as work_item_title, t.number as ticket_number
         from desk_timer m
         left join party p on p.id = m.party_id and p.org_id = m.org_id
         left join desk_work_item w on w.id = m.work_item_id and w.org_id = m.org_id
         left join desk_ticket t on t.id = m.ticket_id and t.org_id = m.org_id
        where m.user_id = $1`, [userId]);
    const r = rows[0];
    if (!r) return null;
    return {
      startedAt: iso(r.started_at), partyId: (r.party_id as string | null) ?? null, companyName: (r.company_name as string | null) ?? null,
      workItemId: (r.work_item_id as string | null) ?? null, workItemNumber: (r.work_item_number as number | null) ?? null, workItemTitle: (r.work_item_title as string | null) ?? null,
      ticketId: (r.ticket_id as string | null) ?? null, ticketNumber: (r.ticket_number as number | null) ?? null, description: (r.description as string | null) ?? null,
      internalKind: (r.internal_kind as InternalKind | null) ?? null,
    };
  }

  async startTimer(by: DeskUser, input: TimeTarget = {}): Promise<TimerState> {
    this.track(by);
    return this.tx(async (c) => {
      if ((await c.query("select 1 from desk_timer where user_id = $1 for update", [by.id])).rows[0]) {
        fail("TIMER_RUNNING", "A timer is already running. Stop it first.");
      }
      // A submitted or approved week takes no time (decision 9; QA round 6, R6-09): refused now, not
      // after the time has run and "Stop and save" can only throw it away.
      await this.requireOpenWeek(c, by.id, this.today());
      const t = await this.target(c, input);
      // Two starts at once both found no timer; the second is refused as running (QA round 4, M-5).
      const added = await c.query(
        "insert into desk_timer (user_id, org_id, started_at, party_id, work_item_id, ticket_id, description, internal_kind) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing returning user_id",
        [by.id, this.orgId, this.now(), t.partyId, t.workItemId, t.ticketId, t.description, t.internalKind]);
      if (!added.rows.length) fail("TIMER_RUNNING", "A timer is already running. Stop it first.");
      return (await this.loadTimer(c, by.id))!;
    });
  }

  /**
   * Stop the timer and log it as an entry, rounded up to the next minute. The
   * day is the company's day it started on unless the caller picks one; it
   * can't be after today in the company's time zone (QA round 4, M-6: it used
   * to allow tomorrow, from before Desk knew its time zone), nor more than a
   * day before the timer started.
   */
  async stopTimer(by: DeskUser, input: { id: unknown; workDate?: unknown }): Promise<TimeEntry> {
    this.track(by);
    const eid = id(input.id, "entry");
    return this.tx(async (c) => {
      const { rows } = await c.query("select * from desk_timer where user_id = $1 for update", [by.id]);
      const t = rows[0];
      if (!t) {
        // Stopping twice (a retry) answers with the entry it already made.
        const made = await c.query(`${ENTRY_SQL} where e.id = $1 and e.user_id = $2`, [eid, by.id]);
        if (made.rows[0]) return entry(made.rows[0]);
        fail("NO_TIMER", "No timer is running.");
      }
      const started = new Date(t!.started_at as string);
      const now = this.now();
      const minutes = Math.max(1, Math.ceil((now.getTime() - started.getTime()) / 60_000));
      if (minutes > 1440) fail("BAD_INPUT", "That timer has run for more than 24 hours. Discard it and enter the time by hand.");
      const workDate = input.workDate === undefined ? localDay(started) : day(input.workDate, "date");
      if (workDate > this.today()) fail("BAD_INPUT", "You can't log time for a day that hasn't happened yet.");
      if (workDate < addDays(localDay(started), -1)) fail("BAD_INPUT", "That date doesn't fit when the timer ran.");
      await this.lockWeeks(c, by.id, [workDate]);
      await this.requireOpenWeek(c, by.id, workDate);
      await this.lockDay(c, by.id, workDate);
      await this.checkDayRoom(c, by.id, workDate, minutes, null);
      const r = await this.rate(c);
      await c.query(
        `insert into desk_time_entry (id, org_id, user_id, work_date, minutes, party_id, work_item_id, ticket_id, description, cost_minor, currency, created_at, updated_at, rate_minor_per_hour, internal_kind)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, $14)`,
        [eid, this.orgId, by.id, workDate, minutes, t!.party_id, t!.work_item_id, t!.ticket_id, t!.description, this.cost(minutes, r.perHour), r.currency, now, r.perHour, t!.internal_kind]);
      await c.query("delete from desk_timer where user_id = $1", [by.id]);
      return entry((await c.query(`${ENTRY_SQL} where e.id = $1`, [eid])).rows[0]!);
    });
  }

  async discardTimer(by: DeskUser): Promise<void> {
    this.track(by);
    await this.tx(async (c) => { await c.query("delete from desk_timer where user_id = $1", [by.id]); });
  }

  // ---- report -------------------------------------------------------------------

  /** Time by customer, person or work item over a date range, with approved time apart. */
  async report(by: DeskUser, input: { from: unknown; to: unknown; groupBy?: unknown }): Promise<TimeReport> {
    this.track(by);
    const from = day(input.from, "from date"), to = day(input.to, "to date");
    if (to < from) fail("BAD_INPUT", "The report can't end before it starts.");
    if (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime() > 366 * DAY_MS) fail("BAD_INPUT", "A report covers at most a year.");
    const g = input.groupBy === undefined ? "customer" : input.groupBy;
    if (!REPORT_GROUPS.includes(g as ReportGroup)) fail("BAD_INPUT", "Group by customer, project, person or work item.");
    const groupBy = g as ReportGroup;
    const everyone = this.approver(by);
    const key = { customer: "coalesce(e.party_id::text, '')", project: "coalesce(w.project_id::text, '')", person: "e.user_id::text", work_item: "coalesce(e.work_item_id::text, '')" }[groupBy];
    const label = {
      customer: "coalesce(p.name, 'No customer')", project: "coalesce(pr.name, 'No project')", person: "u.name",
      work_item: "case when w.id is null then 'No work item' else 'TD-' || w.number || ' ' || w.title end",
    }[groupBy];
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select ${key} as k, ${label} as label, sum(e.minutes) as minutes, sum(e.cost_minor) as cost, count(*) as entries,
                coalesce(sum(e.minutes) filter (where s.status = 'approved'), 0) as approved,
                coalesce(sum(e.minutes) filter (where e.work_item_id is not null), 0) as product,
                coalesce(sum(e.minutes) filter (where e.work_item_id is null and e.ticket_id is not null), 0) as support
           from desk_time_entry e
           join desk_user u on u.id = e.user_id and u.org_id = e.org_id
           left join party p on p.id = e.party_id and p.org_id = e.org_id
           left join desk_work_item w on w.id = e.work_item_id and w.org_id = e.org_id
           left join desk_project pr on pr.id = w.project_id and pr.org_id = w.org_id
           left join desk_timesheet s on s.user_id = e.user_id and s.week_start = date_trunc('week', e.work_date)::date
          where e.work_date between $1 and $2 and ($3 or e.user_id = $4)
          group by 1, 2 order by sum(e.minutes) desc, 2`, [from, to, everyone, by.id]);
      const r = await this.rate(c);
      const out = rows.map((x) => ({ key: x.k as string, label: x.label as string, minutes: Number(x.minutes), approvedMinutes: Number(x.approved), costMinor: Number(x.cost), entries: Number(x.entries), productMinutes: Number(x.product) }));
      const clientHours = await this.clientHours(c, from, to, everyone, by.id, r.perHour);
      const span = Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / DAY_MS) + 1;
      const prev = await c.query("select coalesce(sum(minutes), 0) as m from desk_time_entry where work_date between $1 and $2 and ($3 or user_id = $4)",
        [addDays(from, -span), addDays(from, -1), everyone, by.id]);
      const people = await this.reportPeople(c, from, to, everyone, by.id);
      const perDay = new Map((await c.query(
        `select work_date, sum(minutes) as m, coalesce(sum(minutes) filter (where work_item_id is not null), 0) as p
           from desk_time_entry where work_date between $1 and $2 and ($3 or user_id = $4) group by 1`, [from, to, everyone, by.id])).rows
        .map((x) => [date(x.work_date), { minutes: Number(x.m), productMinutes: Number(x.p) }]));
      const daily: TimeReport["daily"] = [];
      for (let d = from; d <= to; d = addDays(d, 1)) daily.push({ day: d, ...(perDay.get(d) ?? { minutes: 0, productMinutes: 0 }) });
      // Capacity counts working days up to today: days still to come can't be logged yet.
      const holidays = new Set(await companyHolidays(c));
      const last = to < this.today() ? to : this.today();
      let workdays = 0;
      for (let d = from; d <= last; d = addDays(d, 1)) {
        const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
        if (dow !== 0 && dow !== 6 && !holidays.has(d)) workdays++;
      }
      const capacityMinutes = Math.round(people.reduce((a, p) => a + (p.weeklyHours * 60 * workdays) / 5, 0));
      return {
        from, to, groupBy, rows: out, everyone, currency: r.currency, clientHours,
        minutes: out.reduce((a, x) => a + x.minutes, 0), approvedMinutes: out.reduce((a, x) => a + x.approvedMinutes, 0), costMinor: out.reduce((a, x) => a + x.costMinor, 0),
        productMinutes: out.reduce((a, x) => a + x.productMinutes, 0),
        supportMinutes: rows.reduce((a, x) => a + Number(x.support), 0),
        previousMinutes: Number(prev.rows[0]!.m), capacityMinutes,
        people: people.map(({ weeklyHours: _w, ...p }) => p), daily,
      };
    }, true);
  }

  /**
   * Each person who logs time (or did in the range), with their time split and
   * what needs a look: hours past their weekly hours, and whole past weeks in
   * the range never submitted. Only the caller unless they see everyone's.
   */
  private async reportPeople(c: SqlClient, from: string, to: string, everyone: boolean, userId: string): Promise<(ReportPerson & { weeklyHours: number })[]> {
    const users = (await c.query(
      `select u.id, u.name, u.role, coalesce(k.weekly_hours, $1) as weekly_hours, u.status
         from desk_user u left join desk_capacity k on k.user_id = u.id and k.org_id = u.org_id
        where u.kind = 'staff' and ($2 or u.id = $3)
        order by lower(u.name), u.id`, [DEFAULT_WEEKLY_HOURS, everyone, userId])).rows;
    const weeks = (await c.query(
      `select e.user_id, date_trunc('week', e.work_date)::date as wk, sum(e.minutes) as minutes,
              coalesce(sum(e.minutes) filter (where e.work_item_id is not null), 0) as product
         from desk_time_entry e where e.work_date between $1 and $2 and ($3 or e.user_id = $4)
        group by 1, 2`, [from, to, everyone, userId])).rows;
    const sheets = (await c.query(
      "select user_id, week_start from desk_timesheet where status in ('submitted', 'approved') and week_start between $1 and $2 and ($3 or user_id = $4)",
      [weekStartOf(from), to, everyone, userId])).rows;
    const sent = new Set(sheets.map((x) => `${x.user_id}|${date(x.week_start)}`));
    // Whole weeks inside the range that are already over.
    const whole: string[] = [];
    for (let w = weekStartOf(from) < from ? addDays(weekStartOf(from), 7) : from; addDays(w, 6) <= to && addDays(w, 6) < this.today(); w = addDays(w, 7)) whole.push(w);
    const out: (ReportPerson & { weeklyHours: number })[] = [];
    for (const u of users) {
      const mine = weeks.filter((x) => x.user_id === u.id);
      const minutes = mine.reduce((a, x) => a + Number(x.minutes), 0);
      const tracks = can({ kind: "staff", role: u.role as DeskUser["role"], partyId: null }, "time:track");
      // Someone who can't log time, or has left and logged nothing here, isn't listed.
      if (!tracks && minutes === 0) continue;
      if (u.status !== "active" && minutes === 0) continue;
      const weekly = Number(u.weekly_hours);
      const product = mine.reduce((a, x) => a + Number(x.product), 0);
      const over = mine.reduce((a, x) => a + Math.max(0, Number(x.minutes) - weekly * 60), 0);
      const missing = tracks && u.status === "active" ? whole.filter((w) => !sent.has(`${u.id}|${w}`)).length : 0;
      out.push({ userId: u.id as string, name: u.name as string, role: u.role as string, minutes, productMinutes: product, otherMinutes: minutes - product, overMinutes: over, missingWeeks: missing, weeklyHours: weekly });
    }
    return out;
  }

  /**
   * Client hours in a range valued at each customer's rate (B1): every entry at
   * the rate in force when it was logged, rounded to the cent, then added up.
   * Customers on their own rate get a row each; those on the default share
   * one, "Other customers". Nothing here is stored: it is read from the rates.
   */
  private async clientHours(c: SqlClient, from: string, to: string, everyone: boolean, userId: string, costRateCents: number): Promise<ClientHours> {
    const { rows } = await c.query(
      `select e.party_id, p.name, e.minutes, e.cost_minor, e.rate_minor_per_hour as cost_rate, ${rateSql("e.party_id", "e.created_at")} as rate, ${ownRateSql("e.party_id", "e.created_at")} as own
         from desk_time_entry e join party p on p.id = e.party_id and p.org_id = e.org_id
        where e.party_id is not null and e.work_date between $1 and $2 and ($3 or e.user_id = $4)`, [from, to, everyone, userId]);
    type Acc = { key: string; label: string; minutes: number; rates: Set<number>; valueMinor: number; isDefault: boolean };
    const groups = new Map<string, Acc>();
    let minutes = 0, valueMinor = 0, costMinor = 0;
    const costRates = new Set<number>();
    for (const x of rows) {
      if (x.cost_rate != null) costRates.add(Number(x.cost_rate));
      const m = Number(x.minutes), rate = Number(x.rate), value = valueOf(m, rate);
      const own = x.own as boolean;
      // A customer that had its own rate for any of these hours keeps its own row.
      const key = x.party_id as string;
      const g = groups.get(key) ?? { key, label: x.name as string, minutes: 0, rates: new Set<number>(), valueMinor: 0, isDefault: true };
      g.minutes += m; g.valueMinor += value; g.rates.add(rate); if (own) g.isDefault = false;
      groups.set(key, g);
      minutes += m; valueMinor += value; costMinor += Number(x.cost_minor);
    }
    const own = [...groups.values()].filter((g) => !g.isDefault);
    const others = [...groups.values()].filter((g) => g.isDefault);
    const out: ClientHours["rows"] = own.map((g) => ({ key: g.key, label: g.label, minutes: g.minutes, rates: [...g.rates].sort((a, b) => a - b), valueMinor: g.valueMinor, isDefault: false }));
    if (others.length === 1) {
      const g = others[0]!;
      out.push({ key: g.key, label: g.label, minutes: g.minutes, rates: [...g.rates].sort((a, b) => a - b), valueMinor: g.valueMinor, isDefault: true });
    } else if (others.length > 1) {
      const rates = new Set<number>(others.flatMap((g) => [...g.rates]));
      out.push({ key: "default", label: "Other customers", minutes: others.reduce((a, g) => a + g.minutes, 0), rates: [...rates].sort((a, b) => a - b), valueMinor: others.reduce((a, g) => a + g.valueMinor, 0), isDefault: true });
    }
    out.sort((a, b) => (a.isDefault === b.isDefault ? b.valueMinor - a.valueMinor || a.label.localeCompare(b.label) : a.isDefault ? 1 : -1));
    return { rows: out, minutes, valueMinor, costMinor, costRateCents, costRates: [...costRates].sort((a, b) => a - b), aboveCostMinor: valueMinor - costMinor };
  }
}

/** A week's Monday for a message, as people read it: "Dec 7" (QA round 6, R6-09). */
export function weekLabel(weekStart: string): string {
  const [y, m, d] = weekStart.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/**
 * The database's own lock on submitted weeks (desk_time_entry_check) raises
 * P0001 "TIMESHEET_LOCKED: …". Should a write ever reach it, it is the same
 * conflict the code reports (409), not a server error (QA round 6, R6-02).
 */
export function lockedWeek(e: unknown): never {
  const err = e as { code?: unknown; message?: unknown } | null;
  if (err && err.code === "P0001" && typeof err.message === "string" && err.message.startsWith("TIMESHEET_LOCKED")) {
    const m = /week of (\d{4}-\d{2}-\d{2}) is (\w+)/.exec(err.message);
    fail("TIMESHEET_LOCKED", m ? `The week of ${weekLabel(m[1]!)} is ${m[2]!}. It takes no changes.` : "That week is locked. It takes no changes.");
  }
  throw e;
}
