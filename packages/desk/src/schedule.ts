// Schedule: when a project's work will be done, given hours estimates and
// "waits for" links between its work items. Team only. Viewers read
// (`plan:view`); members and above change estimates and links (`plan:edit`).
//
// Nothing here is stored but the estimates and links. Dates, slack and the
// path that sets the release date are worked out on read by `computeSchedule`,
// in whole working days (Monday to Friday, 8 hours a day, one person-day per
// task; people's workload is the Workload screen's business). A task with no
// estimate counts as one day and is marked unestimated.

import { deskTimeZone, localDay } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";

export const HOURS_PER_DAY = 8;

export interface ScheduleInput {
  id: string;
  hours: number | null;
  /** The day it was finished, if it is done. */
  doneOn: string | null;
  dependsOn: string[];
}
export interface ScheduledTask {
  id: string;
  done: boolean;
  estimated: boolean;
  days: number;
  startsOn: string;
  finishesOn: string;
  /** Working days it can slip without moving the release. */
  slackDays: number;
  critical: boolean;
}
export interface ScheduleResult {
  tasks: ScheduledTask[];
  /** Last working day of the last open task, or null if everything is done. */
  releaseOn: string | null;
}

const DAY_MS = 86_400_000;
// 1970-01-05 was a Monday.
const toDays = (d: string): number => Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY_MS) - 4;
/** Working-day index of a date, weekends rolling to the next Monday. */
export function workdayIndex(d: string): number {
  const n = toDays(d);
  const week = Math.floor(n / 7), dow = n - week * 7;
  return dow < 5 ? week * 5 + dow : (week + 1) * 5;
}
export function workdayDate(idx: number): string {
  const week = Math.floor(idx / 5), dow = idx - week * 5;
  return new Date((week * 7 + dow + 4) * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Working days that skip company holidays as well as weekends. `index` numbers
 * working days the way `workdayIndex` does, less the holidays before them (a
 * holiday rolls to the next working day); `date` turns such a number back into
 * its day. With no holidays they are `workdayIndex` and `workdayDate`.
 */
export function workCalendar(holidays: readonly string[] = []): { index: (d: string) => number; date: (i: number) => string } {
  const hol = [...new Set(holidays.filter((d) => workdayDate(workdayIndex(d)) === d).map(workdayIndex))].sort((a, b) => a - b);
  const isHoliday = new Set(hol);
  const before = (w: number) => { let lo = 0, hi = hol.length; while (lo < hi) { const m = (lo + hi) >> 1; if (hol[m]! < w) lo = m + 1; else hi = m; } return lo; };
  return {
    index: (d) => { let w = workdayIndex(d); while (isHoliday.has(w)) w++; return w - before(w); },
    date: (i) => {
      let w = i;
      for (;;) {
        while (isHoliday.has(w)) w++;
        const v = w - before(w);
        if (v === i) return workdayDate(w);
        w += i - v;
      }
    },
  };
}

/**
 * Forward pass for start and finish, backward pass for slack. `slip` adds
 * working days to one task, for the what-if. Throws if the links loop.
 */
export function computeSchedule(
  inputs: ScheduleInput[], opts: { today: string; startsOn?: string | null; slip?: { id: string; days: number }; holidays?: readonly string[] },
): ScheduleResult {
  const cal = workCalendar(opts.holidays);
  const base = cal.index(opts.startsOn && opts.startsOn > opts.today ? opts.startsOn : opts.today);
  const byId = new Map(inputs.map((t) => [t.id, t]));
  const deps = (t: ScheduleInput) => t.dependsOn.filter((d) => byId.has(d));
  const days = (t: ScheduleInput) => (t.doneOn ? 0 : Math.max(1, Math.ceil((t.hours ?? HOURS_PER_DAY) / HOURS_PER_DAY)) + (opts.slip?.id === t.id ? opts.slip.days : 0));

  const es = new Map<string, number>(), ef = new Map<string, number>();
  const visiting = new Set<string>();
  const forward = (id: string): void => {
    if (ef.has(id)) return;
    if (visiting.has(id)) throw new Error("LOOP");
    visiting.add(id);
    const t = byId.get(id)!;
    let start = base;
    for (const d of deps(t)) { forward(d); if (!byId.get(d)!.doneOn) start = Math.max(start, ef.get(d)!); }
    es.set(id, start); ef.set(id, start + days(t));
    visiting.delete(id);
  };
  for (const t of inputs) forward(t.id);

  const open = inputs.filter((t) => !t.doneOn);
  const end = open.reduce((m, t) => Math.max(m, ef.get(t.id)!), 0);
  const succ = new Map<string, string[]>();
  for (const t of open) for (const d of deps(t)) if (!byId.get(d)!.doneOn) succ.set(d, [...(succ.get(d) ?? []), t.id]);
  const lf = new Map<string, number>();
  const backward = (id: string): number => {
    const known = lf.get(id);
    if (known !== undefined) return known;
    const next = succ.get(id) ?? [];
    const v = next.length === 0 ? end : Math.min(...next.map((s) => backward(s) - days(byId.get(s)!)));
    lf.set(id, v);
    return v;
  };

  const tasks = inputs.map((t): ScheduledTask => {
    if (t.doneOn) return { id: t.id, done: true, estimated: true, days: 0, startsOn: t.doneOn, finishesOn: t.doneOn, slackDays: 0, critical: false };
    const d = days(t), slack = backward(t.id) - days(t) - es.get(t.id)!;
    return {
      id: t.id, done: false, estimated: t.hours !== null, days: d,
      startsOn: cal.date(es.get(t.id)!), finishesOn: cal.date(ef.get(t.id)! - 1), slackDays: slack, critical: slack === 0,
    };
  });
  return { tasks, releaseOn: open.length === 0 ? null : cal.date(end - 1) };
}

/** The company holidays, as days, read in the caller's transaction. */
export async function companyHolidays(c: SqlClient): Promise<string[]> {
  return (await c.query("select day::text as day from desk_holiday order by day")).rows.map((r) => String(r.day));
}

export interface ScheduleTask extends ScheduledTask {
  number: number;
  title: string;
  status: string;
  assigneeName: string | null;
  hours: number | null;
  dependsOn: string[];
}
export interface ProjectSchedule {
  projectId: string;
  projectName: string;
  today: string;
  startsOn: string | null;
  targetOn: string | null;
  tasks: ScheduleTask[];
  releaseOn: string | null;
  /** Set when a what-if is applied: the release without it, and the shift in working days. */
  baselineReleaseOn: string | null;
  shiftDays: number;
  /** Plain-language reason for the release date. */
  because: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const id = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
};
const dateOut = (v: unknown): string | null => (v == null ? null : typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));

export class DeskSchedule {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  private view(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't see the schedule."); }
  private edit(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:edit")) fail("ROLE_NOT_ALLOWED", "You can't change the schedule."); }

  /** `slip` is `{ itemId, days }` for a what-if; nothing is saved. */
  async get(projectId: string, by: DeskUser, slip?: { itemId: unknown; days: unknown }): Promise<ProjectSchedule> {
    this.view(by);
    const pid = id(projectId, "project");
    let slipArg: { id: string; days: number } | undefined;
    if (slip && slip.itemId) {
      const n = typeof slip.days === "number" ? slip.days : Number(slip.days);
      if (!Number.isInteger(n) || n < 1 || n > 365) fail("BAD_INPUT", "Slip by a whole number of days from 1 to 365.");
      slipArg = { id: id(slip.itemId, "work item"), days: n };
    }
    return this.tx(async (c) => {
      const p = (await c.query("select id, name, starts_on, target_on from desk_project where id = $1", [pid])).rows[0];
      if (!p) fail("NOT_FOUND", "No such project.");
      const items = (await c.query(
        `select i.id, i.number, i.title, i.status, i.estimate_hours, i.done_at, a.name as assignee_name
           from desk_work_item i left join desk_user a on a.id = i.assignee_id and a.org_id = i.org_id
          where i.project_id = $1 order by i.number`, [pid])).rows;
      if (slipArg && !items.some((r) => r.id === slipArg!.id)) fail("NOT_FOUND", "That work item isn't in this project.");
      const links = (await c.query(
        `select d.item_id, d.depends_on_id from desk_work_dependency d join desk_work_item i on i.id = d.item_id and i.org_id = d.org_id
          where i.project_id = $1`, [pid])).rows;
      const today = localDay(this.now());
      const inputs: ScheduleInput[] = items.map((r) => ({
        id: r.id as string, hours: (r.estimate_hours as number | null) ?? null,
        doneOn: r.status === "done" ? (r.done_at ? localDay(r.done_at as Date) : today) : null,
        dependsOn: links.filter((l) => l.item_id === r.id).map((l) => l.depends_on_id as string),
      }));
      const startsOn = dateOut(p!.starts_on);
      const holidays = await companyHolidays(c);
      const cal = workCalendar(holidays);
      const run = (s?: { id: string; days: number }) => computeSchedule(inputs, { today, startsOn, holidays, ...(s ? { slip: s } : {}) });
      const base = run(), result = slipArg ? run(slipArg) : base;
      const byId = new Map(items.map((r) => [r.id as string, r]));
      const tasks = result.tasks.map((t): ScheduleTask => {
        const r = byId.get(t.id)!;
        return { ...t, number: r.number as number, title: r.title as string, status: r.status as string,
          assigneeName: (r.assignee_name as string | null) ?? null, hours: (r.estimate_hours as number | null) ?? null,
          dependsOn: inputs.find((i) => i.id === t.id)!.dependsOn };
      });
      const shift = base.releaseOn && result.releaseOn ? cal.index(result.releaseOn) - cal.index(base.releaseOn) : 0;
      const crit = tasks.filter((t) => t.critical).sort((x, y) => x.startsOn.localeCompare(y.startsOn) || x.number - y.number);
      const because = result.releaseOn === null ? "Everything in this project is done."
        : crit.length === 0 ? "Nothing is waiting on anything else."
        : crit.length === 1 ? `TD-${crit[0]!.number} sets the finish date.`
        : `${crit.map((t) => `TD-${t.number}`).join(", ")} run back to back, so a delay to any of them moves the finish.`;
      return {
        projectId: pid, projectName: p!.name as string, today, startsOn, targetOn: dateOut(p!.target_on), tasks,
        releaseOn: result.releaseOn, baselineReleaseOn: slipArg ? base.releaseOn : null, shiftDays: slipArg ? shift : 0, because,
      };
    }, true);
  }

  async setEstimate(by: DeskUser, itemId: string, hours: unknown): Promise<void> {
    this.edit(by);
    const iid = id(itemId, "work item");
    const h = hours === null || hours === "" ? null : hours;
    if (h !== null && (typeof h !== "number" || !Number.isInteger(h) || h < 1 || h > 1000)) fail("BAD_INPUT", "Estimate hours must be a whole number from 1 to 1000.");
    await this.tx(async (c) => {
      const r = await c.query("select 1 from desk_work_item where id = $1 for update", [iid]);
      if (!r.rows[0]) fail("NOT_FOUND", "No such work item.");
      await c.query("update desk_work_item set estimate_hours = $2, updated_at = $3, version = version + 1 where id = $1", [iid, h, this.now()]);
    });
  }

  /** `itemId` waits for `dependsOnId`. A retry adds nothing. Loops are refused. */
  async addLink(by: DeskUser, itemId: unknown, dependsOnId: unknown): Promise<void> {
    this.edit(by);
    const a = id(itemId, "work item"), b = id(dependsOnId, "work item");
    if (a === b) fail("BAD_INPUT", "A work item can't wait for itself.");
    await this.tx(async (c) => {
      const items = await c.query("select id, project_id from desk_work_item where id = any($1::uuid[])", [[a, b]]);
      if (items.rows.length !== 2) fail("NOT_FOUND", "No such work item.");
      const [p1, p2] = items.rows.map((r) => r.project_id as string | null);
      if (!p1 || p1 !== p2) fail("BAD_INPUT", "Both work items must be in the same project.");
      // Would b already (directly or not) wait for a? Then a loop.
      const loop = await c.query(
        `with recursive up(id) as (
           select depends_on_id from desk_work_dependency where item_id = $2
           union select d.depends_on_id from desk_work_dependency d join up on d.item_id = up.id)
         select 1 from up where id = $1`, [a, b]);
      if (loop.rows[0]) fail("BAD_INPUT", "That would make the work wait on itself in a circle.");
      await c.query(
        "insert into desk_work_dependency (org_id, item_id, depends_on_id, created_by) values ($1, $2, $3, $4) on conflict do nothing",
        [this.orgId, a, b, by.id]);
    });
  }

  async removeLink(by: DeskUser, itemId: unknown, dependsOnId: unknown): Promise<void> {
    this.edit(by);
    const a = id(itemId, "work item"), b = id(dependsOnId, "work item");
    await this.tx(async (c) => { await c.query("delete from desk_work_dependency where item_id = $1 and depends_on_id = $2", [a, b]); });
  }
}
