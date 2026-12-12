// B4 slice 8: what the Board, the Backlog and My tasks show beyond a work
// item's own fields, all worked out on read and never stored:
//
//   - the sprint's pace line, a plain forecast and the burndown (no percent sure);
//   - on a card: the work it blocks, how long it has waited in review, its due
//     day from the project's schedule, and whether it is likely to carry over;
//   - the Backlog's epics (decision 44: an epic is a project), the capacity card
//     (decision 41: points each person can take) and each row's readiness.
//
// The rules (decisions 8, 13, 41, 44) are in the comments beside the functions.

import { localDay } from "./clock";
import { can } from "./permissions";
import type { DeskUser } from "./auth";
import type { DeskSchedule, ProjectSchedule } from "./schedule";
import type { DeskWorkload, LoadOff } from "./workload";
import type { DeskWork, Sprint, WorkItem } from "./work";

const DAY_MS = 86_400_000;
const at = (d: string) => Date.parse(`${d}T00:00:00Z`);
const addDays = (d: string, n: number) => new Date(at(d) + n * DAY_MS).toISOString().slice(0, 10);

/** The forecast is shown from this day of the sprint; earlier, too little has happened to say anything. */
export const FORECAST_FROM_DAY = 3;

// ---------------------------------------------------------------- the sprint

/** Calendar days a sprint runs, both ends counted. */
export function sprintLength(startsOn: string, endsOn: string): number {
  return Math.max(1, Math.round((at(endsOn) - at(startsOn)) / DAY_MS) + 1);
}

/** Which day of the sprint today is: 0 before it starts, the last day once it is over. */
export function sprintDay(startsOn: string, endsOn: string, today: string): number {
  const n = Math.round((at(today) - at(startsOn)) / DAY_MS) + 1;
  return Math.max(0, Math.min(n, sprintLength(startsOn, endsOn)));
}

/** Points that should be done by the end of today on an even pace. */
export function paceLine(points: number, day: number, length: number): number {
  return Math.round((points * day) / length);
}

/**
 * Points Taper expects to finish: what is done plus the pace so far carried over
 * the days left, never more than the sprint holds. A plain pace, with no
 * percent: null before day 3.
 */
export function expectedPoints(points: number, donePoints: number, day: number, length: number): number | null {
  if (day < FORECAST_FROM_DAY) return null;
  return Math.min(points, donePoints + Math.floor((donePoints / day) * (length - day)));
}

type Ranked = Pick<WorkItem, "id" | "number" | "priority" | "status" | "points">;
const RANK: Record<string, number> = { highest: 0, high: 1, medium: 2, low: 3 };
/** Priority, then number: the order cards keep in a column (decision 8). */
export const byRank = (a: Pick<WorkItem, "priority" | "number">, b: Pick<WorkItem, "priority" | "number">): number =>
  (RANK[a.priority] ?? 9) - (RANK[b.priority] ?? 9) || a.number - b.number;

/**
 * The cards likely to carry over: when the forecast falls short of the sprint,
 * work not yet started, lowest rank first, until its points cover the shortfall.
 */
export function carryOver(items: readonly Ranked[], points: number, expected: number | null): string[] {
  if (expected === null || expected >= points) return [];
  const shortfall = points - expected;
  const out: string[] = [];
  let covered = 0;
  for (const i of items.filter((x) => x.status === "todo" && (x.points ?? 0) > 0).sort(byRank).reverse()) {
    if (covered >= shortfall) break;
    out.push(i.id);
    covered += i.points ?? 0;
  }
  return out;
}

/** Points left at the end of each day so far (day 1 to today), from the days items were finished. */
export function burndown(items: readonly Pick<WorkItem, "status" | "points" | "doneAt" | "updatedAt">[], startsOn: string, day: number): number[] {
  const total = items.reduce((t, i) => t + (i.points ?? 0), 0);
  const doneDays = items.filter((i) => i.status === "done").map((i) => ({ points: i.points ?? 0, day: localDay(Date.parse(i.doneAt ?? i.updatedAt)) }));
  const out: number[] = [];
  for (let d = 1; d <= day; d++) {
    const date = addDays(startsOn, d - 1);
    out.push(total - doneDays.filter((x) => x.day <= date).reduce((t, x) => t + x.points, 0));
  }
  return out;
}

export interface SprintFacts {
  id: string; name: string; startsOn: string; endsOn: string; goal: string | null;
  day: number; length: number;
  points: number; donePoints: number; items: number; doneItems: number;
  paceLine: number;
  /** Points Taper expects to finish; null until day 3. */
  expected: number | null;
  /** Ids of the cards likely to carry over. */
  carryOver: string[];
  /** Points left at the end of each day so far. */
  burndown: number[];
}

export function sprintFacts(s: Sprint, items: readonly (Ranked & Pick<WorkItem, "doneAt" | "updatedAt">)[], today: string): SprintFacts {
  const length = sprintLength(s.startsOn, s.endsOn), day = sprintDay(s.startsOn, s.endsOn, today);
  const expected = expectedPoints(s.points, s.donePoints, day, length);
  return {
    id: s.id, name: s.name, startsOn: s.startsOn, endsOn: s.endsOn, goal: s.goal, day, length,
    points: s.points, donePoints: s.donePoints, items: s.items, doneItems: s.doneItems,
    paceLine: paceLine(s.points, day, length), expected,
    carryOver: carryOver(items, s.points, expected),
    burndown: burndown(items, s.startsOn, day),
  };
}

