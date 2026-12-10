// Milestones (decision 37): a named, dated goal inside a project ("Beta to
// Acme", "Wave 1 complete"). A milestone can hold some of the project's work
// items. Whether it is reached, and when it is forecast to be, is worked out on
// read from those items and the project's Schedule:
//
//   reached    every item is done (on the day the last was finished), or, for a
//              milestone with no items, someone marked it reached;
//   missed     not reached and its date has passed;
//   late       not reached, and the Schedule forecasts its last item after its date;
//   on_track   otherwise.
//
// Viewers read (`plan:view`); members and above change (`plan:edit`). Team only.

import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { deskTimeZone, localDay } from "./clock";
import { can } from "./permissions";
import { DeskSchedule, type ProjectSchedule } from "./schedule";

export type MilestoneState = "reached" | "on_track" | "late" | "missed";
export interface MilestoneItem { id: string; number: number; title: string; status: string }
export interface Milestone {
  id: string; projectId: string; name: string; dueOn: string;
  state: MilestoneState;
  /** The day it was reached: the last item's finish, or the day it was marked. */
  reachedOn: string | null;
  /** When the Schedule says its last open item finishes; null when nothing is open. */
  forecastOn: string | null;
  /** Calendar days the forecast (or today, once missed) is past the date; null when not behind. */
  daysLate: number | null;
  items: MilestoneItem[];
  doneItems: number;
  /** Reached by hand: only a milestone with no items. */
  markedReached: boolean;
  version: number;
}
export interface NewMilestone { id: unknown; name: unknown; dueOn: unknown; itemIds?: unknown }
export interface MilestonePatch { expectedVersion?: unknown; name?: unknown; dueOn?: unknown; itemIds?: unknown; reached?: unknown }

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAYRE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const id = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
};
const dateOut = (v: unknown): string | null => (v == null ? null : typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));
const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
function nameOf(v: unknown): string {
  if (typeof v !== "string" || v.trim() === "") fail("BAD_INPUT", "Enter the milestone's name.");
  const t = (v as string).trim();
  if (t.length > 100) fail("BAD_INPUT", "A milestone's name can be at most 100 characters.");
  return t;
}
function dayOf(v: unknown): string {
  if (typeof v !== "string" || !DAYRE.test(v) || Number.isNaN(Date.parse(v))) fail("BAD_INPUT", "Pick the milestone's date.");
  return v as string;
}
function itemIds(v: unknown): string[] {
  if (!Array.isArray(v)) fail("BAD_INPUT", "Pick the work items as a list.");
  const ids = (v as unknown[]).map((x) => id(x, "work item"));
  if (ids.length > 500) fail("BAD_INPUT", "A milestone can hold at most 500 work items.");
  return [...new Set(ids)];
}

/** One milestone's state, from its items' places in the project's Schedule. */
export function milestoneState(
  m: { dueOn: string; markedOn: string | null; itemIds: readonly string[] },
  schedule: Pick<ProjectSchedule, "tasks"> | null, today: string,
): { state: MilestoneState; reachedOn: string | null; forecastOn: string | null; daysLate: number | null; doneItems: number } {
  const tasks = new Map((schedule?.tasks ?? []).map((t) => [t.id, t]));
  const mine = m.itemIds.map((i) => tasks.get(i)).filter((t) => t !== undefined);
  const done = mine.filter((t) => t.done);
  if (m.itemIds.length === 0 ? m.markedOn !== null : done.length === m.itemIds.length) {
    const reachedOn = m.itemIds.length === 0 ? m.markedOn : done.reduce<string | null>((x, t) => (!x || t.finishesOn > x ? t.finishesOn : x), null);
    return { state: "reached", reachedOn, forecastOn: null, daysLate: null, doneItems: done.length };
  }
  const open = mine.filter((t) => !t.done);
  const forecastOn = open.reduce<string | null>((x, t) => (!x || t.finishesOn > x ? t.finishesOn : x), null);
  if (today > m.dueOn) return { state: "missed", reachedOn: null, forecastOn, daysLate: days(m.dueOn, forecastOn && forecastOn > today ? forecastOn : today), doneItems: done.length };
  if (forecastOn && forecastOn > m.dueOn) return { state: "late", reachedOn: null, forecastOn, daysLate: days(m.dueOn, forecastOn), doneItems: done.length };
  return { state: "on_track", reachedOn: null, forecastOn, daysLate: null, doneItems: done.length };
}

