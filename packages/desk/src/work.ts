// The board and backlog: work items grouped into sprints. Team only. A client
// login gets ROLE_NOT_ALLOWED here, and the database's own policy (migration
// 0046) shows a client session no work at all.
//
// An item with no sprint is in the backlog. The board shows the active
// sprint's items by status. Ids come from the caller, so a retried request adds
// nothing. Viewers read; members and above change things (`work:edit`).

import { deskTimeZone, realDay } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";

export const WORK_KINDS = ["task", "bug", "story"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];
export const WORK_STATUSES = ["todo", "in_progress", "review", "done"] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];
export const WORK_PRIORITIES = ["highest", "high", "medium", "low"] as const;
export type WorkPriority = (typeof WORK_PRIORITIES)[number];

export interface WorkItem {
  id: string;
  number: number;
  kind: WorkKind;
  title: string;
  description: string | null;
  status: WorkStatus;
  priority: WorkPriority;
  assigneeId: string | null;
  assigneeName: string | null;
  sprintId: string | null;
  sprintName: string | null;
  points: number | null;
  ticketId: string | null;
  ticketNumber: number | null;
  /** The project the item belongs to, if any. */
  projectId: string | null;
  projectName: string | null;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
}

export interface Sprint {
  id: string;
  name: string;
  goal: string | null;
  startsOn: string;
  endsOn: string;
  status: "planned" | "active" | "completed";
  items: number;
  doneItems: number;
  points: number;
  donePoints: number;
}

export interface WorkEvent {
  /** "ticket": the item was unlinked from a ticket (B4 slice 3, migration 0074); from is the ticket's HELP-n. */
  kind: "status" | "priority" | "assignee" | "sprint" | "ticket";
  actorName: string;
  from: string | null;
  to: string | null;
  createdAt: string;
}

export interface WorkDetail {
  item: WorkItem;
  events: WorkEvent[];
  team: { id: string; name: string }[];
  sprints: Sprint[];
}

export interface WorkFilter {
  /** 'active' (default), 'backlog', 'all' or a sprint id. */
  sprint?: string;
  mine?: boolean;
}

export interface NewWorkItem {
  id: unknown;
  title: unknown;
  kind?: unknown;
  description?: unknown;
  priority?: unknown;
  points?: unknown;
  assigneeId?: unknown;
  sprintId?: unknown;
  ticketNumber?: unknown;
}

export interface WorkPatch {
  title?: unknown;
  kind?: unknown;
  description?: unknown;
  status?: unknown;
  priority?: unknown;
  points?: unknown;
  assigneeId?: unknown;
  sprintId?: unknown;
}

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(v as string).toISOString());
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => {
  throw new DeskAuthError(code, message);
};

function id(v: unknown, what: string): string {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
}
function text(v: unknown, field: string, max: number): string {
  if (typeof v !== "string" || v.trim() === "") fail("BAD_INPUT", `Enter the ${field}.`);
  const t = (v as string).trim();
  if (t.length > max) fail("BAD_INPUT", `The ${field} can be at most ${max} characters.`);
  return t;
}
function optionalText(v: unknown, field: string, max: number): string | null {
  if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) return null;
  return text(v, field, max);
}
function oneOf<T extends string>(v: unknown, list: readonly T[], what: string): T {
  if (!list.includes(v as T)) fail("BAD_INPUT", `${what} must be one of: ${list.join(", ")}.`);
  return v as T;
}
function points(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 100) fail("BAD_INPUT", "Points must be a whole number from 0 to 100.");
  return v as number;
}
function day(v: unknown, field: string): string {
  if (typeof v !== "string" || !DAY.test(v) || !realDay(v)) fail("BAD_INPUT", `The ${field} must be a date.`);
  return v as string;
}