// ---------------------------------------------------------------- one card

export interface ItemPlan {
  /** The day the project's schedule has the item finishing; null for an item in no project or already done. */
  dueOn: string | null;
  /** Estimate less the hours logged, never below zero; null with no estimate. */
  hoursLeft: number | null;
  /** Open items in the same project that wait for this one. */
  blocks: number;
  /** Waits for an item that is not done. */
  blocked: boolean;
}

/** What the project schedules say about each item (decision 13: working days, estimates and "waits for" links). */
export function planOf(schedules: readonly ProjectSchedule[], logged: ReadonlyMap<string, number> = new Map()): Map<string, ItemPlan> {
  const out = new Map<string, ItemPlan>();
  for (const s of schedules) {
    const byId = new Map(s.tasks.map((t) => [t.id, t]));
    for (const t of s.tasks) {
      const blocks = s.tasks.filter((o) => !o.done && o.dependsOn.includes(t.id)).length;
      const hoursLeft = t.hours === null || t.done ? null : Math.max(0, Math.round((t.hours - (logged.get(t.id) ?? 0)) * 10) / 10);
      out.set(t.id, {
        dueOn: t.done ? null : t.finishesOn, hoursLeft, blocks: t.done ? 0 : blocks,
        blocked: !t.done && t.dependsOn.some((d) => byId.get(d) && !byId.get(d)!.done),
      });
    }
  }
  return out;
}

/** Whole days since a moment, never negative. */
export function daysSince(iso: string, today: string): number {
  return Math.max(0, Math.round((at(today) - at(localDay(Date.parse(iso)))) / DAY_MS));
}

export interface BoardItem extends WorkItem, ItemPlan {
  /** Whole days a card in review has waited there; null for any other card. */
  waitingDays: number | null;
  likelyCarryOver: boolean;
}

// ---------------------------------------------------------------- the Backlog

export interface Epic {
  /** The project's id, or "bug" for bugs that belong to no project. */
  key: string;
  projectId: string | null;
  name: string;
  total: number;
  done: number;
  left: number;
  percent: number;
}

/**
 * Epics are projects (decision 44): each project that has work, with how much of
 * it is done, then "Bug" for bug items in no project. Items count, not points,
 * so an unestimated item still shows.
 */
export function epicsOf(items: readonly Pick<WorkItem, "projectId" | "projectName" | "kind" | "status">[]): Epic[] {
  const groups = new Map<string, { projectId: string | null; name: string; total: number; done: number }>();
  for (const i of items) {
    const key = i.projectId ?? (i.kind === "bug" ? "bug" : null);
    if (key === null) continue;
    const g = groups.get(key) ?? { projectId: i.projectId, name: i.projectId ? (i.projectName ?? "Project") : "Bug", total: 0, done: 0 };
    g.total++;
    if (i.status === "done") g.done++;
    groups.set(key, g);
  }
  return [...groups.entries()]
    .map(([key, g]) => ({ key, ...g, left: g.total - g.done, percent: Math.round((g.done / g.total) * 100) }))
    .sort((a, b) => (a.key === "bug" ? 1 : b.key === "bug" ? -1 : a.name.localeCompare(b.name)));
}

export interface CapacityRow { userId: string; name: string; assigned: number; capacity: number | null }

/** Points assigned in the sprint against what each team login can take (null when nobody set it). */
export function capacityRows(team: readonly { id: string; name: string }[], items: readonly Pick<WorkItem, "assigneeId" | "points">[], capacity: ReadonlyMap<string, number>): CapacityRow[] {
  return team.map((p) => ({
    userId: p.id, name: p.name,
    assigned: items.filter((i) => i.assigneeId === p.id).reduce((t, i) => t + (i.points ?? 0), 0),
    capacity: capacity.get(p.id) ?? null,
  }));
}

export type Readiness =
  | { state: "ready" }
  | { state: "needs_estimate" }
  | { state: "away"; from: string; to: string };

/**
 * Whether a row is ready to plan: no points is "Needs estimate"; an assignee
 * with time off inside the sprint is "Away" for that stretch (clipped to the
 * sprint); otherwise "Ready".
 */
export function readiness(item: Pick<WorkItem, "points" | "assigneeId">, sprint: { startsOn: string; endsOn: string } | null, off: readonly LoadOff[]): Readiness {
  if (item.points === null || item.points === 0) return { state: "needs_estimate" };
  if (sprint && item.assigneeId) {
    const o = off.filter((x) => x.userId === item.assigneeId && x.startsOn <= sprint.endsOn && x.endsOn >= sprint.startsOn).sort((a, b) => (a.startsOn < b.startsOn ? -1 : 1))[0];
    if (o) return { state: "away", from: o.startsOn < sprint.startsOn ? sprint.startsOn : o.startsOn, to: o.endsOn > sprint.endsOn ? sprint.endsOn : o.endsOn };
  }
  return { state: "ready" };
}