export class DeskMilestones {
  private readonly schedule: DeskSchedule;
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {
    this.schedule = new DeskSchedule(pool, orgId, now);
  }

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  private view(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't see milestones."); }
  private edit(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:edit")) fail("ROLE_NOT_ALLOWED", "You can't change milestones."); }

  private async rows(c: SqlClient, projectIds: readonly string[]): Promise<{ row: Row; items: MilestoneItem[] }[]> {
    if (projectIds.length === 0) return [];
    const ms = (await c.query("select * from desk_milestone where project_id = any($1::uuid[]) order by due_on, lower(name), id", [projectIds])).rows;
    const its = (await c.query(
      "select id, number, title, status, milestone_id from desk_work_item where milestone_id = any($1::uuid[]) order by number", [ms.map((m) => m.id)])).rows;
    return ms.map((row) => ({
      row,
      items: its.filter((i) => i.milestone_id === row.id).map((i) => ({ id: String(i.id), number: Number(i.number), title: String(i.title), status: String(i.status) })),
    }));
  }

  private build(r: { row: Row; items: MilestoneItem[] }, schedule: Pick<ProjectSchedule, "tasks"> | null, today: string): Milestone {
    const markedOn = dateOut(r.row.reached_on);
    const dueOn = dateOut(r.row.due_on)!;
    const s = milestoneState({ dueOn, markedOn, itemIds: r.items.map((i) => i.id) }, schedule, today);
    return {
      id: String(r.row.id), projectId: String(r.row.project_id), name: String(r.row.name), dueOn,
      ...s, items: r.items, markedReached: r.items.length === 0 && markedOn !== null, version: Number(r.row.version),
    };
  }

  /** Every milestone of the given projects, with its state from each project's Schedule (passed in, or read here). */
  async forProjects(by: DeskUser, projectIds: readonly string[], schedules?: ReadonlyMap<string, Pick<ProjectSchedule, "tasks">>): Promise<Milestone[]> {
    this.view(by);
    const today = localDay(this.now());
    const rows = await this.tx((c) => this.rows(c, projectIds), true);
    const need = [...new Set(rows.map((r) => String(r.row.project_id)))];
    const sched = new Map<string, Pick<ProjectSchedule, "tasks">>();
    for (const p of need) sched.set(p, schedules?.get(p) ?? (await this.schedule.get(p, by)));
    return rows.map((r) => this.build(r, sched.get(String(r.row.project_id)) ?? null, today));
  }

  async list(by: DeskUser, projectId: string): Promise<Milestone[]> {
    const pid = id(projectId, "project");
    this.view(by);
    const exists = await this.tx(async (c) => !!(await c.query("select 1 from desk_project where id = $1", [pid])).rows[0], true);
    if (!exists) fail("NOT_FOUND", "No such project.");
    return this.forProjects(by, [pid]);
  }

  private async one(by: DeskUser, mid: string): Promise<Milestone> {
    const pid = await this.tx(async (c) => (await c.query("select project_id from desk_milestone where id = $1", [mid])).rows[0]?.project_id as string | undefined, true);
    if (!pid) fail("NOT_FOUND", "No such milestone.");
    return (await this.forProjects(by, [pid!])).find((m) => m.id === mid)!;
  }

  /** Puts exactly these items in the milestone; each must be in its project and in no other milestone. */
  private async setItems(c: SqlClient, mid: string, projectId: string, ids: readonly string[]): Promise<void> {
    if (ids.length) {
      const { rows } = await c.query("select id, project_id, milestone_id from desk_work_item where id = any($1::uuid[]) for update", [ids]);
      if (rows.length !== ids.length) fail("NOT_FOUND", "One of those work items doesn't exist.");
      if (rows.some((r) => r.project_id !== projectId)) fail("BAD_INPUT", "A milestone can only hold work items in its own project.");
      if (rows.some((r) => r.milestone_id && r.milestone_id !== mid)) fail("BAD_INPUT", "One of those work items is already in another milestone.");
    }
    await c.query("update desk_work_item set milestone_id = null where milestone_id = $1 and not (id = any($2::uuid[]))", [mid, ids]);
    if (ids.length) await c.query("update desk_work_item set milestone_id = $1 where id = any($2::uuid[]) and milestone_id is distinct from $1", [mid, ids]);
  }

  async create(by: DeskUser, projectId: string, input: NewMilestone): Promise<Milestone> {
    this.edit(by);
    const pid = id(projectId, "project"), mid = id(input.id, "milestone");
    const name = nameOf(input.name), dueOn = dayOf(input.dueOn);
    const ids = input.itemIds === undefined ? [] : itemIds(input.itemIds);
    await this.tx(async (c) => {
      const again = (await c.query("select project_id from desk_milestone where id = $1", [mid])).rows[0];
      if (again) { if (again.project_id !== pid) fail("BAD_INPUT", "That milestone id is in use."); return; } // a retried add adds nothing
      if (!(await c.query("select 1 from desk_project where id = $1", [pid])).rows[0]) fail("NOT_FOUND", "No such project.");
      if (Number((await c.query("select count(*)::int as n from desk_milestone where project_id = $1", [pid])).rows[0]!.n) >= 50) fail("BAD_INPUT", "A project can have at most 50 milestones.");
      await c.query(
        "insert into desk_milestone (id, org_id, project_id, name, due_on, created_by, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $7)",
        [mid, this.orgId, pid, name, dueOn, by.id, this.now()]);
      await this.setItems(c, mid, pid, ids);
    });
    return this.one(by, mid);
  }

  async update(by: DeskUser, milestoneId: string, patch: MilestonePatch): Promise<Milestone> {
    this.edit(by);
    const mid = id(milestoneId, "milestone");
    const expected = patch.expectedVersion === undefined ? undefined : patch.expectedVersion;
    if (expected !== undefined && (typeof expected !== "number" || !Number.isInteger(expected))) fail("BAD_INPUT", "The version must be a whole number.");
    const name = patch.name === undefined ? undefined : nameOf(patch.name);
    const dueOn = patch.dueOn === undefined ? undefined : dayOf(patch.dueOn);
    const ids = patch.itemIds === undefined ? undefined : itemIds(patch.itemIds);
    if (patch.reached !== undefined && typeof patch.reached !== "boolean") fail("BAD_INPUT", "Say whether the milestone is reached.");
    await this.tx(async (c) => {
      const cur = (await c.query("select * from desk_milestone where id = $1 for update", [mid])).rows[0];
      if (!cur) fail("NOT_FOUND", "No such milestone.");
      if (expected !== undefined && expected !== cur!.version) fail("VERSION_STALE", "Someone else changed this milestone. Reload and try again.");
      if (ids !== undefined) await this.setItems(c, mid, String(cur!.project_id), ids);
      const hasItems = !!(await c.query("select 1 from desk_work_item where milestone_id = $1 limit 1", [mid])).rows[0];
      let reachedOn = dateOut(cur!.reached_on);
      if (hasItems) reachedOn = null; // with items, reaching it is worked out from them
      if (patch.reached === true) {
        if (hasItems) fail("DOCUMENT_STATE", "This milestone is reached when its work items are done.");
        reachedOn ??= localDay(this.now());
      } else if (patch.reached === false) reachedOn = null;
      await c.query(
        `update desk_milestone set name = coalesce($2, name), due_on = coalesce($3::date, due_on), reached_on = $4,
                updated_at = $5, version = version + 1 where id = $1`,
        [mid, name ?? null, dueOn ?? null, reachedOn, this.now()]);
    });
    return this.one(by, mid);
  }

  /** Removes the milestone; its work items stay in the project. */
  async remove(by: DeskUser, milestoneId: string): Promise<void> {
    this.edit(by);
    const mid = id(milestoneId, "milestone");
    await this.tx(async (c) => {
      await c.query("update desk_work_item set milestone_id = null where milestone_id = $1", [mid]);
      await c.query("delete from desk_milestone where id = $1", [mid]);
    });
  }
}
