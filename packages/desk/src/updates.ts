// Weekly updates for the partners. Team only. Anyone who may edit the plan
// (`plan:edit`) drafts and saves the week's update; partners and owners
// (`updates:publish`) publish it. Viewers read. A published update never
// changes. Publishing emails the team once, through the outbox (decision 35).
//
// `draft` proposes the week's content from live data and saves nothing: what
// was finished, what is next in the sprint, projects that are late or at risk,
// and the week's numbers. The person edits it before saving.

import { mailText, queueMail } from "./mail";
import { deskTimeZone, localDay, realDay } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";
import { DeskProjects } from "./projects";
import { DeskRoadmap } from "./roadmap";
import { ideaScore } from "./ideas";

export type UpdateHealth = "on_track" | "at_risk" | "late";
export const UPDATE_HEALTHS: readonly UpdateHealth[] = ["on_track", "at_risk", "late"];

export interface UpdateContent {
  health: UpdateHealth;
  summary: string;
  done: string[];
  next: string[];
  risks: string[];
  decisions: string[];
}
export interface WeeklyUpdate extends UpdateContent {
  id: string;
  weekStart: string;
  status: "draft" | "published";
  createdByName: string;
  publishedByName: string | null;
  publishedAt: string | null;
  updatedAt: string;
  version: number;
}
export interface UpdateStats {
  tasksFinished: number; newTickets: number; hoursLogged: number; projectsActive: number; onTrack: number; atRisk: number; late: number;
  /** The latest forecast finish across active and planned projects, from the Schedule (B4 slice 12's "Wave 1 forecast" row). */
  forecast: { projectName: string; forecastOn: string; targetOn: string | null; daysLate: number | null } | null;
}
export interface UpdateDraft { weekStart: string; content: UpdateContent; stats: UpdateStats; existingId: string | null }

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(v as string).toISOString());
const dateOut = (v: unknown): string => (typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));
const id = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
};

