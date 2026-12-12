// The Schedule (decision 13) as the canvas draws it (B4 slice 5): a project's
// timeline with who has each task, the orange path, the release, the one-click
// what-if and its result. The build's estimates and "waits for" table, the
// only place to change them, stays below (decision 46).

import { useCallback, useEffect, useState } from "react";
import { ApiError, projects, schedule, type Me, type Project, type ProjectSchedule, type ScheduleTask } from "./api";
import { useGo } from "./go";
import { Icon } from "./icons";
import { PageHead } from "./kit";
import { ProjectGantt } from "./ProjectGantt";
import { ProjectTabs } from "./ProjectsScreen";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });

export function ScheduleScreen({ me, openFirst = null }: { me: Me; openFirst?: string | null }) {
  const canEdit = me.can.includes("plan:edit");
  const go = useGo();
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
  const num = (id: string) => s?.tasks.find((t) => t.id === id);
  const name = list.find((p) => p.id === pid)?.name ?? "";
  // The canvas's one-click what-if: the first task on the orange path slipping three working days.
  const lead = open.find((t) => t.critical);
  const slipped = slip ? num(slip.itemId) : undefined;
  return (
    <>
      <PageHead crumb={<button className="link" onClick={() => go?.("projects")}>Projects</button>}
        title={`Schedule for ${name}`} subtitle="Orange tasks decide the finish date"
        actions={<>
          <label className="pick-project"><span className="sr">Project</span>
            <select aria-label="Project" value={pid} onChange={(e) => { setPid(e.target.value); setSlip(null); setS(null); }}>
              {list.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {slip ? <button className="secondary" onClick={() => setSlip(null)}><Icon name="undo" size={16} />Undo the what-if</button>
            : lead && <button className="secondary named" onClick={() => setSlip({ itemId: lead.id, days: 3 })}><Icon name="sparkle" size={16} />What if {lead.title} slips 3 days?</button>}
          <button className="secondary" onClick={() => go?.("updates")}><Icon name="mail" size={16} />Share</button>
        </>} />
      <ProjectTabs current="schedule" onPick={(t) => { if (t !== "schedule") go?.("projects", `${pid}:${t}`); }} />
      {error && <p role="alert" className="error">{error}</p>}
      {s && (
        <>
          <div className="kit-card"><ProjectGantt s={s} /></div>
          {slip && slipped && s.baselineReleaseOn && s.releaseOn ? (
            <section className="suggestion whatif-card" aria-label="What-if">
              <b className="suggestion-title">{s.shiftDays > 0 ? `A ${slip.days}-day slip moves the release to ${dayLabel(s.releaseOn)}` : `A ${slip.days}-day slip on ${slipped.title} doesn't move the release`}</b>
              <p className="suggestion-body" style={{ margin: 0 }}>{s.shiftDays > 0
                ? `Only the orange tasks and the release move: ${dayLabel(s.baselineReleaseOn)} becomes ${dayLabel(s.releaseOn)}, ${s.shiftDays} working day${s.shiftDays === 1 ? "" : "s"} later.`
                : "It uses up spare time, so the finish stays where it was."}</p>
              <p className="suggestion-because"><b>Because</b> each task starts the day the one before it ends. A what-if is only a look; nothing is saved.</p>
              <div className="suggestion-actions"><button className="secondary" onClick={() => setSlip(null)}>Undo the what-if</button></div>
            </section>
          ) : <p className="muted small" style={{ margin: "12px 0" }}><b>Why this date:</b> {s.because}</p>}
          <div style={{ marginTop: 16 }}><Suggestions screen="schedule" q={{ project: s.projectId }} /></div>

          <section className="build-only stack" aria-labelledby="est-h">
            <h2 id="est-h">Estimates and what waits for what</h2>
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
            <div className="table-scroll"><table>
              <thead><tr><th>Work</th><th>Estimate (hours)</th><th>Waits for</th><th>Starts</th><th>Finishes</th><th>Spare days</th></tr></thead>
              <tbody>
                {s.tasks.map((t) => <Row key={t.id} t={t} s={s} canEdit={canEdit} run={run} />)}
              </tbody>
            </table></div>
            <p className="muted small">Dates count working days (Monday to Friday, 8 hours a day) and ignore who is busy; the Workload screen covers that. Work with no estimate counts as one day.</p>
          </section>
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
