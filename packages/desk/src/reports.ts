// Reports: how delivery, support and money went over a window of days, against
// the same number of days just before (decision 25 in the status doc). Worked
// out on read from what Desk and the ledger already keep; nothing is stored.
//
//   Delivery  work finished (items and points), median cycle time (from first
//             moving to In progress, or from being made if it never did, to
//             Done), median days waiting in Review, points finished per sprint,
//             and the active sprint's burndown (points not yet done at the end
//             of each day, for the items in the sprint now).
//   Support   tickets opened and solved, and the response targets met by
//             priority for tickets opened in the window. A ticket still waiting
//             counts as missed once its target has passed and is left out
//             until then.
//   Money     revenue (from the ledger, by the customer on each journal's
//             receivables line) against time cost (logged time at the loaded
//             rate) per customer. Partners and owners only, because it adds up
//             everyone's time, and members see only their own.

import { deskTimeZone, localDay } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import type { DeskUser } from "./auth";
import { DeskAuthError } from "./auth";
import { readSettings } from "./books";
import { PRIORITIES, TARGETS } from "./tickets";
import { can } from "./permissions";
import { expectedPoints, sprintDay, sprintLength } from "./board";

/** Weeks the sparklines run over, ending today. */
export const SPARK_WEEKS = 8;
/** The weeks the sparklines use: seven-day stretches ending today, oldest first. */
export function sparkWeeks(today: string): { from: string; to: string }[] {
  return Array.from({ length: SPARK_WEEKS }, (_, i) => {
    const to = day(at(today) - (SPARK_WEEKS - 1 - i) * 7 * DAY_MS);
    return { from: day(at(to) - 6 * DAY_MS), to };
  });
}

const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const DAY_MS = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const at = (d: string) => Date.parse(`${d}T00:00:00Z`);
export const WINDOWS = [7, 30, 90] as const;

/** The middle value, or the mean of the two middle values; null when there are none. One decimal. */
export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  const v = s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
  return Math.round(v * 10) / 10;
}

/** Time spent in one status from an item's status changes, in days. Still in it counts up to `until`. */
export function daysIn(status: string, changes: readonly { to: string; at: number }[], until: number): number {
  let total = 0;
  let since: number | null = null;
  for (const c of changes) {
    if (since !== null) { total += c.at - since; since = null; }
    if (c.to === status) since = c.at;
  }
  if (since !== null) total += until - since;
  return total / DAY_MS;
}

export interface Window { days: number; from: string; to: string; priorFrom: string; priorTo: string }
export interface Delivery {
  itemsDone: number; priorItemsDone: number;
  pointsDone: number; priorPointsDone: number;
  /** Median days from starting work to done; null when nothing finished. */
  cycleDays: number | null; priorCycleDays: number | null;
  /** Median days an item finished in the window spent waiting in Review. */
  reviewDays: number | null; priorReviewDays: number | null;
  sprints: { id: string; name: string; status: "active" | "completed"; points: number; items: number }[];
  burndown: {
    sprintName: string; startsOn: string; endsOn: string; totalPoints: number; days: { date: string; left: number; ideal: number }[];
    /** Points Taper expects done by the last day: the Board's plain pace (no percent sure); null before day 3. */
    expected: number | null;
  } | null;
  /** Median cycle and review days for each of the last eight weeks, oldest first (B4 slice 13's sparklines); null for a week with nothing finished. */
  weekly: { weekOf: string; cycleDays: number | null; reviewDays: number | null }[];
}
export interface Support {
  opened: number; priorOpened: number;
  solved: number; priorSolved: number;
  perWeek: { weekOf: string; opened: number; solved: number }[];
  /** Tickets solved in each of the last eight weeks, oldest first (the sparkline on "Tickets solved per week"). */
  solvedWeekly: { weekOf: string; solved: number }[];
  targets: { priority: string; replyHours: number; fixHours: number; tickets: number; replyMet: number; replyCounted: number; fixMet: number; fixCounted: number }[];
}
export interface MoneyRow { customerId: string | null; customerName: string; revenueCents: number; minutes: number; timeCostCents: number; marginCents: number }
export interface Money { rows: MoneyRow[]; revenueCents: number; timeCostCents: number; marginCents: number; minutes: number }
export interface Reports { today: string; window: Window; delivery: Delivery; support: Support; money: Money | null }

export function windowOf(days: number, today: string): Window {
  const to = today, from = day(at(today) - (days - 1) * DAY_MS);
  return { days, from, to, priorFrom: day(at(from) - days * DAY_MS), priorTo: day(at(from) - DAY_MS) };
}

