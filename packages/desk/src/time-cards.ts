// Suggestion cards on the time screens (B3, B4 slice 1).
//
// Card 6, "A project has used most of its hours": an active project with an
// hours budget that has used at least 70% of it, while less of its work is
// done than its hours used. Worked out on read from the project's hours used,
// its budget and its progress (decision 12); nothing is stored. The card says
// "at this pace", never a percent sure (B3 rule 3).

import { fingerprintOf, type CardBase } from "./cards";
import type { Project } from "./projects";

/** A card shows once a project has used this share of its budget. */
export const PROJECT_HOURS_SHARE = 70;

export interface ProjectHoursCard extends CardBase {
  kind: "project-hours";
  projectId: string;
  projectName: string;
  /** Hours used as a whole percent of the budget. */
  usedPct: number;
  hoursUsed: number;
  budgetHours: number;
  /** Work done, as a whole percent (decision 12). */
  progress: number;
  /** Hours the whole project needs at the pace so far; null while nothing is done. */
  projectedHours: number | null;
}

export function projectHoursCards(projects: readonly Project[]): ProjectHoursCard[] {
  const out: ProjectHoursCard[] = [];
  for (const p of projects) {
    if (p.status !== "active" || !p.budgetHours || p.budgetHours <= 0) continue;
    const usedPct = Math.round((p.hoursUsed / p.budgetHours) * 100);
    if (usedPct < PROJECT_HOURS_SHARE || usedPct <= p.progress) continue;
    const projectedHours = p.progress > 0 ? Math.round((p.hoursUsed * 100) / p.progress) : null;
    out.push({
      kind: "project-hours", key: `project-hours:${p.id}`,
      // The card comes back once any of these move: a whole percent more used, a new budget, more work done.
      fingerprint: fingerprintOf({ project: p.id, usedPct, budget: p.budgetHours, progress: p.progress }),
      projectId: p.id, projectName: p.name, usedPct, hoursUsed: p.hoursUsed, budgetHours: p.budgetHours, progress: p.progress, projectedHours,
    });
  }
  return out.sort((a, b) => b.usedPct - a.usedPct || a.projectName.localeCompare(b.projectName));
}
