import { useEffect, useState } from "react";
import { ApiError, roadmap, type Roadmap } from "./api";
import { MILESTONE_STATE, MilestoneBadge, milestoneWhen } from "./Milestones";
import { Suggestions } from "./Suggestions";

const DAY = 86_400_000;
const t = (d: string) => Date.parse(`${d}T00:00:00Z`);
const short = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });

function months(from: string, to: string): { label: string; at: number }[] {
  const out: { label: string; at: number }[] = [];
  const d = new Date(t(from)); d.setUTCDate(1);
  for (; d.getTime() <= t(to) + 31 * DAY && out.length < 60; d.setUTCMonth(d.getUTCMonth() + 1)) {
    out.push({ label: d.toLocaleDateString([], { month: "short", timeZone: "UTC", ...(d.getUTCMonth() === 0 ? { year: "numeric" as const } : {}) }), at: d.getTime() });
  }
  return out;
}

export function RoadmapScreen() {
  const [r, setR] = useState<Roadmap | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { roadmap.get().then(setR, (e) => setError(e instanceof ApiError ? e.message : "Can't reach the server. Try again.")); }, []);
  if (error) return <p role="alert" className="error">{error}</p>;
  if (!r) return <p className="muted">Loading…</p>;

  const start = t(r.from) - 7 * DAY, end = t(r.to) + 21 * DAY, span = end - start;
  const pos = (d: string) => `${(((t(d) - start) / span) * 100).toFixed(2)}%`;
  const ms = months(r.from, r.to).filter((m) => m.at >= start && m.at <= end);
  const late = r.latestTarget && r.latestForecast && r.latestForecast > r.latestTarget;

  return (
    <>
      <h1>Roadmap</h1>
      <p className="muted">Each bar runs from a project's start to the finish the schedule forecasts. The diamond is the target date; the dots are milestones.</p>
      <div className="panel">
        {r.projects.length === 0 ? <p className="muted">No active or planned projects.</p> : (
          <p style={{ margin: 0 }}>
            {r.lateCount === 0 ? <strong>Every project is forecast to land by its target.</strong>
              : <strong>{r.lateCount} project{r.lateCount === 1 ? " is" : "s are"} forecast past {r.lateCount === 1 ? "its" : "their"} target.</strong>}
            {late && <span className="muted"> The last forecast finish is {short(r.latestForecast!)}, against a last target of {short(r.latestTarget!)}.</span>}
            {r.upcoming.length > 0 && <span className="muted"> {r.behindCount === 0 ? `All ${r.upcoming.length} open milestone${r.upcoming.length === 1 ? " is" : "s are"} on track.` : `${r.behindCount} of ${r.upcoming.length} open milestones ${r.behindCount === 1 ? "is" : "are"} behind.`}</span>}
          </p>
        )}
      </div>
      <Suggestions screen="roadmap" />
      {r.projects.length > 0 && (
        <div className="panel" style={{ overflowX: "auto" }}>
          <div style={{ display: "grid", gridTemplateColumns: "12rem 1fr", gap: ".25rem .75rem", minWidth: "40rem" }}>
            <div />
            <div style={{ position: "relative", height: "1.4rem", borderBottom: "1px solid #e5e7eb" }}>
              {ms.map((m) => <span key={m.at} className="muted small" style={{ position: "absolute", left: `${(((m.at - start) / span) * 100).toFixed(2)}%`, borderLeft: "1px solid #e5e7eb", paddingLeft: ".2rem" }}>{m.label}</span>)}
            </div>
            {r.projects.map((p) => {
              const from = p.startsOn ?? r.today, to = p.forecastOn ?? p.targetOn ?? from;
              const lateBy = p.daysLate !== null && p.daysLate > 0;
              return (
                <div key={p.id} style={{ display: "contents" }}>
                  <div>
                    <strong>{p.name}</strong> {p.status === "planned" && <span className="badge">Planned</span>}
                    <div className="muted small">{p.because}</div>
                  </div>
                  <div style={{ position: "relative", height: "2.2rem", alignSelf: "center" }} title={`${p.name}: ${p.startsOn ? short(p.startsOn) : "no start"} to ${p.forecastOn ? short(p.forecastOn) : "no forecast"}`}>
                    <span style={{ position: "absolute", left: pos(r.today), top: 0, bottom: 0, borderLeft: "2px dashed #a5b4fc" }} />
                    <span style={{ position: "absolute", left: pos(from), width: `calc(${pos(to)} - ${pos(from)})`, minWidth: "6px", top: ".55rem", height: "1rem", borderRadius: "4px", background: lateBy ? "#f59e0b" : p.status === "planned" ? "#c7d2fe" : "#4f46e5" }} />
                    {p.milestones.map((m) => (
                      <span key={m.id} className={`mdot ${m.state}`} style={{ left: pos(m.state === "reached" ? m.reachedOn ?? m.dueOn : m.dueOn), top: ".7rem" }}
                        title={`${m.name}: ${short(m.dueOn)}. ${MILESTONE_STATE[m.state]}. ${milestoneWhen(m)}.`} aria-label={`Milestone ${m.name}, ${MILESTONE_STATE[m.state]}`} />
                    ))}
                    {p.targetOn && <span style={{ position: "absolute", left: pos(p.targetOn), top: ".35rem", width: ".8rem", height: ".8rem", marginLeft: "-.4rem", background: "#111827", transform: "rotate(45deg)" }} title={`Target ${short(p.targetOn)}`} />}
                    <span className="muted small" style={{ position: "absolute", left: pos(to), top: "1.5rem", whiteSpace: "nowrap" }}>
                      {p.forecastOn ? `${short(p.forecastOn)}${p.daysLate === null ? "" : lateBy ? `, ${p.daysLate} days late` : ", on time"}` : "no forecast"}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
          <p className="legend muted small">Dashed line: today. Orange: forecast past the target. Light: planned. Dots: milestones (green on track, amber forecast late, red missed, indigo reached).</p>
        </div>
      )}
      {r.upcoming.length > 0 && (
        <>
          <h2>Milestones ahead</h2>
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
        </>
      )}
    </>
  );
}
