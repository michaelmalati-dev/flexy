// The roadmap: every active and planned project on one timeline, with the finish
// the schedule forecasts against its target date. Worked out on read from Projects
// and Schedule; nothing is stored. Team only.

import { localDay } from "./clock";
import type { SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";
import { DeskProjects, type ProjectHealth, type ProjectStatus } from "./projects";
import { DeskSchedule } from "./schedule";

export interface RoadmapProject {
  id: string; name: string; status: ProjectStatus; health: ProjectHealth; ownerName: string | null; companyName: string | null;
  startsOn: string | null; targetOn: string | null;
  /** The forecast finish from the schedule; null when nothing is left to do. */
  forecastOn: string | null;
  /** Calendar days the forecast is past the target (negative when early); null when either date is missing. */
  daysLate: number | null;
  because: string;
}
export interface Roadmap { today: string; from: string; to: string; projects: RoadmapProject[]; lateCount: number; latestTarget: string | null; latestForecast: string | null }

const DAY = 86_400_000;
const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
const max = (xs: (string | null)[]): string | null => xs.reduce<string | null>((m, x) => (x && (!m || x > m) ? x : m), null);
const min = (xs: (string | null)[]): string | null => xs.reduce<string | null>((m, x) => (x && (!m || x < m) ? x : m), null);

export class DeskRoadmap {
  private readonly projects: DeskProjects;
  private readonly schedule: DeskSchedule;
  constructor(pool: SqlPool, orgId: string, private readonly now: () => Date = () => new Date()) {
    this.projects = new DeskProjects(pool, orgId, now);
    this.schedule = new DeskSchedule(pool, orgId, now);
  }

  async get(by: DeskUser): Promise<Roadmap> {
    if (by.kind !== "staff" || !can(by, "plan:view")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't see the roadmap.");
    const today = localDay(this.now());
    const list = [...(await this.projects.list(by, { status: "active" })), ...(await this.projects.list(by, { status: "planned" }))];
    const rows: RoadmapProject[] = [];
    for (const p of list) {
      const s = await this.schedule.get(p.id, by);
      const forecastOn = s.releaseOn;
      const end = forecastOn ?? p.targetOn;
      rows.push({
        id: p.id, name: p.name, status: p.status, health: p.health, ownerName: p.ownerName, companyName: p.companyName,
        startsOn: p.startsOn, targetOn: p.targetOn, forecastOn,
        daysLate: forecastOn && p.targetOn ? days(p.targetOn, forecastOn) : null,
        because: forecastOn ? s.because : end ? "No open work to schedule." : "No dates and no open work yet.",
      });
    }
    rows.sort((a, b) => (a.startsOn ?? "9999").localeCompare(b.startsOn ?? "9999") || (a.targetOn ?? "9999").localeCompare(b.targetOn ?? "9999") || a.name.localeCompare(b.name));
    const dates = rows.flatMap((r) => [r.startsOn, r.targetOn, r.forecastOn]);
    return {
      today, from: min([today, ...dates])!, to: max([today, ...dates])!, projects: rows,
      lateCount: rows.filter((r) => r.daysLate !== null && r.daysLate > 0).length,
      latestTarget: max(rows.map((r) => r.targetOn)), latestForecast: max(rows.map((r) => r.forecastOn)),
    };
  }
}