/** The Monday on or before a date. */
export function mondayOf(d: string): string {
  const t = Date.parse(`${d}T00:00:00Z`);
  const dow = (new Date(t).getUTCDay() + 6) % 7;
  return new Date(t - dow * 86_400_000).toISOString().slice(0, 10);
}
const plusDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function lines(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return fail("BAD_INPUT", `The ${field} must be a list.`);
  const out = v.map((x) => (typeof x === "string" ? x.trim() : fail("BAD_INPUT", `Each ${field} line must be text.`))).filter((x) => x !== "");
  if (out.length > 20) fail("BAD_INPUT", `At most 20 lines under ${field}.`);
  if (out.some((x) => x.length > 300)) fail("BAD_INPUT", `A line under ${field} can be at most 300 characters.`);
  return out;
}
function content(v: Partial<Record<keyof UpdateContent, unknown>>): UpdateContent {
  if (!UPDATE_HEALTHS.includes(v.health as UpdateHealth)) fail("BAD_INPUT", "Pick on track, at risk or late.");
  if (typeof v.summary !== "string" || v.summary.trim() === "") fail("BAD_INPUT", "Write a short summary.");
  const summary = (v.summary as string).trim();
  if (summary.length > 2000) fail("BAD_INPUT", "The summary can be at most 2000 characters.");
  return { health: v.health as UpdateHealth, summary, done: lines(v.done, "done"), next: lines(v.next, "next"), risks: lines(v.risks, "risks"), decisions: lines(v.decisions, "decisions") };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** "Approve bills from a phone: 6 tickets from 3 clients, 2 weeks of work." */
export function decisionLine(title: string, tickets: number, clients: number, weeks: number): string {
  const demand = tickets > 0 ? `${plural(tickets, "ticket")} from ${plural(clients, "client")}` : "no tickets yet";
  return `${title}: ${demand}, ${weeks === 1 ? "1 week" : `${weeks} weeks`} of work.`;
}

const SQL = `
  select u.*, c.name as created_by_name, p.name as published_by_name
    from desk_update u join desk_user c on c.id = u.created_by and c.org_id = u.org_id
    left join desk_user p on p.id = u.published_by and p.org_id = u.org_id`;
const update = (r: Row): WeeklyUpdate => ({
  id: r.id as string, weekStart: dateOut(r.week_start), status: r.status as WeeklyUpdate["status"], health: r.health as UpdateHealth,
  summary: r.summary as string, done: r.done_items as string[], next: r.next_items as string[], risks: r.risks as string[], decisions: r.decisions as string[],
  createdByName: r.created_by_name as string, publishedByName: (r.published_by_name as string | null) ?? null,
  publishedAt: r.published_at ? iso(r.published_at) : null, updatedAt: iso(r.updated_at), version: r.version as number,
});

export class DeskUpdates {
  private readonly projects: DeskProjects;
  private readonly roadmap: DeskRoadmap;
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {
    this.projects = new DeskProjects(pool, orgId, now);
    this.roadmap = new DeskRoadmap(pool, orgId, now);
  }

  /** How many people a published update is emailed to: everyone active on the team (decision 35). */
  async recipients(by: DeskUser): Promise<number> {
    this.view(by);
    return this.tx(async (c) => Number((await c.query("select count(*) as n from desk_user where kind = 'staff' and status = 'active'")).rows[0]!.n), true);
  }

  /** The week's numbers (B4 slice 12's side card): anyone who can read updates, for any week. */
  async stats(by: DeskUser, opts: { weekStart?: unknown } = {}): Promise<UpdateStats & { weekStart: string }> {
    this.view(by);
    if (opts.weekStart !== undefined && (typeof opts.weekStart !== "string" || !DAY.test(opts.weekStart) || !realDay(opts.weekStart))) fail("BAD_INPUT", "The week must be a date.");
    const weekStart = mondayOf((opts.weekStart as string | undefined) ?? localDay(this.now())), weekEnd = plusDays(weekStart, 7);
    const active = await this.projects.list(by, { status: "active" });
    const count = (h: string) => active.filter((p) => p.health === h).length;
    const n = await this.tx(async (c) => {
      const done = (await c.query("select count(*) as n from desk_work_item where status = 'done' and done_at >= $1 and done_at < $2", [weekStart, weekEnd])).rows[0]!;
      const tickets = (await c.query("select count(*) as n from desk_ticket where created_at >= $1 and created_at < $2", [weekStart, weekEnd])).rows[0]!;
      const mins = (await c.query("select coalesce(sum(minutes), 0) as m from desk_time_entry where work_date >= $1 and work_date < $2", [weekStart, weekEnd])).rows[0]!;
      return { done: Number(done.n), tickets: Number(tickets.n), hours: Math.round((Number(mins.m) / 60) * 10) / 10 };
    }, true);
    return { weekStart, tasksFinished: n.done, newTickets: n.tickets, hoursLogged: n.hours, projectsActive: active.length, onTrack: count("on_track"), atRisk: count("at_risk"), late: count("late"), forecast: await this.latestForecast(by) };
  }

  private async latestForecast(by: DeskUser): Promise<UpdateStats["forecast"]> {
    const r = await this.roadmap.get(by);
    const p = r.projects.filter((x) => x.forecastOn).sort((a, b) => (b.forecastOn! > a.forecastOn! ? 1 : b.forecastOn! < a.forecastOn! ? -1 : a.name.localeCompare(b.name)))[0];
    return p ? { projectName: p.name, forecastOn: p.forecastOn!, targetOn: p.targetOn, daysLate: p.daysLate } : null;
  }

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  private view(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't see updates."); }
  private edit(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:edit")) fail("ROLE_NOT_ALLOWED", "You can't write updates."); }

  async list(by: DeskUser): Promise<WeeklyUpdate[]> {
    this.view(by);
    return this.tx(async (c) => (await c.query(`${SQL} order by u.week_start desc limit 104`)).rows.map(update), true);
  }

  async get(updateId: string, by: DeskUser): Promise<WeeklyUpdate> {
    this.view(by);
    const uid = id(updateId, "update");
    return this.tx(async (c) => {
      const r = (await c.query(`${SQL} where u.id = $1`, [uid])).rows[0];
      if (!r) fail("NOT_FOUND", "No such update.");
      return update(r!);
    }, true);
  }

  /** A proposed update for the week from live data. Saves nothing. */
  async draft(by: DeskUser, opts: { weekStart?: unknown } = {}): Promise<UpdateDraft> {
    this.edit(by);
    const today = localDay(this.now());
    if (opts.weekStart !== undefined && (typeof opts.weekStart !== "string" || !DAY.test(opts.weekStart) || !realDay(opts.weekStart))) fail("BAD_INPUT", "The week must be a date.");
    const weekStart = mondayOf((opts.weekStart as string | undefined) ?? today), weekEnd = plusDays(weekStart, 7);
    const active = await this.projects.list(by, { status: "active" });
    const count = (h: string) => active.filter((p) => p.health === h).length;
    const stats: Omit<UpdateStats, "tasksFinished" | "newTickets" | "hoursLogged"> = { projectsActive: active.length, onTrack: count("on_track"), atRisk: count("at_risk"), late: count("late"), forecast: await this.latestForecast(by) };

    const data = await this.tx(async (c) => {
      const done = (await c.query(
        "select number, title from desk_work_item where status = 'done' and done_at >= $1 and done_at < $2 order by done_at, number", [weekStart, weekEnd])).rows;
      const next = (await c.query(
        `select i.number, i.title from desk_work_item i join desk_sprint s on s.id = i.sprint_id and s.org_id = i.org_id
          where s.status = 'active' and i.status <> 'done'
          order by case i.priority when 'highest' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, i.number limit 5`)).rows;
      const tickets = (await c.query("select count(*) as n from desk_ticket where created_at >= $1 and created_at < $2", [weekStart, weekEnd])).rows[0]!;
      const mins = (await c.query("select coalesce(sum(minutes), 0) as m from desk_time_entry where work_date >= $1 and work_date < $2", [weekStart, weekEnd])).rows[0]!;
      const existing = (await c.query("select id from desk_update where week_start = $1", [weekStart])).rows[0];
      // Ideas waiting for a decision, best score first: "Decisions we need" (B4 slice 12).
      const waiting = (await c.query(
        `select d.title, d.reach, d.impact, d.sure, d.weeks,
                (select count(*) from desk_idea_ticket x where x.idea_id = d.id) as tickets,
                (select count(distinct t.party_id) from desk_idea_ticket x join desk_ticket t on t.id = x.ticket_id and t.org_id = x.org_id where x.idea_id = d.id) as clients
           from desk_idea d where d.status = 'needs_decision'`)).rows
        .map((r) => ({ title: String(r.title), tickets: Number(r.tickets), clients: Number(r.clients), weeks: Number(r.weeks), score: ideaScore(Number(r.reach), Number(r.impact), Number(r.sure), Number(r.weeks)) }))
        .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, 3);
      return { done, next, waiting, tickets: Number(tickets.n), hours: Math.round((Number(mins.m) / 60) * 10) / 10, existingId: (existing?.id as string | undefined) ?? null };
    }, true);

    const risks = active.filter((p) => p.health === "late" || p.health === "at_risk").map((p) =>
      p.health === "late" ? `${p.name} is past its target date (${p.targetOn}).` : `${p.name} is at risk: ${p.hoursUsed} of ${p.budgetHours} hours used with ${p.progress}% done.`);
    const health: UpdateHealth = stats.late > 0 ? "late" : stats.atRisk > 0 ? "at_risk" : "on_track";
    const parts = [`${stats.onTrack} of ${stats.projectsActive} active project${stats.projectsActive === 1 ? " is" : "s are"} on track`];
    if (stats.atRisk) parts.push(`${stats.atRisk} at risk`);
    if (stats.late) parts.push(`${stats.late} late`);
    return {
      weekStart, existingId: data.existingId,
      stats: { ...stats, tasksFinished: data.done.length, newTickets: data.tickets, hoursLogged: data.hours },
      content: {
        health, summary: `${parts.join(", ")}.`.replace(/, ([^,]+)\.$/, " and $1."),
        done: data.done.map((r) => `TD-${r.number as number} ${r.title as string}`), next: data.next.map((r) => `TD-${r.number as number} ${r.title as string}`),
        risks, decisions: data.waiting.map((w) => decisionLine(w.title, w.tickets, w.clients, w.weeks)),
      },
    };
  }

  /** Create the week's draft, or change it while it is still a draft. A retry changes nothing. */
  async save(by: DeskUser, input: { id: unknown; weekStart: unknown; expectedVersion?: unknown } & Partial<Record<keyof UpdateContent, unknown>>): Promise<WeeklyUpdate> {
    this.edit(by);
    const uid = id(input.id, "update");
    if (typeof input.weekStart !== "string" || !DAY.test(input.weekStart) || mondayOf(input.weekStart) !== input.weekStart) fail("BAD_INPUT", "The week must start on a Monday.");
    const weekStart = input.weekStart as string;
    const c0 = content(input);
    if (input.expectedVersion !== undefined && (typeof input.expectedVersion !== "number" || !Number.isInteger(input.expectedVersion))) fail("BAD_INPUT", "The version must be a whole number.");
    return this.tx(async (c) => {
      const cur = (await c.query("select * from desk_update where week_start = $1 for update", [weekStart])).rows[0];
      const now = this.now();
      if (!cur) {
        const taken = await c.query("select 1 from desk_update where id = $1", [uid]);
        if (taken.rows[0]) fail("ID_TAKEN", "That update id is already used.");
        await c.query(
          `insert into desk_update (id, org_id, week_start, health, summary, done_items, next_items, risks, decisions, created_by, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
          [uid, this.orgId, weekStart, c0.health, c0.summary, c0.done, c0.next, c0.risks, c0.decisions, by.id, now]);
        return update((await c.query(`${SQL} where u.id = $1`, [uid])).rows[0]!);
      }
      if (cur.id !== uid) fail("ID_TAKEN", "There is already an update for that week.");
      if (cur.status === "published") fail("UPDATE_PUBLISHED", "That update is published and can't be changed.");
      if (input.expectedVersion !== undefined && input.expectedVersion !== cur.version) fail("VERSION_STALE", "Someone else changed this update. Reload and try again.");
      await c.query(
        `update desk_update set health = $2, summary = $3, done_items = $4, next_items = $5, risks = $6, decisions = $7, updated_at = $8, version = version + 1 where id = $1`,
        [uid, c0.health, c0.summary, c0.done, c0.next, c0.risks, c0.decisions, now]);
      return update((await c.query(`${SQL} where u.id = $1`, [uid])).rows[0]!);
    });
  }

  /** Publish a draft. Partners and owners only. Publishing twice changes nothing. */
  async publish(by: DeskUser, updateId: string): Promise<WeeklyUpdate> {
    if (by.kind !== "staff" || !can(by, "updates:publish")) fail("ROLE_NOT_ALLOWED", "Only partners and owners publish updates.");
    const uid = id(updateId, "update");
    return this.tx(async (c) => {
      const cur = (await c.query("select * from desk_update where id = $1 for update", [uid])).rows[0];
      if (!cur) fail("NOT_FOUND", "No such update.");
      if (cur!.status !== "published") {
        await c.query("update desk_update set status = 'published', published_at = $2, published_by = $3, updated_at = $2, version = version + 1 where id = $1", [uid, this.now(), by.id]);
        // The team hears about it by email, once: a retried publish finds it published and sends nothing more.
        const team = (await c.query("select name, email from desk_user where kind = 'staff' and status = 'active'")).rows;
        const m = mailText.updatePublished({ id: uid, weekStart: dateOut(cur!.week_start), summary: (cur!.summary as string | null) ?? null, by: by.name });
        await queueMail(c, this.orgId, team.map((t) => ({ kind: "update_published" as const, to: { email: String(t.email), name: String(t.name) }, ...m, refId: uid })));
      }
      return update((await c.query(`${SQL} where u.id = $1`, [uid])).rows[0]!);
    });
  }
}
