import { useCallback, useEffect, useState } from "react";
import { ApiError, projects, schedule, type Me, type Project, type ProjectSchedule, type ScheduleTask } from "./api";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
const dayNum = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

function Gantt({ s }: { s: ProjectSchedule }) {
  const open = s.tasks.filter((t) => !t.done);
  if (open.length === 0) return <p className="muted">Everything in this project is done.</p>;
  const from = Math.min(dayNum(s.today), ...open.map((t) => dayNum(t.startsOn)));
  const to = Math.max(...open.map((t) => dayNum(t.finishesOn))) + 2;
  const span = to - from + 1;
  const pct = (iso: string) => ((dayNum(iso) - from) / span) * 100;
  const ticks: string[] = [];
  for (let d = from; d <= to; d += Math.max(1, Math.ceil(span / 8))) ticks.push(new Date(d * 86_400_000).toISOString().slice(0, 10));
  return (
    <div className="gantt-scroll">
      <div className="gantt" role="img" aria-label="Schedule chart">
        <div className="gantt-axis">
          {ticks.map((t) => <span key={t} style={{ left: `${pct(t)}%` }}>{dayLabel(t)}</span>)}
          <span className="today" style={{ left: `${pct(s.today)}%` }}>Today</span>
        </div>
        {open.map((t) => (
          <div className="gantt-row" key={t.id}>
            <span className="gantt-label">TD-{t.number} {t.title}</span>
            <div className="gantt-track">
              <span className="todayline" style={{ left: `${pct(s.today)}%` }} />
              <span className={t.critical ? "bar critical" : "bar"} style={{ left: `${pct(t.startsOn)}%`, width: `${((dayNum(t.finishesOn) - dayNum(t.startsOn) + 1) / span) * 100}%` }}>
                {t.days} day{t.days === 1 ? "" : "s"}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ScheduleScreen({ me, openFirst = null }: { me: Me; openFirst?: string | null }) {
  const canEdit = me.can.includes("plan:edit");
  const [list, setList] = useState<Project[] | null>(null);
  const [pid, setPid] = useState("");
  const [s, setS] = useState<ProjectSchedule | null>(null);
  const [error, setError] = useState("");
  const [slipItem, setSlipItem] = useState("");
  const [slipDays, setSlipDays] = useState("3");
  const [slip, setSlip] = useState<{ itemId: string; days: number } | null>(null);

  useEffect(() => {
    projects.list().then((all) => {
      const live = all.filter((p) => p.status !== "done");
      setList(live);
      const first = live.find((p) => p.id === openFirst) ?? live[0];
      if (first) setPid(first.id);
    }, (e) => { setError(message(e)); setList([]); });
  }, []);

  const load = useCallback(async () => {
    if (!pid) return;
    try { setS(await schedule.get(pid, slip ?? undefined)); setError(""); } catch (e) { setError(message(e)); }
  }, [pid, slip]);
  useEffect(() => { void load(); }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setError("");
    try { await fn(); await load(); } catch (e) { setError(message(e)); }
  }

  if (list === null) return <p className="muted">Loading…</p>;
  if (list.length === 0) return <><h1>Schedule</h1>{error && <p role="alert" className="error">{error}</p>}<p className="muted">No open projects. Create one in Projects first.</p></>;

  const open = s?.tasks.filter((t) => !t.done) ?? [];
  const num = (id: string) => s?.tasks.find((t) => t.id === id)?.number;
  return (
    <>
      <div className="row"><h1 style={{ margin: 0 }}>Schedule</h1><span className="grow" />
        <label className="pick-project">Project
          <select value={pid} onChange={(e) => { setPid(e.target.value); setSlip(null); setS(null); }}>
            {list.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {s && (
        <>
          <p className="muted">
            {s.releaseOn ? <>Finish: <b>{dayLabel(s.releaseOn)}</b>{s.targetOn ? <> · target {dayLabel(s.targetOn)}{s.releaseOn > s.targetOn ? <span className="late"> (after the target)</span> : ""}</> : null}.</> : "Nothing left to do."}
            {" "}Orange work decides the finish date.
          </p>
          <div className="panel"><Gantt s={s} /></div>
          <Suggestions screen="schedule" q={{ project: s.projectId }} />
          <div className={`panel why ${slip ? "whatif" : ""}`}>
            {slip && s.baselineReleaseOn && s.releaseOn ? (
              <p><b>A {slip.days}-day slip on TD-{num(slip.itemId)} {s.shiftDays > 0 ? `moves the finish from ${dayLabel(s.baselineReleaseOn)} to ${dayLabel(s.releaseOn)}` : "doesn't move the finish"}.</b>{" "}
                {s.shiftDays > 0 ? `That is ${s.shiftDays} working day${s.shiftDays === 1 ? "" : "s"} later.` : "It uses up spare time."}{" "}
                <button className="link" onClick={() => setSlip(null)}>Undo the what-if</button></p>
            ) : <p><b>Why this date:</b> {s.because}</p>}
            <div className="toolbar">
              <label>What if
                <select value={slipItem} onChange={(e) => setSlipItem(e.target.value)}>
                  <option value="">Choose work…</option>
                  {open.map((t) => <option key={t.id} value={t.id}>TD-{t.number} {t.title}</option>)}
                </select>
              </label>
              <label>slips (working days)<input type="number" min={1} max={365} value={slipDays} onChange={(e) => setSlipDays(e.target.value)} style={{ width: "5rem" }} /></label>
              <button className="secondary" disabled={!slipItem || !Number(slipDays)} onClick={() => setSlip({ itemId: slipItem, days: Number(slipDays) })}>Try the what-if</button>
            </div>
            <p className="muted small">A what-if is only a look. Nothing is saved.</p>
          </div>
          <h2>Estimates and what waits for what</h2>
          <div className="table-scroll"><table>
            <thead><tr><th>Work</th><th>Estimate (hours)</th><th>Waits for</th><th>Starts</th><th>Finishes</th><th>Spare days</th></tr></thead>
            <tbody>
              {s.tasks.map((t) => <Row key={t.id} t={t} s={s} canEdit={canEdit} run={run} />)}
            </tbody>
          </table></div>
          <p className="muted small">Dates count working days (Monday to Friday, 8 hours a day) and ignore who is busy; the Workload screen covers that. Work with no estimate counts as one day.</p>
        </>
      )}
    </>
  );
}

function Row({ t, s, canEdit, run }: { t: ScheduleTask; s: ProjectSchedule; canEdit: boolean; run: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [hours, setHours] = useState(t.hours ? String(t.hours) : "");
  useEffect(() => { setHours(t.hours ? String(t.hours) : ""); }, [t.hours]);
  const others = s.tasks.filter((o) => o.id !== t.id && !t.dependsOn.includes(o.id));
  return (
    <tr className={t.done ? "muted" : ""}>
      <td><span className="muted">TD-{t.number}</span> {t.title}{t.done && " (done)"}</td>
      <td>
        {canEdit && !t.done
          ? <input type="number" min={1} max={1000} value={hours} aria-label={`Estimate for TD-${t.number}`} style={{ width: "5rem" }}
              onChange={(e) => setHours(e.target.value)}
              onBlur={() => { if ((hours ? Number(hours) : null) !== t.hours) void run(() => schedule.setEstimate(t.id, hours ? Number(hours) : null)); }} />
          : t.hours ?? "–"}
      </td>
      <td>
        {t.dependsOn.map((d) => {
          const o = s.tasks.find((x) => x.id === d);
          return <span key={d} className="chip">TD-{o?.number}{canEdit && <button className="link" aria-label={`Stop TD-${t.number} waiting for TD-${o?.number}`} onClick={() => run(() => schedule.removeLink(t.id, d))}> ×</button>}</span>;
        })}
        {canEdit && !t.done && others.length > 0 && (
          <select aria-label={`Add what TD-${t.number} waits for`} value="" onChange={(e) => { if (e.target.value) void run(() => schedule.addLink(t.id, e.target.value)); }}>
            <option value="">Add…</option>
            {others.map((o) => <option key={o.id} value={o.id}>TD-{o.number} {o.title}</option>)}
          </select>
        )}
      </td>
      <td>{t.done ? "–" : dayLabel(t.startsOn)}</td><td>{dayLabel(t.finishesOn)}</td>
      <td>{t.done ? "–" : t.critical ? <span className="health late">None</span> : t.slackDays}</td>
    </tr>
  );
}
