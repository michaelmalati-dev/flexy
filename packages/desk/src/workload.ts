// Workload: each team member's assigned hours against their available hours,
// week by week. Team only. Viewers read (`plan:view`). You may set your own
// time off; partners and owners (`time:approve`) set anyone's time off and
// everyone's weekly hours.
//
// Nothing about the load is stored. It is worked out on read: an open work item
// assigned to someone counts its estimate (8 hours if it has none) spread evenly
// over the working days it is planned for. A project's work is planned by the
// Schedule; other work in a sprint is planned across the sprint's dates; work in
// neither has no dates and is reported apart as "unscheduled". Available hours
// are the weekly hours (40 unless set) less a day's share for each weekday off.

import { deskTimeZone, localDay, realDay } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";
import { HOURS_PER_DAY, companyHolidays, computeSchedule, workdayDate, workdayIndex, type ScheduleInput } from "./schedule";

export const DEFAULT_WEEKLY_HOURS = 40;
export const WEEKS_SHOWN = 4;

export interface LoadTask { id: string; number: number; title: string; assigneeId: string; hours: number; startIdx: number; endIdx: number; project?: string | null }
export interface LoadPerson { id: string; name: string; weeklyHours: number }
export interface LoadOff { userId: string; startsOn: string; endsOn: string }

export type LoadBand = "off" | "under" | "ok" | "full" | "over";
export interface LoadCell {
  weekStart: string;
  capacityHours: number;
  assignedHours: number;
  /** Whole percent; null when there are no available hours. */
  percent: number | null;
  band: LoadBand;
  /** The work behind the hours, with its project's name (the "Ways to fix" card matches skills against both). */
  items: { id: string; number: number; title: string; hours: number; project: string | null }[];
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export function bandOf(percent: number | null): LoadBand {
  if (percent === null) return "off";
  if (percent < 70) return "under";
  if (percent < 90) return "ok";
  if (percent <= 100) return "full";
  return "over";
}

/** One row of cells for a person: `weekIdx` are the working-day indexes of each Monday shown. */
export function personWeeks(p: LoadPerson, tasks: LoadTask[], off: LoadOff[], weekIdx: number[]): LoadCell[] {
  const offIdx = new Set<number>();
  for (const o of off) {
    for (let i = workdayIndex(o.startsOn), end = lastWorkdayIdx(o.endsOn); i <= end; i++) offIdx.add(i);
  }
  return weekIdx.map((w) => {
    let offDays = 0;
    for (let i = w; i < w + 5; i++) if (offIdx.has(i)) offDays++;
    const capacity = r1(p.weeklyHours - (offDays * p.weeklyHours) / 5);
    let assigned = 0;
    const items: LoadCell["items"] = [];
    for (const t of tasks) {
      if (t.assigneeId !== p.id) continue;
      const days = t.endIdx - t.startIdx + 1;
      const overlap = Math.min(t.endIdx, w + 4) - Math.max(t.startIdx, w) + 1;
      if (overlap <= 0) continue;
      const h = (t.hours * overlap) / days;
      assigned += h;
      items.push({ id: t.id, number: t.number, title: t.title, hours: r1(h), project: t.project ?? null });
    }
    assigned = r1(assigned);
    const percent = capacity > 0 ? Math.round((assigned / capacity) * 100) : null;
    return { weekStart: workdayDate(w), capacityHours: capacity, assignedHours: assigned, percent, band: bandOf(percent), items: items.sort((a, b) => b.hours - a.hours || a.number - b.number) };
  });
}

/** Index of the last working day on or before a date (a weekend end counts as that Friday). */
function lastWorkdayIdx(d: string): number {
  const i = workdayIndex(d);
  return workdayDate(i) === d ? i : i - 1;
}

export interface WorkloadPerson extends LoadPerson {
  /** The build's role name (decision 39), shown under the name when no skills are set. */
  role: string;
  /** Skills a partner or owner typed (decision 41, migration 0079), in order; empty when none. */
  skills: string[];
  cells: LoadCell[];
  /** Open assigned work with no dates, and how many hours it adds up to. */
  unscheduledItems: number;
  unscheduledHours: number;
  timeOff: { id: string; startsOn: string; endsOn: string; note: string | null }[];
}
export interface Workload { weeks: string[]; people: WorkloadPerson[]; today: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const id = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
};
const dateIn = (v: unknown, field: string): string => {
  if (typeof v !== "string" || !DAY.test(v) || !realDay(v)) fail("BAD_INPUT", `The ${field} must be a date.`);
  return v as string;
};
const dateOut = (v: unknown): string => (typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));

