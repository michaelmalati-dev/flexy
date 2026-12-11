// Projects: a named piece of work with an owner, a target date and an hours
// budget, made of work items. Team only (migration 0048 gives a client session
// nothing). Viewers read (`plan:view`); members and above change (`plan:edit`).
//
// Progress, hours used and health are worked out on read:
//   progress  finished items over all items (points count when every item has them)
//   hours     time logged against the project's work items
//   health    done / planned as stored; otherwise late once past the target,
//             at risk when hours used run 20 points ahead of progress, else on track.

import { deskTimeZone, localDay, realDay } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";
import { rateSql } from "./rates";

export const PROJECT_STATUSES = ["planned", "active", "done"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export type ProjectHealth = "on_track" | "at_risk" | "late" | "planned" | "done";

export interface Project {
  id: string;
  name: string;
  /** The short code the canvas shows under the name, such as "M2" (decision 41); null when none is set. */
  code: string | null;
  description: string | null;
  status: ProjectStatus;
  health: ProjectHealth;
  ownerId: string | null;
  ownerName: string | null;
  partyId: string | null;
  companyName: string | null;
  startsOn: string | null;
  targetOn: string | null;
  budgetHours: number | null;
  items: number;
  doneItems: number;
  progress: number; // whole percent
  hoursUsed: number; // one decimal
  version: number;
  /** The people its work is assigned to (B4 slice 5's Team column). */
  team: { id: string; name: string }[];
  /** Hours logged on its work in each of the last six weeks, oldest first (the Trend sparkline). */
  weeklyHours: number[];
  /** Open work in a milestone whose date has passed. */
  overdueItems: number;
}

export interface ProjectItem {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  assigneeName: string | null;
  points: number | null;
}

/** One of the project's own work items, as its page groups them (B4 slice 5). */
export interface ProjectTask extends ProjectItem {
  assigneeId: string | null;
  milestoneId: string | null;
  estimateHours: number | null;
  doneOn: string | null;
}

/** What the project's hours cost and are worth (B1), for those who see everyone's time (decision 9). */
export interface ProjectMoney {
  minutes: number;
  costCents: number;
  /** At the client's rate when the time was logged; null for an internal project. */
  valueCents: number | null;
  /** The budget at today's cost of an hour; null with no budget. */
  budgetCostCents: number | null;
  costPerHourCents: number;
}

/** A change to one of the project's work items, newest first. */
export interface ProjectActivity { at: string; actorName: string; itemNumber: number; itemTitle: string; kind: string; from: string | null; to: string | null }

export interface ProjectDetail {
  project: Project;
  /** Its work, with what the page needs to group it by milestone. */
  items: ProjectTask[];
  /** Null for someone who sees only their own time. */
  money: ProjectMoney | null;
  activity: ProjectActivity[];
  /** Work items in no project, for adding. */
  available: ProjectItem[];
  team: { id: string; name: string }[];
  customers: { id: string; name: string }[];
}

export interface NewProject {
  id: unknown; name: unknown; code?: unknown; description?: unknown; ownerId?: unknown; partyId?: unknown;
  startsOn?: unknown; targetOn?: unknown; budgetHours?: unknown; status?: unknown;
}
export type ProjectPatch = Partial<Omit<NewProject, "id">> & { expectedVersion?: unknown };

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => {
  throw new DeskAuthError(code, message);
};
const id = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
};
const optId = (v: unknown, what: string): string | null => (v == null || v === "" ? null : id(v, what));
const dateOut = (v: unknown): string | null => (v == null ? null : typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));
function optDay(v: unknown, field: string): string | null {
  if (v == null || v === "") return null;
  if (typeof v !== "string" || !DAY.test(v) || !realDay(v)) fail("BAD_INPUT", `The ${field} must be a date.`);
  return v as string;
}
function name(v: unknown): string {
  if (typeof v !== "string" || v.trim() === "") fail("BAD_INPUT", "Enter the project name.");
  const t = (v as string).trim();
  if (t.length > 100) fail("BAD_INPUT", "The project name can be at most 100 characters.");
  return t;
}
function description(v: unknown): string | null {
  if (v == null || (typeof v === "string" && v.trim() === "")) return null;
  if (typeof v !== "string" || v.trim().length > 2000) fail("BAD_INPUT", "The description can be at most 2000 characters.");
  return (v as string).trim();
}
function code(v: unknown): string | null {
  if (v == null || (typeof v === "string" && v.trim() === "")) return null;
  if (typeof v !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,11}$/.test(v.trim())) fail("BAD_INPUT", "A project code is up to 12 letters, digits or dashes, like M2.");
  return (v as string).trim();
}
function hours(v: unknown): number | null {
  if (v == null || v === "") return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 100000) fail("BAD_INPUT", "Budget hours must be a whole number of at least 1.");
  return v as number;
}