const ITEM_SQL = `
  select i.*, a.name as assignee_name, s.name as sprint_name, t.number as ticket_number, c.name as created_by_name, pr.name as project_name
    from desk_work_item i
    left join desk_project pr on pr.id = i.project_id and pr.org_id = i.org_id
    join desk_user c on c.id = i.created_by and c.org_id = i.org_id
    left join desk_user a on a.id = i.assignee_id and a.org_id = i.org_id
    left join desk_sprint s on s.id = i.sprint_id and s.org_id = i.org_id
    left join desk_ticket t on t.id = i.ticket_id and t.org_id = i.org_id`;

const SPRINT_SQL = `
  select s.*,
         count(i.id) as items,
         count(i.id) filter (where i.status = 'done') as done_items,
         coalesce(sum(i.points), 0) as points,
         coalesce(sum(i.points) filter (where i.status = 'done'), 0) as done_points
    from desk_sprint s left join desk_work_item i on i.sprint_id = s.id and i.org_id = s.org_id`;

const item = (r: Row): WorkItem => ({
  id: r.id as string, number: r.number as number, kind: r.kind as WorkKind, title: r.title as string,
  description: (r.description as string | null) ?? null, status: r.status as WorkStatus, priority: r.priority as WorkPriority,
  assigneeId: (r.assignee_id as string | null) ?? null, assigneeName: (r.assignee_name as string | null) ?? null,
  sprintId: (r.sprint_id as string | null) ?? null, sprintName: (r.sprint_name as string | null) ?? null,
  points: (r.points as number | null) ?? null,
  ticketId: (r.ticket_id as string | null) ?? null, ticketNumber: (r.ticket_number as number | null) ?? null,
  projectId: (r.project_id as string | null) ?? null, projectName: (r.project_name as string | null) ?? null,
  createdByName: r.created_by_name as string, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  doneAt: r.done_at == null ? null : iso(r.done_at),
});

const sprint = (r: Row): Sprint => ({
  id: r.id as string, name: r.name as string, goal: (r.goal as string | null) ?? null,
  startsOn: typeof r.starts_on === "string" ? r.starts_on : (r.starts_on as Date).toISOString().slice(0, 10),
  endsOn: typeof r.ends_on === "string" ? r.ends_on : (r.ends_on as Date).toISOString().slice(0, 10),
  status: r.status as Sprint["status"],
  items: Number(r.items), doneItems: Number(r.done_items), points: Number(r.points), donePoints: Number(r.done_points),
});

