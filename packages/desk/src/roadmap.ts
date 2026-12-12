// The roadmap: every active and planned project on one timeline, with the finish
// the schedule forecasts against its target date, and each project's milestones
// (decision 37). Worked out on read from Projects, Schedule and Milestones;
// nothing is stored. Team only.

import { localDay } from "./clock";
import type { SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";
import { DeskProjects, type ProjectHealth, type ProjectStatus } from "./projects";
import { DeskMilestones, type MilestoneState } from "./milestones";
import { DeskSchedule, type ProjectSchedule } from "./schedule";

export interface RoadmapProject {
  id: string; name: string; status: ProjectStatus; health: ProjectHealth; ownerName: string | null; companyName: string | null;
  /** The project's short code ("M2"), shown before its name on the Roadmap (decision 41); null when none is set. */
  code: string | null;
  startsOn: string | null; targetOn: string | null;
  /** The forecast finish from the schedule; null when nothing is left to do. */
  forecastOn: string | null;
  /** Calendar days the forecast is past the target (negative when early); null when either date is missing. */
  daysLate: number | null;
  because: string;
  milestones: RoadmapMilestone[];
  /** Hours logged on its work in each of the last six weeks, oldest first (Projects' Trend; Overview's forecast card). */
  weeklyHours: number[];
}
export interface RoadmapMilestone {
  id: string; name: string; dueOn: string; state: MilestoneState; reachedOn: string | null; forecastOn: string | null; daysLate: number | null;
  items: number; doneItems: number;
}
export interface Roadmap {
  today: string; from: string; to: string; projects: RoadmapProject[]; lateCount: number; latestTarget: string | null; latestForecast: string | null;
  /** Milestones not yet reached, soonest first, across every project shown. */
  upcoming: (RoadmapMilestone & { projectId: string; projectName: string })[];
  /** Milestones missed or forecast past their date. */
  behindCount: number;
}

const DAY = 86_400_000;
const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
const max = (xs: (string | null)[]): string | null => xs.reduce<string | null>((m, x) => (x && (!m || x > m) ? x : m), null);
const min = (xs: (string | null)[]): string | null => xs.reduce<string | null>((m, x) => (x && (!m || x < m) ? x : m), null);

export class DeskRoadmap {
  private readonly projects: DeskProjects;
  private readonly schedule: DeskSchedule;
  private readonly milestones: DeskMilestones;
  constructor(pool: SqlPool, orgId: string, private readonly now: () => Date = () => new Date()) {
    this.projects = new DeskProjects(pool, orgId, now);
    this.schedule = new DeskSchedule(pool, orgId, now);
    this.milestones = new DeskMilestones(pool, orgId, now);
  }

  async get(by: DeskUser): Promise<Roadmap> {
    if (by.kind !== "staff" || !can(by, "plan:view")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't see the roadmap.");
    const today = localDay(this.now());
    const list = [...(await this.projects.list(by, { status: "active" })), ...(await this.projects.list(by, { status: "planned" }))];
    const rows: RoadmapProject[] = [];
    const schedules = new Map<string, ProjectSchedule>();
    for (const p of list) schedules.set(p.id, await this.schedule.get(p.id, by));
    const ms = await this.milestones.forProjects(by, list.map((p) => p.id), schedules);
    for (const p of list) {
      const s = schedules.get(p.id)!;
      const forecastOn = s.releaseOn;
      const end = forecastOn ?? p.targetOn;
      rows.push({
        id: p.id, name: p.name, code: p.code, status: p.status, health: p.health, ownerName: p.ownerName, companyName: p.companyName,
        startsOn: p.startsOn, targetOn: p.targetOn, forecastOn, weeklyHours: p.weeklyHours,
        daysLate: forecastOn && p.targetOn ? days(p.targetOn, forecastOn) : null,
        because: forecastOn ? s.because : end ? "No open work to schedule." : "No dates and no open work yet.",
        milestones: ms.filter((m) => m.projectId === p.id).map((m) => ({
          id: m.id, name: m.name, dueOn: m.dueOn, state: m.state, reachedOn: m.reachedOn, forecastOn: m.forecastOn, daysLate: m.daysLate,
          items: m.items.length, doneItems: m.doneItems,
        })),
      });
    }
    rows.sort((a, b) => (a.startsOn ?? "9999").localeCompare(b.startsOn ?? "9999") || (a.targetOn ?? "9999").localeCompare(b.targetOn ?? "9999") || a.name.localeCompare(b.name));
    const dates = rows.flatMap((r) => [r.startsOn, r.targetOn, r.forecastOn, ...r.milestones.flatMap((m) => [m.dueOn, m.forecastOn])]);
    const upcoming = rows.flatMap((r) => r.milestones.filter((m) => m.state !== "reached").map((m) => ({ ...m, projectId: r.id, projectName: r.name })))
      .sort((a, b) => a.dueOn.localeCompare(b.dueOn) || a.name.localeCompare(b.name));
    return {
      today, from: min([today, ...dates])!, to: max([today, ...dates])!, projects: rows,
      lateCount: rows.filter((r) => r.daysLate !== null && r.daysLate > 0).length,
      latestTarget: max(rows.map((r) => r.targetOn)), latestForecast: max(rows.map((r) => r.forecastOn)),
      upcoming, behindCount: upcoming.filter((m) => m.state === "late" || m.state === "missed").length,
    };
  }
}
