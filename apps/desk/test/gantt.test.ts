// B4 midpoint QA: the Schedule timeline (ProjectGantt). At 1280 px the last
// week's date label ran past the card and added an 11 px scrollbar; on a phone
// the chart opened on empty grid. Positions now keep a trailing inset clear,
// and the chart opens scrolled to Today with the release in view where it fits.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ProjectSchedule, ScheduleTask } from "../src/api";
import { END_INSET, ProjectGantt, at, scrollTarget } from "../src/ProjectGantt";

const task = (n: number, startsOn: string, finishesOn: string, extra: Partial<ScheduleTask> = {}): ScheduleTask => ({
  id: `t${n}`, number: n, title: `Task ${n}`, status: "todo", assigneeName: "Sam Moss", hours: 16, dependsOn: [],
  done: false, estimated: true, days: 2, startsOn, finishesOn, slackDays: 0, critical: true, ...extra,
});

// Weeks start on Sunday: Dec 6, 13, 20, 27. The release on Dec 23 plus the 4 days
// after it ends the track on Dec 27, so the last week line sits at the very end.
const atEnd: ProjectSchedule = {
  projectId: "p", projectName: "Documents and payments", today: "2026-12-11", startsOn: "2026-12-07", targetOn: "2027-01-15",
  tasks: [task(1, "2026-12-11", "2026-12-15"), task(2, "2026-12-16", "2026-12-23")],
  releaseOn: "2026-12-23", baselineReleaseOn: null, shiftDays: 0, because: "",
};

describe("the Schedule timeline (B4 midpoint QA)", () => {
  it("keeps a trailing inset wide enough for a date label on every position", () => {
    expect(END_INSET).toBeGreaterThanOrEqual(48); // "Dec 27" at 12 px is about 40 px, drawn 2 px right of its line
    expect(at(0)).toBe(`calc((100% - ${END_INSET}px) * 0)`);
    expect(at(1)).toBe(`calc((100% - ${END_INSET}px) * 1)`);
  });

  it("puts the last week's label, at the very end of the track, inside the inset", () => {
    const html = renderToStaticMarkup(createElement(ProjectGantt, { s: atEnd }));
    expect(html).toContain(">Dec 27<");
    // Every left position is a share of the track less the inset, and no share is past the end.
    const lefts = [...html.matchAll(/left:\s*([^;"]+)/g)].map((m) => m[1]!.trim());
    expect(lefts.length).toBeGreaterThan(10);
    for (const l of lefts) {
      const m = /^calc\(\(100% - (\d+)px\) \* ([\d.]+)\)/.exec(l);
      expect(m, l).not.toBeNull();
      expect(Number(m![1])).toBe(END_INSET);
      expect(Number(m![2])).toBeLessThanOrEqual(1);
    }
    expect(html).not.toMatch(/left:\s*[\d.]+%/); // the old bare percentages ran to the card's edge
  });

  it("marks where a phone should open: Today, or the first unfinished bar if it starts earlier, and the release", () => {
    const html = renderToStaticMarkup(createElement(ProjectGantt, { s: atEnd }));
    // Dec 6 to Dec 27 is 22 days; Today (Dec 11) is day 5, the release (Dec 23) day 17.
    expect(html).toContain(`data-start-here="${(5 / 22).toFixed(5)}"`);
    expect(html).toContain(`data-release="${(17 / 22).toFixed(5)}"`);
    const earlier = renderToStaticMarkup(createElement(ProjectGantt, { s: { ...atEnd, tasks: [task(3, "2026-12-08", "2026-12-12"), ...atEnd.tasks] } }));
    expect(earlier).toContain(`data-start-here="${(2 / 22).toFixed(5)}"`);
    // Finished work doesn't pull the start back.
    const done = renderToStaticMarkup(createElement(ProjectGantt, { s: { ...atEnd, tasks: [task(3, "2026-12-07", "2026-12-08", { done: true }), ...atEnd.tasks] } }));
    expect(done).toContain(`data-start-here="${(5 / 22).toFixed(5)}"`);
  });

  it("scrolls to the start, then on until the release shows, but never past the start", () => {
    // A 388 px track (332 px of it in use) and 205 px of it on screen beside the names.
    expect(scrollTarget(0.25, 388, 205, null)).toBe(Math.round(332 * 0.25 - 20));
    // The release fits once moved on: it ends 14 px inside the right edge.
    expect(scrollTarget(0.25, 388, 205, 0.8)).toBe(Math.round(332 * 0.8 + 14 - 205));
    // It doesn't fit: Today stays 4 px in, and the release is left for a swipe.
    expect(scrollTarget(0.1, 388, 205, 0.95)).toBe(Math.round(332 * 0.1 - 4));
    // Already in view: no extra scroll. Never negative.
    expect(scrollTarget(0.25, 388, 205, 0.5)).toBe(Math.round(332 * 0.25 - 20));
    expect(scrollTarget(0, 388, 205, null)).toBe(0);
  });
});