export class DeskReports {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly: true });
  }

  async get(by: DeskUser, q: { days?: unknown } = {}): Promise<Reports> {
    if (by.kind !== "staff" || !can(by, "work:view") || !can(by, "tickets:view_all")) fail("ROLE_NOT_ALLOWED", "You can't see the reports.");
    const days = q.days === undefined || q.days === "" ? 30 : Number(q.days);
    if (!WINDOWS.includes(days as (typeof WINDOWS)[number])) fail("BAD_INPUT", "Pick 7, 30 or 90 days.");
    const nowMs = this.now().getTime();
    const today = localDay(nowMs);
    const w = windowOf(days, today);
    return this.tx(async (c) => ({
      today, window: w,
      delivery: await this.delivery(c, w, today),
      support: await this.support(c, w, nowMs),
      money: can(by, "time:approve") && can(by, "books:view") ? await this.money(c, w) : null,
    }));
  }

  private async delivery(c: SqlClient, w: Window, today: string): Promise<Delivery> {
    const { rows: done } = await c.query(
      `select i.id, coalesce(i.points, 0) as points, i.created_at, i.done_at,
              coalesce((select json_agg(json_build_object('to', e.to_value, 'at', e.created_at) order by e.id)
                          from desk_work_event e where e.org_id = i.org_id and e.item_id = i.id and e.kind = 'status'), '[]') as changes
         from desk_work_item i
        where i.status = 'done' and i.done_at >= $1::date and i.done_at < $2::date + 1`, [sparkWeeks(today)[0]!.from < w.priorFrom ? sparkWeeks(today)[0]!.from : w.priorFrom, w.to]);
    const inWindow = (d: Date, from: string, to: string) => { const x = localDay(d); return x >= from && x <= to; };
    const stats = (from: string, to: string) => {
      const items = done.filter((r) => inWindow(new Date(r.done_at as string), from, to));
      const cycle: number[] = [], review: number[] = [];
      for (const r of items) {
        const changes = (r.changes as { to: string; at: string }[]).map((x) => ({ to: x.to, at: new Date(x.at).getTime() }));
        const doneAt = new Date(r.done_at as string).getTime();
        const started = changes.find((x) => x.to === "in_progress")?.at ?? new Date(r.created_at as string).getTime();
        cycle.push(Math.max(0, doneAt - started) / DAY_MS);
        review.push(daysIn("review", changes, doneAt));
      }
      return { items: items.length, points: items.reduce((t, r) => t + Number(r.points), 0), cycle: median(cycle), review: median(review) };
    };
    const now = stats(w.from, w.to), prior = stats(w.priorFrom, w.priorTo);
    const weekly = sparkWeeks(today).map((x) => { const st = stats(x.from, x.to); return { weekOf: x.from, cycleDays: st.cycle, reviewDays: st.review }; });

    const { rows: sprints } = await c.query(
      `select s.id, s.name, s.status, s.starts_on::text as starts_on, s.ends_on::text as ends_on,
              count(i.id) filter (where i.status = 'done') as items, coalesce(sum(i.points) filter (where i.status = 'done'), 0) as points
         from desk_sprint s left join desk_work_item i on i.org_id = s.org_id and i.sprint_id = s.id
        where s.status in ('active', 'completed')
        group by s.id order by s.starts_on desc limit 6`);
    let burndown: Delivery["burndown"] = null;
    const active = sprints.find((s) => s.status === "active");
    if (active) {
      const { rows: items } = await c.query(
        "select coalesce(points, 0) as points, done_at from desk_work_item where sprint_id = $1", [active.id]);
      const total = items.reduce((t, r) => t + Number(r.points), 0);
      const start = at(String(active.starts_on)), end = at(String(active.ends_on));
      const span = Math.max(1, Math.round((end - start) / DAY_MS));
      const last = Math.min(end, at(today));
      const list: { date: string; left: number; ideal: number }[] = [];
      for (let d = start; d <= last; d += DAY_MS) {
        const left = total - items.filter((r) => r.done_at && localDay(new Date(r.done_at as string)) <= day(d)).reduce((t, r) => t + Number(r.points), 0);
        list.push({ date: day(d), left, ideal: Math.round((total * (1 - (d - start) / DAY_MS / span)) * 10) / 10 });
      }
      const doneNow = total - (list[list.length - 1]?.left ?? total);
      const expected = expectedPoints(total, doneNow, sprintDay(String(active.starts_on), String(active.ends_on), today), sprintLength(String(active.starts_on), String(active.ends_on)));
      burndown = { sprintName: String(active.name), startsOn: String(active.starts_on), endsOn: String(active.ends_on), totalPoints: total, days: list, expected };
    }
    return {
      itemsDone: now.items, priorItemsDone: prior.items, pointsDone: now.points, priorPointsDone: prior.points,
      cycleDays: now.cycle, priorCycleDays: prior.cycle, reviewDays: now.review, priorReviewDays: prior.review,
      sprints: sprints.reverse().map((s) => ({ id: String(s.id), name: String(s.name), status: s.status as "active" | "completed", points: Number(s.points), items: Number(s.items) })),
      burndown, weekly,
    };
  }

  private async support(c: SqlClient, w: Window, nowMs: number): Promise<Support> {
    const { rows } = await c.query(
      `select priority, created_at, resolved_at, first_response_at, reply_due_at, fix_due_at from desk_ticket
        where created_at >= $1::date or resolved_at >= $1::date`, [sparkWeeks(localDay(nowMs))[0]!.from < w.priorFrom ? sparkWeeks(localDay(nowMs))[0]!.from : w.priorFrom]);
    const ms = (v: unknown) => (v == null ? null : new Date(v as string).getTime());
    const between = (v: number | null, from: string, to: string) => { if (v === null) return false; const x = localDay(v); return x >= from && x <= to; };
    const count = (k: "created_at" | "resolved_at", from: string, to: string) => rows.filter((r) => between(ms(r[k]), from, to)).length;

    const weeks: Support["perWeek"] = [];
    for (let d = at(w.from); d <= at(w.to); d += 7 * DAY_MS) {
      const end = day(Math.min(d + 6 * DAY_MS, at(w.to)));
      weeks.push({ weekOf: day(d), opened: count("created_at", day(d), end), solved: count("resolved_at", day(d), end) });
    }

    const opened = rows.filter((r) => between(ms(r.created_at), w.from, w.to));
    const targets = PRIORITIES.map((p) => {
      const mine = opened.filter((r) => r.priority === p);
      let replyMet = 0, replyCounted = 0, fixMet = 0, fixCounted = 0;
      for (const r of mine) {
        const reply = ms(r.first_response_at), replyDue = ms(r.reply_due_at)!;
        if (reply !== null) { replyCounted++; if (reply <= replyDue) replyMet++; } else if (nowMs > replyDue) replyCounted++;
        const fixed = ms(r.resolved_at), fixDue = ms(r.fix_due_at)!;
        if (fixed !== null) { fixCounted++; if (fixed <= fixDue) fixMet++; } else if (nowMs > fixDue) fixCounted++;
      }
      return { priority: p, ...TARGETS[p], tickets: mine.length, replyMet, replyCounted, fixMet, fixCounted };
    });
    return {
      opened: opened.length, priorOpened: count("created_at", w.priorFrom, w.priorTo),
      solved: count("resolved_at", w.from, w.to), priorSolved: count("resolved_at", w.priorFrom, w.priorTo),
      perWeek: weeks, targets,
      solvedWeekly: sparkWeeks(localDay(nowMs)).map((x) => ({ weekOf: x.from, solved: count("resolved_at", x.from, x.to) })),
    };
  }

  private async money(c: SqlClient, w: Window): Promise<Money> {
    const s = await readSettings(c);
    const revenue = new Map<string, number>();
    if (s) {
      // Each journal's customer is the party on its receivables line; its revenue is what it credited to revenue accounts.
      const { rows } = await c.query(
        `select ar.party_id, (-sum(l.functional_amount))::text as cents
           from journal_line l
           join account a on a.id = l.account_id and a.account_type = 'revenue'
           join book_layer b on b.id = l.book_layer_id and b.kind = 'base'
           join journal j on j.id = l.journal_id and j.journal_type <> 'closing'
           join lateral (select x.party_id from journal_line x where x.journal_id = l.journal_id and x.account_id = $2 and x.party_id is not null limit 1) ar on true
          where l.org_id = $1 and l.entity_id = $3 and l.effective_date between $4::date and $5::date
          group by ar.party_id`, [this.orgId, s.receivablesAccountId, s.entityId, w.from, w.to]);
      for (const r of rows) revenue.set(String(r.party_id), Number(r.cents));
    }
    const { rows: time } = await c.query(
      `select party_id, sum(minutes)::int as minutes, sum(cost_minor)::text as cost from desk_time_entry
        where work_date between $1::date and $2::date group by party_id`, [w.from, w.to]);
    const ids = new Set<string>([...revenue.keys(), ...time.filter((t) => t.party_id).map((t) => String(t.party_id))]);
    const { rows: names } = ids.size ? await c.query("select id, name from party where id = any($1::uuid[])", [[...ids]]) : { rows: [] };
    const nameOf = new Map(names.map((r) => [String(r.id), String(r.name)]));
    const rows: MoneyRow[] = [...ids].map((id) => {
      const t = time.find((x) => String(x.party_id) === id);
      const revenueCents = revenue.get(id) ?? 0, timeCostCents = Number(t?.cost ?? 0);
      return { customerId: id, customerName: nameOf.get(id) ?? "Unknown", revenueCents, minutes: Number(t?.minutes ?? 0), timeCostCents, marginCents: revenueCents - timeCostCents };
    });
    const internal = time.find((x) => x.party_id === null);
    if (internal) rows.push({ customerId: null, customerName: "Not for a customer", revenueCents: 0, minutes: Number(internal.minutes), timeCostCents: Number(internal.cost), marginCents: -Number(internal.cost) });
    rows.sort((a, b) => (a.customerId === null ? 1 : b.customerId === null ? -1 : b.revenueCents - a.revenueCents || a.customerName.localeCompare(b.customerName)));
    const sum = (k: "revenueCents" | "timeCostCents" | "minutes") => rows.reduce((t, r) => t + r[k], 0);
    return { rows, revenueCents: sum("revenueCents"), timeCostCents: sum("timeCostCents"), minutes: sum("minutes"), marginCents: sum("revenueCents") - sum("timeCostCents") };
  }
}
