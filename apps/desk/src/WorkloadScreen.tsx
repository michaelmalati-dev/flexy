import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, work, workload, type LoadCell, type Me, type Workload, type WorkloadPerson } from "./api";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
const shift = (iso: string, days: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const BAND: Record<string, string> = { off: "Off", under: "Under 70%", ok: "70 to 89%", full: "90 to 100%", over: "Over capacity" };
const free = (c: LoadCell) => Math.max(0, Math.round((c.capacityHours - c.assignedHours) * 10) / 10);

function TimeOffForm({ w, me, canManage, onDone }: { w: Workload; me: Me; canManage: boolean; onDone: () => void }) {
  const [id] = useState(() => crypto.randomUUID());
  const [userId, setUserId] = useState(me.user.id);
  const [startsOn, setStartsOn] = useState("");
  const [endsOn, setEndsOn] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    try { await workload.addTimeOff({ id, userId, startsOn, endsOn: endsOn || startsOn, ...(note ? { note } : {}) }); onDone(); } catch (err) { setError(message(err)); }
  }
  return (
    <form className="inline-form" onSubmit={submit}>
      {canManage && (
        <label>Who
          <select value={userId} onChange={(e) => setUserId(e.target.value)}>{w.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
        </label>
      )}
      <label>First day<input type="date" required value={startsOn} onChange={(e) => setStartsOn(e.target.value)} /></label>
      <label>Last day<input type="date" min={startsOn} value={endsOn} onChange={(e) => setEndsOn(e.target.value)} /></label>
      <label>Note<input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      {error && <p role="alert" className="error" style={{ gridColumn: "1 / -1" }}>{error}</p>}
      <div className="row" style={{ gridColumn: "1 / -1" }}><button className="primary">Add time off</button><button type="button" className="link" onClick={onDone}>Cancel</button></div>
    </form>
  );
}

export function WorkloadScreen({ me }: { me: Me }) {
  const canManage = me.can.includes("time:approve");
  const canMove = me.can.includes("work:edit");
  const [from, setFrom] = useState<string | undefined>(undefined);
  const [w, setW] = useState<Workload | null>(null);
  const [error, setError] = useState("");
  const [pick, setPick] = useState<{ person: string; week: number } | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try { setW(await workload.get(from)); setError(""); } catch (e) { setError(message(e)); }
  }, [from]);
  useEffect(() => { void load(); }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setError("");
    try { await fn(); await load(); } catch (e) { setError(message(e)); }
  }

  if (!w) return <>{error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>}</>;
  const chosen = pick ? w.people.find((p) => p.id === pick.person) : undefined;
  const cell = chosen && pick ? chosen.cells[pick.week] : undefined;
  return (
    <>
      <div className="row"><h1 style={{ margin: 0 }}>Workload</h1><span className="grow" />
        <button className="secondary" onClick={() => setFrom(shift(w.weeks[0]!, -28))}>← Earlier</button>
        <button className="secondary" onClick={() => setFrom(undefined)}>This week</button>
        <button className="secondary" onClick={() => setFrom(shift(w.weeks[0]!, 28))}>Later →</button>
        <button className="primary" onClick={() => setAdding(true)}>Add time off</button>
      </div>
      <p className="muted">Hours of assigned work against hours available, by week. Time off is already taken out of the hours available.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {adding && <TimeOffForm w={w} me={me} canManage={canManage} onDone={() => { setAdding(false); void load(); }} />}
      <div className="legend">{(["under", "ok", "full", "over"] as const).map((b) => <span key={b} className={`load ${b}`}>{BAND[b]}</span>)}</div>
      <div className="table-scroll"><table className="loadtable">
        <thead><tr><th>Person</th>{w.weeks.map((d) => <th key={d}>Week of {dayLabel(d)}</th>)}</tr></thead>
        <tbody>
          {w.people.map((p: WorkloadPerson) => (
            <tr key={p.id}>
              <td>
                <b>{p.name}</b>
                <div className="muted small">
                  {canManage
                    ? <label className="check">Hours a week <input type="number" min={1} max={80} defaultValue={p.weeklyHours} style={{ width: "4rem" }}
                        onBlur={(e) => { const v = Number(e.target.value); if (v && v !== p.weeklyHours) void run(() => workload.setHours(p.id, v)); }} /></label>
                    : `${p.weeklyHours} hours a week`}
                </div>
                {p.unscheduledItems > 0 && <div className="muted small">{p.unscheduledItems} undated item{p.unscheduledItems === 1 ? "" : "s"} ({p.unscheduledHours}h) not counted</div>}
              </td>
              {p.cells.map((c, i) => (
                <td key={c.weekStart}>
                  <button className={`load ${c.band}`} aria-label={`${p.name}, week of ${dayLabel(c.weekStart)}: ${c.percent === null ? "off" : `${c.percent}%`}`}
                    onClick={() => setPick({ person: p.id, week: i })}>
                    {c.percent === null ? "Off" : <>{c.percent}%<small>{c.assignedHours} of {c.capacityHours}h</small></>}
                  </button>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table></div>
      <Suggestions key={w.weeks.join()} screen="workload" onChanged={() => void load()} />
      {chosen && cell && pick && (
        <div className={`panel why ${cell.band === "over" ? "whatif" : ""}`}>
          <div className="row"><h2 style={{ margin: 0 }}>{chosen.name}, week of {dayLabel(cell.weekStart)}</h2><span className="grow" />
            <button className="link" onClick={() => setPick(null)}>Close</button></div>
          {cell.items.length === 0 ? <p className="muted">No dated work this week.</p> : (
            <div className="table-scroll"><table>
              <thead><tr><th>Work</th><th>Hours this week</th>{canMove && <th>Give to</th>}</tr></thead>
              <tbody>
                {cell.items.map((i) => (
                  <tr key={i.id}>
                    <td><span className="muted">TD-{i.number}</span> {i.title}</td><td>{i.hours}</td>
                    {canMove && (
                      <td>
                        <select aria-label={`Give TD-${i.number} to`} value="" onChange={(e) => { if (e.target.value) void run(() => work.update(i.id, { assigneeId: e.target.value })); }}>
                          <option value="">Choose…</option>
                          {w.people.filter((o) => o.id !== chosen.id).map((o) => <option key={o.id} value={o.id}>{o.name} ({free(o.cells[pick.week]!)}h free)</option>)}
                        </select>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
          {chosen.timeOff.length > 0 && (
            <>
              <h3>Time off</h3>
              <ul className="plain">
                {chosen.timeOff.map((t) => (
                  <li key={t.id}>{dayLabel(t.startsOn)}{t.endsOn !== t.startsOn ? ` to ${dayLabel(t.endsOn)}` : ""}{t.note ? ` · ${t.note}` : ""}
                    {(canManage || chosen.id === me.user.id) && <button className="link" style={{ marginLeft: ".5rem" }} onClick={() => run(() => workload.removeTimeOff(t.id))}>Remove</button>}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </>
  );
}
