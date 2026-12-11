// The project timeline the canvas draws on "Schedule" (B4 slice 5): one row per
// task with who has it, a week axis with Today, bars labelled with their hours
// (orange on the path that decides the finish, pale for done work), and a last
// "Ready to release" row with the release marked. Dates come from the Schedule
// (decision 13); a what-if shows where the release was before it.

import type { ProjectSchedule, ScheduleTask } from "./api";
import { Avatar } from "./kit";

const DAY = 86_400_000;
const dayNum = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY);
const iso = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
const short = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** What a bar says: its hours, or that it is done or unestimated. */
export function barText(t: ScheduleTask): string {
  if (t.done) return "Done";
  if (t.hours) return `${t.hours} ${t.hours === 1 ? "hour" : "hours"}`;
  return "No estimate";
}

export function ProjectGantt({ s, label = "Schedule chart" }: { s: ProjectSchedule; label?: string }) {
  if (s.tasks.length === 0) return <p className="muted">No work in this project yet.</p>;
  const today = dayNum(s.today);
  const starts = s.tasks.map((t) => dayNum(t.startsOn));
  const ends = s.tasks.map((t) => dayNum(t.finishesOn));
  const release = s.releaseOn ? dayNum(s.releaseOn) : null;
  const before = s.baselineReleaseOn && s.baselineReleaseOn !== s.releaseOn ? dayNum(s.baselineReleaseOn) : null;
  // Weeks start on Sunday, as the canvas's axis does (Nov 29, Dec 6, …).
  const first = Math.min(today, ...starts);
  const from = first - ((new Date(first * DAY).getUTCDay()) % 7);
  const to = Math.max(today, ...ends, release ?? 0, before ?? 0) + 4;
  const span = to - from + 1;
  const pct = (n: number) => ((n - from) / span) * 100;
  const weeks: number[] = [];
  for (let d = from; d <= to; d += 7) weeks.push(d);
  return (
    <div className="gantt-scroll">
      <div className="pgantt" role="img" aria-label={label}>
        <div className="pg-head">
          <span className="pg-label" />
          <div className="pg-axis">
            {weeks.map((w) => <span key={w} style={{ left: `${pct(w)}%` }}>{short(iso(w))}</span>)}
            <span className="pg-today" style={{ left: `${pct(today)}%` }}>Today</span>
          </div>
        </div>
        {s.tasks.map((t) => {
          const a = dayNum(t.startsOn), b = dayNum(t.finishesOn);
          const tone = t.done ? "done" : t.critical ? "critical" : "open";
          // A bar too short for its words has them beside it (the chart is at least 760 px wide, the bars about 600 of it).
          const narrow = ((b - a + 1) / span) * 600 < 64;
          return (
            <div className="pg-row" key={t.id}>
              <span className="pg-label">
                {t.assigneeName ? <Avatar name={t.assigneeName} size={22} /> : <span className="pg-nobody" aria-hidden="true" />}
                <span className="pg-title">{t.title}</span>
              </span>
              <div className="pg-track">
                {weeks.map((w) => <span key={w} className="pg-grid" style={{ left: `${pct(w)}%` }} />)}
                <span className="pg-todayline" style={{ left: `${pct(today)}%` }} />
                <span className={`pg-bar ${tone}`} style={{ left: `${pct(a)}%`, width: `${Math.max(1.2, ((b - a + 1) / span) * 100)}%` }}>{narrow ? "" : barText(t)}</span>
                {narrow && <span className="pg-bar-out" style={{ left: `calc(${pct(b + 1)}% + 6px)` }}>{barText(t)}</span>}
              </div>
            </div>
          );
        })}
        <div className="pg-row pg-release">
          <span className="pg-label"><span className="pg-check" aria-hidden="true">✓</span><strong>Ready to release</strong></span>
          <div className="pg-track">
            {weeks.map((w) => <span key={w} className="pg-grid" style={{ left: `${pct(w)}%` }} />)}
            <span className="pg-todayline" style={{ left: `${pct(today)}%` }} />
            {before !== null && <span className="pg-diamond was" style={{ left: `${pct(before)}%` }} title={`Release ${short(iso(before))} before the what-if`} />}
            {before !== null && <span className="pg-rel-label was" style={{ left: `${pct(before)}%` }}>Release {short(iso(before))}</span>}
            {release !== null && <span className="pg-diamond" style={{ left: `${pct(release)}%` }} />}
            {release !== null && <span className="pg-rel-label" style={{ left: `${pct(release)}%` }}>Release {short(s.releaseOn!)}</span>}
          </div>
        </div>
      </div>
    </div>
  );
}