export const MAX_SKILLS = 6;
/** Skills from a comma list or an array: trimmed, 1 to 30 characters, at most six, repeats dropped ignoring case. */
export function parseSkills(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  const raw = typeof v === "string" ? v.split(",") : Array.isArray(v) ? v : fail("BAD_INPUT", "Skills must be a list.");
  if ((raw as unknown[]).length > 50) fail("BAD_INPUT", `At most ${MAX_SKILLS} skills.`);
  const out: string[] = [];
  for (const x of raw as unknown[]) {
    if (typeof x !== "string") fail("BAD_INPUT", "Each skill must be text.");
    const s = (x as string).trim().replace(/\s+/g, " ");
    if (s === "") continue;
    if (s.length > 30) fail("BAD_INPUT", "A skill can be at most 30 characters.");
    if (!out.some((o) => o.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  if (out.length > MAX_SKILLS) fail("BAD_INPUT", `At most ${MAX_SKILLS} skills.`);
  return out;
}

/** Whether a skill names this work: its title or its project's name contains the skill as a word start, ignoring case. */
export function skillMatches(skill: string, item: { title: string; project: string | null }): boolean {
  const esc = skill.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^a-z0-9])${esc}`, "i");
  return re.test(item.title) || (item.project !== null && re.test(item.project));
}

export class DeskWorkload {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  private view(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't see the workload."); }
  private manager(by: DeskUser): boolean { return by.kind === "staff" && can(by, "time:approve"); }

  async get(by: DeskUser, opts: { from?: unknown } = {}): Promise<Workload> {
    this.view(by);
    const today = localDay(this.now());
    const from = opts.from === undefined || opts.from === "" ? today : dateIn(opts.from, "start date");
    const first = Math.floor(workdayIndex(from) / 5) * 5;
    const weekIdx = Array.from({ length: WEEKS_SHOWN }, (_, i) => first + i * 5);
    const lastDay = workdayDate(weekIdx[WEEKS_SHOWN - 1]! + 4);

    return this.tx(async (c) => {
      const team = (await c.query(
        `select u.id, u.name, u.role, coalesce(k.weekly_hours, $1) as weekly_hours, coalesce(sk.skills, '{}') as skills
           from desk_user u left join desk_capacity k on k.user_id = u.id and k.org_id = u.org_id
           left join desk_person_skills sk on sk.user_id = u.id and sk.org_id = u.org_id
          where u.kind = 'staff' and u.status = 'active' order by lower(u.name)`, [DEFAULT_WEEKLY_HOURS])).rows;
      const offRows = (await c.query("select id, user_id, starts_on, ends_on, note from desk_time_off where ends_on >= $1 and starts_on <= $2 order by starts_on", [workdayDate(first), lastDay])).rows;
      // A company holiday is a day off for everyone.
      const holidays = await companyHolidays(c);
      const items = (await c.query(
        `select i.id, i.number, i.title, i.status, i.assignee_id, i.estimate_hours, i.project_id, i.done_at, s.starts_on as sprint_start, s.ends_on as sprint_end,
                pr.name as project_name
           from desk_work_item i left join desk_sprint s on s.id = i.sprint_id and s.org_id = i.org_id
           left join desk_project pr on pr.id = i.project_id and pr.org_id = i.org_id
          where (i.status <> 'done' and i.assignee_id is not null)
             or i.project_id is not null`)).rows;
      const projectIds = [...new Set(items.filter((r) => r.project_id).map((r) => r.project_id as string))];
      const projects = projectIds.length
        ? (await c.query("select id, starts_on from desk_project where id = any($1::uuid[]) and status <> 'done'", [projectIds])).rows : [];
      const links = projectIds.length
        ? (await c.query("select item_id, depends_on_id from desk_work_dependency")).rows : [];

      // Dates for work in a project come from that project's schedule.
      const dated = new Map<string, { startIdx: number; endIdx: number }>();
      for (const p of projects) {
        const inputs: ScheduleInput[] = items.filter((r) => r.project_id === p.id).map((r) => ({
          id: r.id as string, hours: (r.estimate_hours as number | null) ?? null,
          doneOn: r.status === "done" ? (r.done_at ? localDay(r.done_at as Date) : today) : null,
          dependsOn: links.filter((l) => l.item_id === r.id).map((l) => l.depends_on_id as string),
        }));
        for (const t of computeSchedule(inputs, { today, startsOn: p.starts_on ? dateOut(p.starts_on) : null, holidays }).tasks) {
          if (!t.done) dated.set(t.id, { startIdx: workdayIndex(t.startsOn), endIdx: workdayIndex(t.finishesOn) });
        }
      }

      const tasks: LoadTask[] = [];
      const loose = new Map<string, { n: number; h: number }>();
      for (const r of items) {
        if (r.status === "done" || !r.assignee_id) continue;
        const hours = (r.estimate_hours as number | null) ?? HOURS_PER_DAY;
        let span = dated.get(r.id as string);
        if (!span && r.sprint_start && r.sprint_end) {
          const s = dateOut(r.sprint_start), e = dateOut(r.sprint_end);
          const startIdx = workdayIndex(s > today ? s : today);
          span = { startIdx, endIdx: Math.max(startIdx, lastWorkdayIdx(e)) };
        }
        if (!span) {
          const cur = loose.get(r.assignee_id as string) ?? { n: 0, h: 0 };
          loose.set(r.assignee_id as string, { n: cur.n + 1, h: cur.h + hours });
          continue;
        }
        tasks.push({ id: r.id as string, number: r.number as number, title: r.title as string, assigneeId: r.assignee_id as string, hours, ...span, project: (r.project_name as string | null) ?? null });
      }

      const people = team.map((u): WorkloadPerson => {
        const p: LoadPerson = { id: u.id as string, name: u.name as string, weeklyHours: u.weekly_hours as number };
        const mine = offRows.filter((o) => o.user_id === p.id);
        const l = loose.get(p.id);
        return {
          ...p, role: u.role as string, skills: (u.skills as string[] | null) ?? [],
          cells: personWeeks(p, tasks, [...mine.map((o) => ({ userId: p.id, startsOn: dateOut(o.starts_on), endsOn: dateOut(o.ends_on) })), ...holidays.map((d) => ({ userId: p.id, startsOn: d, endsOn: d }))], weekIdx),
          unscheduledItems: l?.n ?? 0, unscheduledHours: l?.h ?? 0,
          timeOff: mine.map((o) => ({ id: o.id as string, startsOn: dateOut(o.starts_on), endsOn: dateOut(o.ends_on), note: (o.note as string | null) ?? null })),
        };
      });
      return { weeks: weekIdx.map((w) => workdayDate(w)), people, today };
    }, true);
  }

  /** Weekly hours for a team login. Partners and owners only. */
  async setWeeklyHours(by: DeskUser, userId: unknown, hours: unknown): Promise<void> {
    if (!this.manager(by)) fail("ROLE_NOT_ALLOWED", "Only partners and owners set weekly hours.");
    const uid = id(userId, "user");
    if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 80) fail("BAD_INPUT", "Weekly hours must be a whole number from 1 to 80.");
    await this.tx(async (c) => {
      const u = await c.query("select 1 from desk_user where id = $1 and kind = 'staff'", [uid]);
      if (!u.rows[0]) fail("NOT_FOUND", "No such team login.");
      await c.query(
        `insert into desk_capacity (org_id, user_id, weekly_hours, updated_at) values ($1, $2, $3, $4)
           on conflict (org_id, user_id) do update set weekly_hours = excluded.weekly_hours, updated_at = excluded.updated_at`,
        [this.orgId, uid, hours, this.now()]);
    });
  }

  /** Time off that overlaps a stretch of days, for "Away Dec 24 to 27" on the Backlog (B4 slice 8). */
  async awayBetween(by: DeskUser, from: string, to: string): Promise<LoadOff[]> {
    this.view(by);
    return this.tx(async (c) => {
      const { rows } = await c.query(
        "select user_id, starts_on, ends_on from desk_time_off where starts_on <= $2 and ends_on >= $1 order by starts_on", [from, to]);
      return rows.map((r) => ({ userId: r.user_id as string, startsOn: dateOut(r.starts_on), endsOn: dateOut(r.ends_on) }));
    }, true);
  }

  /** Sprint points each team login can take (B4 slice 8, decision 41); a login with none set is missing from the map. */
  async pointsCapacity(by: DeskUser): Promise<Map<string, number>> {
    if (by.kind !== "staff" || !can(by, "work:view")) fail("ROLE_NOT_ALLOWED", "You can't see sprint capacity.");
    return this.tx(async (c) => {
      const { rows } = await c.query("select user_id, points from desk_points_capacity");
      return new Map(rows.map((r) => [r.user_id as string, r.points as number]));
    }, true);
  }

  /** Set the points a team login can take in a sprint. Partners and owners only; null takes the figure away. */
  async setPointsCapacity(by: DeskUser, userId: unknown, points: unknown): Promise<void> {
    if (!this.manager(by)) fail("ROLE_NOT_ALLOWED", "Only partners and owners set sprint capacity.");
    const uid = id(userId, "user");
    if (points !== null && (typeof points !== "number" || !Number.isInteger(points) || points < 0 || points > 500)) fail("BAD_INPUT", "Points must be a whole number from 0 to 500.");
    await this.tx(async (c) => {
      const u = await c.query("select 1 from desk_user where id = $1 and kind = 'staff'", [uid]);
      if (!u.rows[0]) fail("NOT_FOUND", "No such team login.");
      if (points === null) { await c.query("delete from desk_points_capacity where user_id = $1", [uid]); return; }
      await c.query(
        `insert into desk_points_capacity (org_id, user_id, points, set_by, updated_at) values ($1, $2, $3, $4, $5)
           on conflict (org_id, user_id) do update set points = excluded.points, set_by = excluded.set_by, updated_at = excluded.updated_at`,
        [this.orgId, uid, points, by.id, this.now()]);
    });
  }

  /**
   * Set a team login's skills (decision 41). Partners and owners only. A comma
   * list or an array; each skill is trimmed, 1 to 30 characters, at most six,
   * repeats dropped ignoring case. An empty list takes them away.
   */
  async setSkills(by: DeskUser, userId: unknown, skills: unknown): Promise<string[]> {
    if (!this.manager(by)) fail("ROLE_NOT_ALLOWED", "Only partners and owners set skills.");
    const uid = id(userId, "user");
    const list = parseSkills(skills);
    await this.tx(async (c) => {
      const u = await c.query("select 1 from desk_user where id = $1 and kind = 'staff'", [uid]);
      if (!u.rows[0]) fail("NOT_FOUND", "No such team login.");
      if (list.length === 0) { await c.query("delete from desk_person_skills where user_id = $1", [uid]); return; }
      await c.query(
        `insert into desk_person_skills (org_id, user_id, skills, set_by, updated_at) values ($1, $2, $3, $4, $5)
           on conflict (org_id, user_id) do update set skills = excluded.skills, set_by = excluded.set_by, updated_at = excluded.updated_at`,
        [this.orgId, uid, list, by.id, this.now()]);
    });
    return list;
  }

  /** Add time off. You may add your own; partners and owners add anyone's. A retry adds nothing. */
  async addTimeOff(by: DeskUser, input: { id: unknown; userId?: unknown; startsOn: unknown; endsOn: unknown; note?: unknown }): Promise<void> {
    if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't add time off.");
    const tid = id(input.id, "time off");
    const uid = input.userId === undefined || input.userId === null || input.userId === "" ? by.id : id(input.userId, "user");
    if (uid !== by.id && !this.manager(by)) fail("ROLE_NOT_ALLOWED", "You can add time off only for yourself.");
    const startsOn = dateIn(input.startsOn, "first day"), endsOn = dateIn(input.endsOn, "last day");
    if (endsOn < startsOn) fail("BAD_INPUT", "The last day can't be before the first day.");
    if ((Date.parse(endsOn) - Date.parse(startsOn)) / 86_400_000 > 366) fail("BAD_INPUT", "Time off can be at most a year.");
    const note = typeof input.note === "string" && input.note.trim() !== "" ? input.note.trim() : null;
    if (note && note.length > 200) fail("BAD_INPUT", "The note can be at most 200 characters.");
    await this.tx(async (c) => {
      const again = await c.query("select user_id from desk_time_off where id = $1", [tid]);
      if (again.rows[0]) {
        if (again.rows[0].user_id !== uid) fail("ID_TAKEN", "That time off id is already used.");
        return;
      }
      const u = await c.query("select 1 from desk_user where id = $1 and kind = 'staff'", [uid]);
      if (!u.rows[0]) fail("NOT_FOUND", "No such team login.");
      await c.query("insert into desk_time_off (id, org_id, user_id, starts_on, ends_on, note, created_by) values ($1, $2, $3, $4, $5, $6, $7)",
        [tid, this.orgId, uid, startsOn, endsOn, note, by.id]);
    });
  }

  async removeTimeOff(by: DeskUser, timeOffId: unknown): Promise<void> {
    if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't change time off.");
    const tid = id(timeOffId, "time off");
    await this.tx(async (c) => {
      const r = await c.query("select user_id from desk_time_off where id = $1 for update", [tid]);
      if (!r.rows[0]) fail("NOT_FOUND", "No such time off.");
      if (r.rows[0]!.user_id !== by.id && !this.manager(by)) fail("ROLE_NOT_ALLOWED", "You can remove only your own time off.");
      await c.query("delete from desk_time_off where id = $1", [tid]);
    });
  }
}