export function healthOf(p: { status: ProjectStatus; targetOn: string | null; progress: number; hoursUsed: number; budgetHours: number | null }, today: string): ProjectHealth {
  if (p.status === "done") return "done";
  if (p.status === "planned") return "planned";
  if (p.targetOn && p.targetOn < today) return "late";
  if (p.budgetHours && (p.hoursUsed / p.budgetHours) * 100 - p.progress > 20) return "at_risk";
  return "on_track";
}

const PROJECT_SQL = `
  select p.*, o.name as owner_name, c.name as company_name,
         count(i.id) as items,
         count(i.id) filter (where i.status = 'done') as done_items,
         coalesce(sum(i.points), 0) as pts,
         coalesce(sum(i.points) filter (where i.status = 'done'), 0) as done_pts,
         count(i.id) filter (where i.points is null) as unpointed,
         coalesce((select sum(e.minutes) from desk_time_entry e join desk_work_item w on w.id = e.work_item_id and w.org_id = e.org_id
                    where w.project_id = p.id and w.org_id = p.org_id), 0) as minutes,
         coalesce((select json_agg(json_build_object('id', a.id, 'name', a.name) order by lower(a.name))
                     from desk_user a where a.org_id = p.org_id and a.id in (select w.assignee_id from desk_work_item w where w.project_id = p.id and w.org_id = p.org_id)), '[]') as team,
         (select count(*) from desk_work_item w join desk_milestone m on m.id = w.milestone_id and m.org_id = w.org_id
           where w.project_id = p.id and w.org_id = p.org_id and w.status <> 'done' and m.due_on < (now() at time zone current_setting('TimeZone'))::date) as overdue
    from desk_project p
    left join desk_user o on o.id = p.owner_id and o.org_id = p.org_id
    left join party c on c.id = p.party_id and c.org_id = p.org_id
    left join desk_work_item i on i.project_id = p.id and i.org_id = p.org_id`;
const GROUP = "group by p.id, o.name, c.name";

export class DeskProjects {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  private view(by: DeskUser): void {
    if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't see projects.");
  }
  private edit(by: DeskUser): void {
    if (by.kind !== "staff" || !can(by, "plan:edit")) fail("ROLE_NOT_ALLOWED", "You can't change projects.");
  }

  private project(r: Row): Project {
    const items = Number(r.items), done = Number(r.done_items);
    const pointed = items > 0 && Number(r.unpointed) === 0 && Number(r.pts) > 0;
    const progress = items === 0 ? 0 : Math.round(((pointed ? Number(r.done_pts) / Number(r.pts) : done / items)) * 100);
    const hoursUsed = Math.round((Number(r.minutes) / 60) * 10) / 10;
    const base = {
      status: r.status as ProjectStatus, targetOn: dateOut(r.target_on), progress, hoursUsed,
      budgetHours: (r.budget_hours as number | null) ?? null,
    };
    return {
      id: r.id as string, name: r.name as string, description: (r.description as string | null) ?? null,
      status: base.status, health: healthOf(base, localDay(this.now())),
      ownerId: (r.owner_id as string | null) ?? null, ownerName: (r.owner_name as string | null) ?? null,
      partyId: (r.party_id as string | null) ?? null, companyName: (r.company_name as string | null) ?? null,
      startsOn: dateOut(r.starts_on), targetOn: base.targetOn, budgetHours: base.budgetHours,
      items, doneItems: done, progress, hoursUsed, version: r.version as number,
      code: (r.code as string | null) ?? null,
      team: (typeof r.team === "string" ? JSON.parse(r.team) : r.team) as { id: string; name: string }[],
      weeklyHours: [], overdueItems: Number(r.overdue ?? 0),
    };
  }

  /** Hours logged on each project's work in each of the last six weeks, oldest first. */
  private async weekly(c: SqlClient, ids: string[]): Promise<Map<string, number[]>> {
    const out = new Map(ids.map((i) => [i, [0, 0, 0, 0, 0, 0]]));
    if (!ids.length) return out;
    const today = localDay(this.now());
    const { rows } = await c.query(
      `select w.project_id, (($2::date - e.work_date) / 7)::int as back, sum(e.minutes)::int as m
         from desk_time_entry e join desk_work_item w on w.id = e.work_item_id and w.org_id = e.org_id
        where w.project_id = any($1::uuid[]) and e.work_date > $2::date - 42 and e.work_date <= $2::date
        group by 1, 2`, [ids, today]);
    for (const r of rows) {
      const arr = out.get(String(r.project_id));
      const back = Number(r.back);
      if (arr && back >= 0 && back < 6) arr[5 - back] = Math.round((Number(r.m) / 60) * 10) / 10;
    }
    return out;
  }