export class DeskWork {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }

  private view(by: DeskUser): void {
    if (by.kind !== "staff" || !can(by, "work:view")) fail("ROLE_NOT_ALLOWED", "You can't see work.");
  }
  private edit(by: DeskUser): void {
    if (by.kind !== "staff" || !can(by, "work:edit")) fail("ROLE_NOT_ALLOWED", "You can't change work.");
  }

  // ---- reading ------------------------------------------------------------------

  async sprints(by: DeskUser): Promise<Sprint[]> {
    this.view(by);
    return this.tx(async (c) => this.loadSprints(c), true);
  }

  private async loadSprints(c: SqlClient): Promise<Sprint[]> {
    const { rows } = await c.query(
      `${SPRINT_SQL} group by s.id
        order by case s.status when 'active' then 0 when 'planned' then 1 else 2 end,
                 case when s.status = 'completed' then null else s.starts_on end,
                 s.completed_at desc nulls last, s.name`);
    return rows.map(sprint);
  }

  /** The active sprint (or null) and its items, for the board. */
  async board(by: DeskUser, filter: { mine?: boolean } = {}): Promise<{ sprint: Sprint | null; items: WorkItem[]; team: { id: string; name: string }[] }> {
    this.view(by);
    return this.tx(async (c) => {
      const s = (await c.query(`${SPRINT_SQL} where s.status = 'active' group by s.id`)).rows[0];
      const team = await c.query("select id, name from desk_user where kind = 'staff' and status = 'active' order by lower(name)");
      const teamList = team.rows.map((r) => ({ id: r.id as string, name: r.name as string }));
      if (!s) return { sprint: null, items: [], team: teamList };
      const { rows } = await c.query(
        `${ITEM_SQL} where i.sprint_id = $1 and ($2::uuid is null or i.assignee_id = $2) order by ${this.order()}`,
        [s.id, filter.mine ? by.id : null]);
      return { sprint: sprint(s), items: rows.map(item), team: teamList };
    }, true);
  }

  async list(by: DeskUser, filter: WorkFilter = {}): Promise<WorkItem[]> {
    this.view(by);
    const which = filter.sprint ?? "active";
    const sprintId = which === "active" || which === "backlog" || which === "all" ? null : id(which, "sprint");
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `${ITEM_SQL}
          where ($1::uuid is null or i.assignee_id = $1)
            and ($2 = 'all'
                 or ($2 = 'backlog' and i.sprint_id is null)
                 or ($2 = 'active' and s.status = 'active')
                 or ($2 = 'sprint' and i.sprint_id = $3))
          order by ${this.order()} limit 1000`,
        [filter.mine ? by.id : null, sprintId ? "sprint" : which, sprintId]);
      return rows.map(item);
    }, true);
  }

  /**
   * When each item last moved into the status it is in now (the day its card
   * started waiting there), from the change history; an item with no such
   * change in the history falls back to when it was last updated. For the
   * Board's "Waiting N days" on a card in review (B4 slice 8).
   */
  async statusSince(by: DeskUser, ids: readonly string[]): Promise<Map<string, string>> {
    this.view(by);
    if (ids.length === 0) return new Map();
    const list = ids.map((x) => id(x, "work item"));
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select i.id, coalesce(
                  (select max(e.created_at) from desk_work_event e where e.item_id = i.id and e.kind = 'status' and e.to_value = i.status),
                  i.updated_at) as since
           from desk_work_item i where i.id = any($1::uuid[])`, [list]);
      return new Map(rows.map((r) => [r.id as string, iso(r.since)]));
    }, true);
  }

  /** Hours logged against each item (whole entries, all people), for "N hours left" on My tasks. */
  async loggedHours(by: DeskUser, ids: readonly string[]): Promise<Map<string, number>> {
    this.view(by);
    if (ids.length === 0) return new Map();
    const list = ids.map((x) => id(x, "work item"));
    return this.tx(async (c) => {
      const { rows } = await c.query(
        "select work_item_id, sum(minutes) as minutes from desk_time_entry where work_item_id = any($1::uuid[]) group by work_item_id", [list]);
      return new Map(rows.map((r) => [r.work_item_id as string, Number(r.minutes) / 60]));
    }, true);
  }

  /** The active team logins, by name, for assignee pickers and the capacity card. */
  async team(by: DeskUser): Promise<{ id: string; name: string }[]> {
    this.view(by);
    return this.tx(async (c) => (await c.query("select id, name from desk_user where kind = 'staff' and status = 'active' order by lower(name)")).rows.map((r) => ({ id: r.id as string, name: r.name as string })), true);
  }

  private order(): string {
    return "case i.priority when 'highest' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, i.number";
  }

  async get(itemId: string, by: DeskUser): Promise<WorkDetail> {
    this.view(by);
    const iid = id(itemId, "work item");
    return this.tx(async (c) => {
      const { rows } = await c.query(`${ITEM_SQL} where i.id = $1`, [iid]);
      if (!rows[0]) fail("NOT_FOUND", "No such work item.");
      const e = await c.query(
        `select e.kind, e.from_value, e.to_value, e.created_at, u.name as actor_name
           from desk_work_event e join desk_user u on u.id = e.actor_id and u.org_id = e.org_id
          where e.item_id = $1 order by e.id`, [iid]);
      const team = await c.query("select id, name from desk_user where kind = 'staff' and status = 'active' order by lower(name)");
      return {
        item: item(rows[0]!),
        events: e.rows.map((r) => ({
          kind: r.kind as WorkEvent["kind"], actorName: r.actor_name as string,
          from: (r.from_value as string | null) ?? null, to: (r.to_value as string | null) ?? null, createdAt: iso(r.created_at),
        })),
        team: team.rows.map((r) => ({ id: r.id as string, name: r.name as string })),
        sprints: await this.loadSprints(c),
      };
    }, true);
  }

  // ---- sprints ------------------------------------------------------------------

  async createSprint(by: DeskUser, input: { id: unknown; name: unknown; goal?: unknown; startsOn: unknown; endsOn: unknown }): Promise<Sprint> {
    this.edit(by);
    const sid = id(input.id, "sprint");
    const name = text(input.name, "sprint name", 100);
    const goal = optionalText(input.goal, "goal", 500);
    const startsOn = day(input.startsOn, "start date"), endsOn = day(input.endsOn, "end date");
    if (endsOn < startsOn) fail("BAD_INPUT", "The sprint can't end before it starts.");
    return this.tx(async (c) => {
      const same = await c.query("select 1 from desk_sprint where id = $1", [sid]);
      if (!same.rows[0]) {
        await c.query(
          "insert into desk_sprint (id, org_id, name, goal, starts_on, ends_on) values ($1, $2, $3, $4, $5, $6)",
          [sid, this.orgId, name, goal, startsOn, endsOn]);
      }
      return sprint((await c.query(`${SPRINT_SQL} where s.id = $1 group by s.id`, [sid])).rows[0]!);
    });
  }

  /** Planned to active. Only one sprint is active at a time. */
  async startSprint(by: DeskUser, sprintId: string): Promise<Sprint> {
    this.edit(by);
    const sid = id(sprintId, "sprint");
    return this.tx(async (c) => {
      // One start at a time (QA round 6, R6-10): the next start sees the sprint this one made active.
      await c.query("select pg_advisory_xact_lock(hashtext('desk_sprint_start:' || $1::text))", [this.orgId]);
      const { rows } = await c.query("select * from desk_sprint where id = $1 for update", [sid]);
      const s = rows[0];
      if (!s) fail("NOT_FOUND", "No such sprint.");
      if (s!.status === "active") return sprint((await c.query(`${SPRINT_SQL} where s.id = $1 group by s.id`, [sid])).rows[0]!);
      if (s!.status === "completed") fail("SPRINT_COMPLETED", "That sprint is finished.");
      const other = await c.query("select name from desk_sprint where status = 'active'");
      if (other.rows[0]) fail("SPRINT_ACTIVE", `Complete "${other.rows[0].name as string}" before starting another sprint.`);
      await c.query("update desk_sprint set status = 'active', started_at = $2, version = version + 1 where id = $1", [sid, this.now()]);
      return sprint((await c.query(`${SPRINT_SQL} where s.id = $1 group by s.id`, [sid])).rows[0]!);
    }).catch((e: unknown) => {
      // The database's one-active-sprint rule, should a start ever slip past the lock: a conflict, not a 500.
      if (isUniqueViolation(e, "desk_sprint_one_active")) fail("SPRINT_ACTIVE", "Another sprint was started just now. Complete it before starting another.");
      throw e;
    });
  }

  /**
   * Finish a sprint. Done items stay with it; the rest go back to the backlog,
   * or into another planned sprint, with their status reset to todo.
   */
  async completeSprint(by: DeskUser, sprintId: string, input: { moveTo?: unknown } = {}): Promise<{ sprint: Sprint; moved: number }> {
    this.edit(by);
    const sid = id(sprintId, "sprint");
    const target = input.moveTo === undefined || input.moveTo === "backlog" ? null : id(input.moveTo, "sprint");
    if (target === sid) fail("BAD_INPUT", "Pick a different sprint to move the unfinished work to.");
    return this.tx(async (c) => {
      const { rows } = await c.query("select * from desk_sprint where id = $1 for update", [sid]);
      const s = rows[0];
      if (!s) fail("NOT_FOUND", "No such sprint.");
      if (s!.status !== "active") fail("BAD_INPUT", "Only the active sprint can be completed.");
      if (target) {
        const t = await c.query("select name, status from desk_sprint where id = $1", [target]);
        if (!t.rows[0]) fail("NOT_FOUND", "No such sprint to move the work to.");
        if (t.rows[0]!.status !== "planned") fail("BAD_INPUT", "Unfinished work can move only to a planned sprint.");
      }
      const now = this.now();
      const open = await c.query("select id, status from desk_work_item where sprint_id = $1 and status <> 'done' order by number for update", [sid]);
      for (const r of open.rows) {
        await c.query("update desk_work_item set sprint_id = $2, status = 'todo', updated_at = $3, version = version + 1 where id = $1", [r.id, target, now]);
        await this.event(c, r.id as string, by, "sprint", s!.name as string, target ? await this.sprintName(c, target) : null, now);
      }
      await c.query("update desk_sprint set status = 'completed', completed_at = $2, version = version + 1 where id = $1", [sid, now]);
      return { sprint: sprint((await c.query(`${SPRINT_SQL} where s.id = $1 group by s.id`, [sid])).rows[0]!), moved: open.rows.length };
    });
  }

  private async sprintName(c: SqlClient, sid: unknown): Promise<string | null> {
    if (!sid) return null;
    return ((await c.query("select name from desk_sprint where id = $1", [sid])).rows[0]?.name as string | undefined) ?? null;
  }
  private async userName(c: SqlClient, uid: unknown): Promise<string | null> {
    if (!uid) return null;
    return ((await c.query("select name from desk_user where id = $1", [uid])).rows[0]?.name as string | undefined) ?? null;
  }

  // ---- items --------------------------------------------------------------------

  async create(by: DeskUser, input: NewWorkItem): Promise<WorkItem> {
    this.edit(by);
    const iid = id(input.id, "work item");
    const title = text(input.title, "title", 200);
    const kind = input.kind === undefined ? "task" : oneOf(input.kind, WORK_KINDS, "Kind");
    const description = optionalText(input.description, "description", 10000);
    const priority = input.priority === undefined ? "medium" : oneOf(input.priority, WORK_PRIORITIES, "Priority");
    const pts = points(input.points);
    const assignee = input.assigneeId == null || input.assigneeId === "" ? null : id(input.assigneeId, "assignee");
    const sprintId = input.sprintId == null || input.sprintId === "" ? null : id(input.sprintId, "sprint");
    const ticketNumber = input.ticketNumber == null || input.ticketNumber === "" ? null : input.ticketNumber;
    if (ticketNumber !== null && (typeof ticketNumber !== "number" || !Number.isInteger(ticketNumber) || ticketNumber < 1)) fail("BAD_INPUT", "The ticket number must be a whole number.");

    return this.tx(async (c) => {
      const again = await c.query("select created_by from desk_work_item where id = $1", [iid]);
      if (again.rows[0]) {
        if (again.rows[0].created_by !== by.id) fail("ID_TAKEN", "That work item id is already used.");
        return item((await c.query(`${ITEM_SQL} where i.id = $1`, [iid])).rows[0]!);
      }
      await this.checkAssignee(c, assignee);
      await this.checkSprint(c, sprintId);
      let ticketId: string | null = null;
      if (ticketNumber !== null) {
        // The ticket's row is locked so two escalations at once can't both pass the check below.
        const t = await c.query("select id from desk_ticket where number = $1 for update", [ticketNumber]);
        if (!t.rows[0]) fail("NOT_FOUND", `No ticket HELP-${ticketNumber as number}.`);
        ticketId = t.rows[0]!.id as string;
        // One open work item per ticket, as the single "Escalate to dev" button suggests (B4 midpoint QA).
        const open = await c.query("select number from desk_work_item where ticket_id = $1 and status <> 'done' order by number limit 1", [ticketId]);
        if (open.rows[0]) fail("TICKET_ESCALATED", `HELP-${ticketNumber as number} is already escalated to TD-${open.rows[0].number as number}.`);
      }
      const n = await c.query(
        `insert into desk_work_counter (org_id, last_number) values ($1, 1)
           on conflict (org_id) do update set last_number = desk_work_counter.last_number + 1
         returning last_number`, [this.orgId]);
      const now = this.now();
      const inserted = await c.query(
        `insert into desk_work_item (id, org_id, number, kind, title, description, priority, assignee_id, sprint_id, points, ticket_id, created_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13) on conflict (id) do nothing returning id`,
        [iid, this.orgId, n.rows[0]!.last_number, kind, title, description, priority, assignee, sprintId, pts, ticketId, by.id, now]);
      if (!inserted.rows[0]) fail("ID_TAKEN", "That work item id is already used.");
      return item((await c.query(`${ITEM_SQL} where i.id = $1`, [iid])).rows[0]!);
    });
  }

  async update(by: DeskUser, itemId: string, patch: WorkPatch): Promise<WorkItem> {
    this.edit(by);
    const iid = id(itemId, "work item");
    const p = {
      title: patch.title === undefined ? undefined : text(patch.title, "title", 200),
      kind: patch.kind === undefined ? undefined : oneOf(patch.kind, WORK_KINDS, "Kind"),
      description: patch.description === undefined ? undefined : optionalText(patch.description, "description", 10000),
      status: patch.status === undefined ? undefined : oneOf(patch.status, WORK_STATUSES, "Status"),
      priority: patch.priority === undefined ? undefined : oneOf(patch.priority, WORK_PRIORITIES, "Priority"),
      points: patch.points === undefined ? undefined : points(patch.points),
      assignee: patch.assigneeId === undefined ? undefined : patch.assigneeId === null || patch.assigneeId === "" ? null : id(patch.assigneeId, "assignee"),
      sprint: patch.sprintId === undefined ? undefined : patch.sprintId === null || patch.sprintId === "" ? null : id(patch.sprintId, "sprint"),
    };
    return this.tx(async (c) => {
      const { rows } = await c.query("select * from desk_work_item where id = $1 for update", [iid]);
      const cur = rows[0];
      if (!cur) fail("NOT_FOUND", "No such work item.");
      await this.checkAssignee(c, p.assignee ?? null, p.assignee !== undefined && p.assignee !== cur!.assignee_id);
      if (p.sprint !== undefined && p.sprint !== cur!.sprint_id) await this.checkSprint(c, p.sprint);

      const next = {
        title: p.title ?? (cur!.title as string),
        kind: p.kind ?? (cur!.kind as WorkKind),
        description: p.description === undefined ? (cur!.description as string | null) : p.description,
        status: p.status ?? (cur!.status as WorkStatus),
        priority: p.priority ?? (cur!.priority as WorkPriority),
        points: p.points === undefined ? (cur!.points as number | null) : p.points,
        assignee: p.assignee === undefined ? (cur!.assignee_id as string | null) : p.assignee,
        sprint: p.sprint === undefined ? (cur!.sprint_id as string | null) : p.sprint,
      };
      // A backlog item that isn't finished is never in progress or in review.
      if (next.sprint === null && next.status !== "done") next.status = "todo";
      // Reopening a finished escalation (QA round 6, R6-13): one open work item per ticket (#196), so not
      // while the ticket has been escalated again. The ticket's row is locked as escalating locks it.
      if (cur!.status === "done" && next.status !== "done" && cur!.ticket_id) {
        const t = await c.query("select number from desk_ticket where id = $1 for update", [cur!.ticket_id]);
        const open = await c.query("select number from desk_work_item where ticket_id = $1 and status <> 'done' and id <> $2 order by number limit 1", [cur!.ticket_id, iid]);
        if (open.rows[0]) {
          fail("TICKET_ESCALATED", `HELP-${t.rows[0]?.number as number} is escalated to TD-${open.rows[0].number as number} now. Reopen that item instead, or unlink this one from the ticket first.`);
        }
      }

      const now = this.now();
      await c.query(
        `update desk_work_item set title = $2, kind = $3, description = $4, status = $5, priority = $6, points = $7,
                assignee_id = $8, sprint_id = $9, updated_at = $10, version = version + 1,
                done_at = case when $5 = 'done' then coalesce(done_at, $10) end
          where id = $1`,
        [iid, next.title, next.kind, next.description, next.status, next.priority, next.points, next.assignee, next.sprint, now]);
      if (next.status !== cur!.status) await this.event(c, iid, by, "status", cur!.status as string, next.status, now);
      if (next.priority !== cur!.priority) await this.event(c, iid, by, "priority", cur!.priority as string, next.priority, now);
      if (next.assignee !== cur!.assignee_id) await this.event(c, iid, by, "assignee", await this.userName(c, cur!.assignee_id), await this.userName(c, next.assignee), now);
      if (next.sprint !== cur!.sprint_id) await this.event(c, iid, by, "sprint", await this.sprintName(c, cur!.sprint_id), await this.sprintName(c, next.sprint), now);
      return item((await c.query(`${ITEM_SQL} where i.id = $1`, [iid])).rows[0]!);
    });
  }

  /**
   * Undoes a ticket's "Escalate to dev" (B4 slice 3): the item keeps its place
   * in the backlog and loses the link, and its history says who unlinked which
   * ticket. `ticketId` must be the ticket it is linked to, so a stale page
   * can't unlink a later link. Unlinking twice changes nothing.
   */
  async unlinkTicket(by: DeskUser, itemId: string, ticketId: unknown): Promise<WorkItem> {
    this.edit(by);
    const iid = id(itemId, "work item");
    const tid = id(ticketId, "ticket");
    return this.tx(async (c) => {
      const { rows } = await c.query("select i.ticket_id, t.number from desk_work_item i left join desk_ticket t on t.id = i.ticket_id and t.org_id = i.org_id where i.id = $1 for update of i", [iid]);
      const cur = rows[0];
      if (!cur) fail("NOT_FOUND", "No such work item.");
      if (cur!.ticket_id !== null && cur!.ticket_id !== tid) fail("BAD_INPUT", "That work item is linked to another ticket.");
      if (cur!.ticket_id === tid) {
        const now = this.now();
        await c.query("update desk_work_item set ticket_id = null, updated_at = $2, version = version + 1 where id = $1", [iid, now]);
        await this.event(c, iid, by, "ticket", `HELP-${cur!.number as number}`, null, now);
      }
      return item((await c.query(`${ITEM_SQL} where i.id = $1`, [iid])).rows[0]!);
    });
  }

  private async checkAssignee(c: SqlClient, assignee: string | null, changed = true): Promise<void> {
    if (!changed || !assignee) return;
    const a = await c.query("select role from desk_user where id = $1 and kind = 'staff' and status = 'active'", [assignee]);
    if (!a.rows[0]) fail("BAD_INPUT", "Assign the work to an active team login.");
    // A viewer reads but does no work (QA round 6, open question 3); "Move it" never offers one either.
    if (a.rows[0]!.role === "viewer") fail("BAD_INPUT", "A viewer can't be assigned work. Pick a member, partner or owner.");
  }

  private async checkSprint(c: SqlClient, sprintId: string | null): Promise<void> {
    if (!sprintId) return;
    const s = await c.query("select status from desk_sprint where id = $1", [sprintId]);
    if (!s.rows[0]) fail("NOT_FOUND", "No such sprint.");
    if (s.rows[0]!.status === "completed") fail("SPRINT_COMPLETED", "That sprint is finished and takes no new work.");
  }

  private async event(c: SqlClient, itemId: string, by: DeskUser, kind: WorkEvent["kind"], from: string | null, to: string | null, at: Date): Promise<void> {
    await c.query(
      "insert into desk_work_event (org_id, item_id, actor_id, kind, from_value, to_value, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
      [this.orgId, itemId, by.id, kind, from, to, at]);
  }
}

/** Whether `e` is Postgres refusing a duplicate under the named unique index or constraint. */
function isUniqueViolation(e: unknown, constraint: string): boolean {
  const err = e as { code?: unknown; constraint?: unknown } | null;
  return !!err && err.code === "23505" && err.constraint === constraint;
}
