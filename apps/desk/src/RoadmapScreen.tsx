// Roadmap (B4 slice 12) as the canvas draws it: one row per active or planned
// project ("M2 Documents and payments"), a bar from its start to the finish
// the Schedule forecasts, month lines, and the last target and last forecast
// as lines across every row. Each project keeps its own target tick and its
// milestone dots (decisions 17 and 37); "Milestones ahead" stays below the
// mock's content (decision 46). The idea what-if is left out (Dec 10).

import { useEffect, useState } from "react";
import { ApiError, roadmap, type Roadmap } from "./api";
import { useGo } from "./go";
import { Icon } from "./icons";
import { Card, PageHead } from "./kit";
import { MILESTONE_STATE, MilestoneBadge, milestoneWhen } from "./Milestones";
import { Suggestions } from "./Suggestions";

const DAY = 86_400_000;
const t = (d: string) => Date.parse(`${d}T00:00:00Z`);
const short = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
const md = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });

function months(from: number, to: number): { label: string; at: number }[] {
  const out: { label: string; at: number }[] = [];
  const d = new Date(from); d.setUTCDate(1);
  if (d.getTime() < from) d.setUTCMonth(d.getUTCMonth() + 1);
  for (; d.getTime() <= to && out.length < 60; d.setUTCMonth(d.getUTCMonth() + 1)) {
    out.push({ label: d.toLocaleDateString([], { month: "short", timeZone: "UTC", ...(d.getUTCMonth() === 0 ? { year: "numeric" as const } : {}) }), at: d.getTime() });
  }
  return out;
}

/** "Forecast from the schedule, shown against the Jun 30, 2027 target": the last target among the projects shown. */
export function roadmapSubtitle(latestTarget: string | null): string {
  return latestTarget ? `Forecast from the schedule, shown against the ${short(latestTarget)} target` : "Forecast from the schedule";
}

export function RoadmapScreen() {
  const go = useGo();
  const [r, setR] = useState<Roadmap | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { roadmap.get().then(setR, (e) => setError(e instanceof ApiError ? e.message : "Can't reach the server. Try again.")); }, []);
  if (error) return <p role="alert" className="error">{error}</p>;
  if (!r) return <p className="muted">Loading…</p>;

  const start = t(r.from) - 7 * DAY, end = t(r.to) + 21 * DAY, span = end - start;
  const at = (ms: number) => `${(((ms - start) / span) * 100).toFixed(2)}%`;
  const pos = (d: string) => at(t(d));
  const ms = months(start, end);
  const late = !!(r.latestTarget && r.latestForecast && r.latestForecast > r.latestTarget);

  return (
    <>
      <PageHead title="Roadmap" subtitle={roadmapSubtitle(r.latestTarget)}
        actions={go && <button type="button" className="secondary" onClick={() => go("updates")}><Icon name="mail" size={16} />Share</button>} />
      {r.projects.length === 0 ? <Card><p className="muted" style={{ margin: 0 }}>No active or planned projects.</p></Card> : (
        <Card className="rm-card">
          <div className="table-scroll rm-scroll">
            <div className="rm-chart" role="img" aria-label={`Roadmap of ${r.projects.length} projects${r.latestForecast ? `, last forecast ${short(r.latestForecast)}` : ""}${r.latestTarget ? `, last target ${short(r.latestTarget)}` : ""}`}>
              <div className="rm-overlay" aria-hidden="true">
                {ms.map((m) => <span key={m.at} className="rm-month" style={{ left: at(m.at) }}><span>{m.label}</span></span>)}
                {r.latestTarget && <span className="rm-target" style={{ left: pos(r.latestTarget) }}><b>Target {md(r.latestTarget)}</b></span>}
                {r.latestForecast && <span className={late ? "rm-forecast late" : "rm-forecast"} style={{ left: pos(r.latestForecast) }}><b>Forecast {md(r.latestForecast)}</b></span>}
                <span className="rm-today" style={{ left: pos(r.today) }} title={`Today, ${short(r.today)}`} />
              </div>
              <div className="rm-head" />
              {r.projects.map((p) => {
                const from = p.startsOn ?? r.today, to = p.forecastOn ?? p.targetOn ?? from;
                const lateBy = p.daysLate !== null && p.daysLate > 0;
                const label = p.code ? `${p.code} ${p.name}` : p.name;
                return (
                  <div key={p.id} className="rm-row">
                    <div className="rm-label" title={p.because}>{label}{p.status === "planned" && <span className="rm-planned"> · planned</span>}</div>
                    <div className="rm-lane" title={`${label}: ${p.startsOn ? short(p.startsOn) : "no start"} to ${p.forecastOn ? short(p.forecastOn) : "no forecast"}${p.targetOn ? `, target ${short(p.targetOn)}` : ""}. ${p.because}`}>
                      <span className={`rm-bar ${lateBy ? "late" : p.status === "planned" ? "planned" : ""}`} style={{ left: pos(from), width: `calc(${pos(to)} - ${pos(from)})` }} />
                      {p.targetOn && <span className="rm-tick" style={{ left: pos(p.targetOn) }} aria-label={`Target ${short(p.targetOn)}`} />}
                      {p.milestones.map((m) => (
                        <span key={m.id} className={`mdot ${m.state}`} style={{ left: pos(m.state === "reached" ? m.reachedOn ?? m.dueOn : m.dueOn), top: "50%", marginTop: "-.35rem" }}
                          title={`${m.name}: ${short(m.dueOn)}. ${MILESTONE_STATE[m.state]}. ${milestoneWhen(m)}.`} aria-label={`Milestone ${m.name}, ${MILESTONE_STATE[m.state]}`} />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          <p className="phone-only muted small rm-hint">Swipe sideways to see the whole roadmap.</p>
          <p className="legend muted small rm-legend">
            Bars run from each project's start to the finish the schedule forecasts. Orange: forecast past its target. Light: planned. The small dark tick is each project's own target; the dashed line is the last target and the line beside it the last forecast. Dots: milestones (green on track, amber forecast late, red missed, indigo reached). The dotted line is today.
          </p>
        </Card>
      )}
      <Suggestions screen="roadmap" />
      {r.projects.length > 0 && (
        <p className="muted rm-summary">
          {r.lateCount === 0 ? "Every project is forecast to land by its target."
            : `${r.lateCount} project${r.lateCount === 1 ? " is" : "s are"} forecast past ${r.lateCount === 1 ? "its" : "their"} target.`}
          {r.upcoming.length > 0 && ` ${r.behindCount === 0 ? `All ${r.upcoming.length} open milestone${r.upcoming.length === 1 ? " is" : "s are"} on track.` : `${r.behindCount} of ${r.upcoming.length} open milestones ${r.behindCount === 1 ? "is" : "are"} behind.`}`}
        </p>
      )}
      {r.upcoming.length > 0 && (
        <Card title="Milestones ahead" subtitle="Named, dated goals inside the projects above" className="flush rm-milestones">
          <div className="table-scroll"><table>
            <thead><tr><th>Milestone</th><th>Project</th><th>Date</th><th>State</th><th>Work</th></tr></thead>
            <tbody>
              {r.upcoming.map((m) => (
                <tr key={m.id}>
                  <td><strong>{m.name}</strong><div className="muted small">{milestoneWhen(m)}</div></td>
                  <td>{m.projectName}</td><td>{short(m.dueOn)}</td><td><MilestoneBadge m={m} /></td>
                  <td>{m.items === 0 ? <span className="muted">None</span> : `${m.doneItems} of ${m.items} done`}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </Card>
      )}
    </>
  );
}