  async list(by: DeskUser, filter: { status?: string } = {}): Promise<Project[]> {
    this.view(by);
    const status = filter.status && (PROJECT_STATUSES as readonly string[]).includes(filter.status) ? filter.status : null;
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `${PROJECT_SQL} where ($1::text is null or p.status = $1) ${GROUP}
          order by case p.status when 'active' then 0 when 'planned' then 1 else 2 end, p.target_on nulls last, p.name`, [status]);
      const list = rows.map((r) => this.project(r));
      const weeks = await this.weekly(c, list.map((p) => p.id));
      return list.map((p) => ({ ...p, weeklyHours: weeks.get(p.id)! }));
    }, true);
  }

  async get(projectId: string, by: DeskUser): Promise<ProjectDetail> {
    this.view(by);
    const pid = id(projectId, "project");
    return this.tx(async (c) => {
      const { rows } = await c.query(`${PROJECT_SQL} where p.id = $1 ${GROUP}`, [pid]);
      if (!rows[0]) fail("NOT_FOUND", "No such project.");
      const sel = `select i.id, i.number, i.title, i.status, i.priority, i.points, i.assignee_id, i.milestone_id, i.estimate_hours, i.done_at, a.name as assignee_name
                     from desk_work_item i left join desk_user a on a.id = i.assignee_id and a.org_id = i.org_id`;
      const mine = await c.query(`${sel} where i.project_id = $1 order by i.number`, [pid]);
      const free = await c.query(`${sel} where i.project_id is null and i.status <> 'done' order by i.number desc limit 200`);
      const team = await c.query("select id, name from desk_user where kind = 'staff' and status = 'active' order by lower(name)");
      const cust = await c.query(
        `select p.id, p.name from party p join party_role r on r.party_id = p.id and r.org_id = p.org_id and r.role = 'customer'
          where not p.archived order by lower(p.name)`);
      const item = (r: Row): ProjectItem => ({
        id: r.id as string, number: r.number as number, title: r.title as string, status: r.status as string,
        priority: r.priority as string, assigneeName: (r.assignee_name as string | null) ?? null, points: (r.points as number | null) ?? null,
      });
      const task = (r: Row): ProjectTask => ({
        ...item(r), assigneeId: (r.assignee_id as string | null) ?? null, milestoneId: (r.milestone_id as string | null) ?? null,
        estimateHours: (r.estimate_hours as number | null) ?? null, doneOn: r.done_at ? localDay(new Date(r.done_at as string)) : null,
      });
      const project = this.project(rows[0]!);
      project.weeklyHours = (await this.weekly(c, [pid])).get(pid)!;
      let money: ProjectMoney | null = null;
      if (can(by, "time:approve")) {
        const m = (await c.query(
          `select coalesce(sum(e.minutes), 0)::bigint as minutes, coalesce(sum(e.cost_minor), 0)::bigint as cost,
                  sum(floor((e.minutes * ${rateSql("e.party_id", "e.created_at")} + 30) / 60)) filter (where e.party_id is not null)::bigint as value
             from desk_time_entry e join desk_work_item w on w.id = e.work_item_id and w.org_id = e.org_id where w.project_id = $1`, [pid])).rows[0]!;
        const rate = (await c.query("select loaded_cost_minor_per_hour from desk_time_setting")).rows[0];
        const perHour = rate ? Number(rate.loaded_cost_minor_per_hour) : 9000;
        money = {
          minutes: Number(m.minutes), costCents: Number(m.cost), valueCents: project.partyId ? Number(m.value ?? 0) : null,
          budgetCostCents: project.budgetHours ? project.budgetHours * perHour : null, costPerHourCents: perHour,
        };
      }
      const act = await c.query(
        `select e.created_at, u.name as actor_name, i.number, i.title, e.kind, e.from_value, e.to_value
           from desk_work_event e join desk_work_item i on i.id = e.item_id and i.org_id = e.org_id
           join desk_user u on u.id = e.actor_id and u.org_id = e.org_id
          where i.project_id = $1 order by e.created_at desc, e.id desc limit 30`, [pid]);
      return {
        project, items: mine.rows.map(task), available: free.rows.map(item), money,
        activity: act.rows.map((r) => ({
          at: new Date(r.created_at as string).toISOString(), actorName: r.actor_name as string, itemNumber: r.number as number, itemTitle: r.title as string,
          kind: r.kind as string, from: (r.from_value as string | null) ?? null, to: (r.to_value as string | null) ?? null,
        })),
        team: team.rows.map((r) => ({ id: r.id as string, name: r.name as string })),
        customers: cust.rows.map((r) => ({ id: r.id as string, name: r.name as string })),
      };
    }, true);
  }

  /** A code names one project: refused when another already has it, whatever the letter case. */
  private async codeFree(c: SqlClient, cd: string, self: string): Promise<void> {
    const taken = await c.query("select name from desk_project where upper(code) = upper($1) and id <> $2", [cd, self]);
    if (taken.rows[0]) fail("BAD_INPUT", `${taken.rows[0].name} already uses the code ${cd}.`);
  }

  private async checkRefs(c: SqlClient, ownerId: string | null, partyId: string | null): Promise<void> {
    if (ownerId) {
      const o = await c.query("select 1 from desk_user where id = $1 and kind = 'staff' and status = 'active'", [ownerId]);
      if (!o.rows[0]) fail("BAD_INPUT", "The owner must be an active team login.");
    }
    if (partyId) {
      const p = await c.query(
        "select 1 from party p join party_role r on r.party_id = p.id and r.org_id = p.org_id and r.role = 'customer' where p.id = $1 and not p.archived", [partyId]);
      if (!p.rows[0]) fail("BAD_INPUT", "Pick one of your customers.");
    }
  }

  async create(by: DeskUser, input: NewProject): Promise<Project> {
    this.edit(by);
    const pid = id(input.id, "project");
    const nm = name(input.name), desc = description(input.description);
    const ownerId = optId(input.ownerId, "owner"), partyId = optId(input.partyId, "customer");
    const startsOn = optDay(input.startsOn, "start date"), targetOn = optDay(input.targetOn, "target date");
    if (startsOn && targetOn && targetOn < startsOn) fail("BAD_INPUT", "The target date can't be before the start date.");
    const status = input.status === undefined ? "planned" : (PROJECT_STATUSES as readonly unknown[]).includes(input.status) ? (input.status as ProjectStatus) : fail("BAD_INPUT", "Status must be planned, active or done.");
    const budget = hours(input.budgetHours);
    const cd = code(input.code);
    return this.tx(async (c) => {
      if (cd) await this.codeFree(c, cd, pid);
      const again = await c.query("select created_by from desk_project where id = $1", [pid]);
      if (again.rows[0]) {
        if (again.rows[0].created_by !== by.id) fail("ID_TAKEN", "That project id is already used.");
      } else {
        await this.checkRefs(c, ownerId, partyId);
        const now = this.now();
        const ins = await c.query(
          `insert into desk_project (id, org_id, name, description, status, owner_id, party_id, starts_on, target_on, budget_hours, created_by, created_at, updated_at, code)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13) on conflict (id) do nothing returning id`,
          [pid, this.orgId, nm, desc, status, ownerId, partyId, startsOn, targetOn, budget, by.id, now, cd]);
        if (!ins.rows[0]) fail("ID_TAKEN", "That project id is already used.");
      }
      return this.project((await c.query(`${PROJECT_SQL} where p.id = $1 ${GROUP}`, [pid])).rows[0]!);
    });
  }

  async update(by: DeskUser, projectId: string, patch: ProjectPatch): Promise<Project> {
    this.edit(by);
    const pid = id(projectId, "project");
    const expected = patch.expectedVersion;
    if (expected !== undefined && (typeof expected !== "number" || !Number.isInteger(expected))) fail("BAD_INPUT", "The version must be a whole number.");
    return this.tx(async (c) => {
      const { rows } = await c.query("select * from desk_project where id = $1 for update", [pid]);
      const cur = rows[0];
      if (!cur) fail("NOT_FOUND", "No such project.");
      if (expected !== undefined && expected !== cur!.version) fail("VERSION_STALE", "Someone else changed this project. Reload and try again.");
      const next = {
        name: patch.name === undefined ? (cur!.name as string) : name(patch.name),
        description: patch.description === undefined ? (cur!.description as string | null) : description(patch.description),
        status: patch.status === undefined ? (cur!.status as ProjectStatus)
          : (PROJECT_STATUSES as readonly unknown[]).includes(patch.status) ? (patch.status as ProjectStatus) : fail("BAD_INPUT", "Status must be planned, active or done."),
        ownerId: patch.ownerId === undefined ? (cur!.owner_id as string | null) : optId(patch.ownerId, "owner"),
        partyId: patch.partyId === undefined ? (cur!.party_id as string | null) : optId(patch.partyId, "customer"),
        startsOn: patch.startsOn === undefined ? dateOut(cur!.starts_on) : optDay(patch.startsOn, "start date"),
        targetOn: patch.targetOn === undefined ? dateOut(cur!.target_on) : optDay(patch.targetOn, "target date"),
        budget: patch.budgetHours === undefined ? (cur!.budget_hours as number | null) : hours(patch.budgetHours),
        code: patch.code === undefined ? (cur!.code as string | null) : code(patch.code),
      };
      if (next.code && next.code.toUpperCase() !== String(cur!.code ?? "").toUpperCase()) await this.codeFree(c, next.code, pid);
      if (next.startsOn && next.targetOn && next.targetOn < next.startsOn) fail("BAD_INPUT", "The target date can't be before the start date.");
      if (next.ownerId !== cur!.owner_id || next.partyId !== cur!.party_id) await this.checkRefs(c, next.ownerId !== cur!.owner_id ? next.ownerId : null, next.partyId !== cur!.party_id ? next.partyId : null);
      await c.query(
        `update desk_project set name = $2, description = $3, status = $4, owner_id = $5, party_id = $6, starts_on = $7, target_on = $8,
                budget_hours = $9, updated_at = $10, version = version + 1, code = $11 where id = $1`,
        [pid, next.name, next.description, next.status, next.ownerId, next.partyId, next.startsOn, next.targetOn, next.budget, this.now(), next.code]);
      return this.project((await c.query(`${PROJECT_SQL} where p.id = $1 ${GROUP}`, [pid])).rows[0]!);
    });
  }

  /** Put a work item in the project, or take it out (projectId null in `removeItem`). */
  async addItem(by: DeskUser, projectId: string, workItemId: unknown): Promise<Project> {
    this.edit(by);
    const pid = id(projectId, "project"), wid = id(workItemId, "work item");
    return this.tx(async (c) => {
      if (!(await c.query("select 1 from desk_project where id = $1", [pid])).rows[0]) fail("NOT_FOUND", "No such project.");
      const w = await c.query("select project_id from desk_work_item where id = $1 for update", [wid]);
      if (!w.rows[0]) fail("NOT_FOUND", "No such work item.");
      if (w.rows[0]!.project_id && w.rows[0]!.project_id !== pid) fail("BAD_INPUT", "That work item is already in another project.");
      await c.query("update desk_work_item set project_id = $2, updated_at = $3, version = version + 1 where id = $1", [wid, pid, this.now()]);
      return this.project((await c.query(`${PROJECT_SQL} where p.id = $1 ${GROUP}`, [pid])).rows[0]!);
    });
  }

  async removeItem(by: DeskUser, projectId: string, workItemId: unknown): Promise<Project> {
    this.edit(by);
    const pid = id(projectId, "project"), wid = id(workItemId, "work item");
    return this.tx(async (c) => {
      if (!(await c.query("select 1 from desk_project where id = $1", [pid])).rows[0]) fail("NOT_FOUND", "No such project.");
      await c.query("delete from desk_work_dependency where item_id = $1 or depends_on_id = $1", [wid]);
      await c.query("update desk_work_item set project_id = null, updated_at = $3, version = version + 1 where id = $1 and project_id = $2", [wid, pid, this.now()]);
      return this.project((await c.query(`${PROJECT_SQL} where p.id = $1 ${GROUP}`, [pid])).rows[0]!);
    });
  }

  /**
   * Puts a work item in a project, moves it from one project to another, or
   * takes it out (`projectId` null), in one step. Its "waits for" links are
   * cleared when its project changes, since links join work in one project.
   */
  async moveItem(by: DeskUser, workItemId: string, projectId: unknown): Promise<{ projectId: string | null }> {
    this.edit(by);
    const wid = id(workItemId, "work item");
    const pid = projectId === null || projectId === "" ? null : id(projectId, "project");
    return this.tx(async (c) => {
      if (pid && !(await c.query("select 1 from desk_project where id = $1", [pid])).rows[0]) fail("NOT_FOUND", "No such project.");
      const w = await c.query("select project_id from desk_work_item where id = $1 for update", [wid]);
      if (!w.rows[0]) fail("NOT_FOUND", "No such work item.");
      const from = (w.rows[0]!.project_id as string | null) ?? null;
      if (from === pid) return { projectId: pid };
      await c.query("delete from desk_work_dependency where item_id = $1 or depends_on_id = $1", [wid]);
      await c.query("update desk_work_item set project_id = $2, updated_at = $3, version = version + 1 where id = $1", [wid, pid, this.now()]);
      return { projectId: pid };
    });
  }
}