export interface BacklogRow extends WorkItem { ready: Readiness }
export interface BacklogSprint { sprint: Sprint; items: BacklogRow[] }
export interface Backlog {
  epics: Epic[];
  /** The sprint the capacity card is for: the next planned sprint, else the active one; null with neither. */
  capacitySprint: Sprint | null;
  capacity: CapacityRow[];
  /** Sum of everyone's points, for "N of M points" on the sprint heading; null when nobody has any set. */
  capacityTotal: number | null;
  sprints: BacklogSprint[];
  backlog: BacklogRow[];
  completed: Sprint[];
  team: { id: string; name: string }[];
  canSetCapacity: boolean;
}

// ---------------------------------------------------------------- the service

export interface BoardServices {
  work: DeskWork;
  schedule?: DeskSchedule;
  workload?: DeskWorkload;
  now?: () => Date;
}

export class DeskBoard {
  constructor(private readonly s: BoardServices) {}
  private today(): string { return localDay((this.s.now ?? (() => new Date()))()); }

  private async schedulesFor(by: DeskUser, items: readonly WorkItem[]): Promise<ProjectSchedule[]> {
    const { schedule } = this.s;
    if (!schedule || !can(by, "plan:view")) return [];
    const projects = [...new Set(items.map((i) => i.projectId).filter((x): x is string => !!x))];
    return Promise.all(projects.map((p) => schedule.get(p, by)));
  }

  /** The active sprint's board: facts, and every card with what it blocks, waits on and is due. */
  async board(by: DeskUser): Promise<{ sprint: SprintFacts | null; items: BoardItem[]; team: { id: string; name: string }[] }> {
    const { work } = this.s;
    const b = await work.board(by);
    if (!b.sprint) return { sprint: null, items: [], team: b.team };
    const today = this.today();
    const [schedules, since] = await Promise.all([
      this.schedulesFor(by, b.items),
      work.statusSince(by, b.items.filter((i) => i.status === "review").map((i) => i.id)),
    ]);
    const plan = planOf(schedules);
    const facts = sprintFacts(b.sprint, b.items, today);
    const items = b.items.map((i): BoardItem => ({
      ...i, dueOn: null, hoursLeft: null, blocks: 0, blocked: false, ...plan.get(i.id),
      waitingDays: i.status === "review" && since.has(i.id) ? daysSince(since.get(i.id)!, today) : null,
      likelyCarryOver: facts.carryOver.includes(i.id),
    }));
    return { sprint: facts, items, team: b.team };
  }

  /** The Backlog: epics, the capacity card, each sprint's rows with their readiness, and the unscheduled queue. */
  async backlog(by: DeskUser): Promise<Backlog> {
    const { work, workload } = this.s;
    const [sprints, all, team] = await Promise.all([work.sprints(by), work.list(by, { sprint: "all" }), work.team(by)]);
    const live = sprints.filter((x) => x.status !== "completed");
    const capSprint = live.find((x) => x.status === "planned") ?? live.find((x) => x.status === "active") ?? null;
    const capMap = workload ? await workload.pointsCapacity(by) : new Map<string, number>();
    const off = workload && live.length && can(by, "plan:view")
      ? await workload.awayBetween(by, live.map((x) => x.startsOn).sort()[0]!, live.map((x) => x.endsOn).sort().reverse()[0]!)
      : [];
    const row = (i: WorkItem): BacklogRow => ({ ...i, ready: readiness(i, i.sprintId ? (live.find((x) => x.id === i.sprintId) ?? null) : null, off) });
    const inSprint = capSprint ? all.filter((i) => i.sprintId === capSprint.id) : [];
    const capacity = capacityRows(team, inSprint, capMap);
    const set = capacity.filter((c) => c.capacity !== null);
    return {
      epics: epicsOf(all),
      capacitySprint: capSprint,
      capacity,
      capacityTotal: set.length ? set.reduce((t, c) => t + c.capacity!, 0) : null,
      sprints: live.map((sp) => ({ sprint: sp, items: all.filter((i) => i.sprintId === sp.id).sort(byRank).map(row) })),
      backlog: all.filter((i) => i.sprintId === null && i.status !== "done").sort(byRank).map(row),
      completed: sprints.filter((x) => x.status === "completed"),
      team,
      canSetCapacity: can(by, "time:approve"),
    };
  }

  /** The person's open work in board order, each with its due day and hours left from the project schedule. */
  async mine(by: DeskUser): Promise<(WorkItem & ItemPlan)[]> {
    const { work } = this.s;
    const items = (await work.list(by, { mine: true, sprint: "all" })).filter((i) => i.status !== "done").sort(byRank);
    const [schedules, logged] = await Promise.all([this.schedulesFor(by, items), work.loggedHours(by, items.map((i) => i.id))]);
    const plan = planOf(schedules, logged);
    return items.map((i) => ({ ...i, dueOn: null, hoursLeft: null, blocks: 0, blocked: false, ...plan.get(i.id) }));
  }
}
