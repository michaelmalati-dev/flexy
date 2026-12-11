// The project timeline the canvas draws on "Schedule" (B4 slice 5): one row per
// task with who has it, a week axis with Today, bars labelled with their hours
// (orange on the path that decides the finish, pale for done work), and a last
// "Ready to release" row with the release marked. Dates come from the Schedule
// (decision 13); a what-if shows where the release was before it.
//
// Every position keeps a trailing inset (END_INSET) clear, so the last week's
// date label stays inside the card instead of adding a sideways scrollbar. On a
// phone the names stay pinned at the left and the chart opens scrolled to Today
// (or the first bar), with a hint that it scrolls sideways (B4 midpoint QA).

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ProjectSchedule, ScheduleTask } from "./api";
import { Avatar } from "./kit";

/** Room kept clear at the end of the track, wide enough for a date label such as "Dec 27". */
export const END_INSET = 56;
/** Where a fraction of the track lands, leaving END_INSET clear at the end. */
export const at = (f: number) => `calc((100% - ${END_INSET}px) * ${+f.toFixed(5)})`;
/**
 * How far to scroll so a spot on the track (a fraction) sits just right of the
 * pinned names, moved on, where there is room, until the release (also a
 * fraction) shows too. `visible` is the width of track the screen shows.
 */
export function scrollTarget(start: number, trackWidth: number, visible = Infinity, release: number | null = null, lead = 20): number {
  const px = (f: number) => (trackWidth - END_INSET) * f;
  let left = px(start) - lead;
  // Never past the start itself (Today or the first bar stays in view).
  if (release !== null && px(release) + 14 > left + visible) left = Math.min(px(release) + 14 - visible, px(start) - 4);
  return Math.max(0, Math.round(left));
}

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
  const scroller = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  // The bars' room in pixels, measured, so a bar too short for its words puts them beside it (600 until measured).
  const [trackPx, setTrackPx] = useState(600);
  const empty = s.tasks.length === 0;
  // Open where the work is: Today, or the first unfinished bar if it starts earlier.
  const key = `${s.today}|${s.tasks.map((t) => `${t.id}:${t.startsOn}`).join(",")}`;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || empty || el.scrollWidth <= el.clientWidth) return;
    const track = el.querySelector<HTMLElement>(".pg-track");
    const spot = el.querySelector<HTMLElement>("[data-start-here]");
    if (!track || !spot) return;
    const rel = spot.dataset.release ? Number(spot.dataset.release) : null;
    el.scrollLeft = scrollTarget(Number(spot.dataset.startHere), track.clientWidth, el.clientWidth - (track.getBoundingClientRect().left - track.parentElement!.getBoundingClientRect().left), rel);
  }, [key]);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const check = () => {
      setOverflows(el.scrollWidth > el.clientWidth + 1);
      const track = el.querySelector<HTMLElement>(".pg-track");
      if (track && track.clientWidth > END_INSET) setTrackPx(track.clientWidth - END_INSET);
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [key]);
  if (empty) return <p className="muted">No work in this project yet.</p>;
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
  const frac = (n: number) => (n - from) / span;
  const pos = (n: number) => at(frac(n));
  const weeks: number[] = [];
  for (let d = from; d <= to; d += 7) weeks.push(d);
  const firstOpen = Math.min(...s.tasks.filter((t) => !t.done).map((t) => dayNum(t.startsOn)));
  const startHere = Math.max(from, Math.min(today, Number.isFinite(firstOpen) ? firstOpen : today));
  return (
    <>
    <div className="gantt-scroll" ref={scroller}>
      <div className="pgantt" role="img" aria-label={label}>
        <span className="pg-start" data-start-here={frac(startHere).toFixed(5)} data-release={release === null ? undefined : frac(release).toFixed(5)} hidden />
        <div className="pg-head">
          <span className="pg-label" />
          <div className="pg-axis">
            {weeks.map((w) => <span key={w} style={{ left: pos(w) }}>{short(iso(w))}</span>)}
            <span className="pg-today" style={{ left: pos(today) }}>Today</span>
          </div>
        </div>
        {s.tasks.map((t) => {
          const a = dayNum(t.startsOn), b = dayNum(t.finishesOn);
          const tone = t.done ? "done" : t.critical ? "critical" : "open";
          // A bar too short for its words has them beside it.
          const narrow = ((b - a + 1) / span) * trackPx < 64;
          return (
            <div className="pg-row" key={t.id}>
              <span className="pg-label">
                {t.assigneeName ? <Avatar name={t.assigneeName} size={22} /> : <span className="pg-nobody" aria-hidden="true" />}
                <span className="pg-title">{t.title}</span>
              </span>
              <div className="pg-track">
                {weeks.map((w) => <span key={w} className="pg-grid" style={{ left: pos(w) }} />)}
                <span className="pg-todayline" style={{ left: pos(today) }} />
                <span className={`pg-bar ${tone}`} style={{ left: pos(a), width: at(Math.max(0.012, (b - a + 1) / span)) }}>{narrow ? "" : barText(t)}</span>
                {narrow && <span className="pg-bar-out" style={{ left: `calc(${pos(b + 1)} + 6px)` }}>{barText(t)}</span>}
              </div>
            </div>
          );
        })}
        <div className="pg-row pg-release">
          <span className="pg-label"><span className="pg-check" aria-hidden="true">✓</span><strong>Ready to release</strong></span>
          <div className="pg-track">
            {weeks.map((w) => <span key={w} className="pg-grid" style={{ left: pos(w) }} />)}
            <span className="pg-todayline" style={{ left: pos(today) }} />
            {before !== null && <span className="pg-diamond was" style={{ left: pos(before) }} title={`Release ${short(iso(before))} before the what-if`} />}
            {before !== null && <span className="pg-rel-label was" style={{ left: pos(before) }}>Release {short(iso(before))}</span>}
            {release !== null && <span className="pg-diamond" style={{ left: pos(release) }} />}
            {release !== null && <span className="pg-rel-label" style={{ left: pos(release) }}>Release {short(s.releaseOn!)}</span>}
          </div>
        </div>
      </div>
    </div>
    {overflows && <p className="gantt-hint" data-testid="gantt-hint"><span aria-hidden="true">↔</span> Swipe sideways to see the whole timeline.</p>}
    </>
  );
}
