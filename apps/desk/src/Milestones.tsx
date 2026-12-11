import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, milestones as api, type Milestone, type MilestoneState } from "./api";
import { Icon } from "./icons";
import { Pill, type Tone } from "./kit";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const day = (iso: string | null) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }) : "–");
export const MILESTONE_STATE: Record<MilestoneState, string> = { reached: "Reached", on_track: "On track", late: "Forecast late", missed: "Missed" };

const STATE_TONE: Record<MilestoneState, Tone> = { reached: "indigo", on_track: "green", late: "amber", missed: "red" };
export function MilestoneBadge({ m }: { m: { state: MilestoneState; daysLate: number | null } }) {
  return <Pill tone={STATE_TONE[m.state]}>{MILESTONE_STATE[m.state]}{m.daysLate ? `, ${m.daysLate} days` : ""}</Pill>;
}

/** What a milestone's date line says: reached when, or forecast when. */
export function milestoneWhen(m: { state: MilestoneState; reachedOn: string | null; forecastOn: string | null; dueOn: string }): string {
  if (m.state === "reached") return `Reached ${day(m.reachedOn)}`;
  return m.forecastOn ? `Forecast ${day(m.forecastOn)}` : "Nothing open to forecast";
}

type Item = { id: string; number: number; title: string; status: string };

function MilestoneForm({ items, all, start, onSave, onCancel }: {
  items: Item[]; all: Milestone[]; start?: Milestone;
  onSave: (v: { name: string; dueOn: string; itemIds: string[] }) => Promise<void>; onCancel: () => void;
}) {
  const [name, setName] = useState(start?.name ?? "");
  const [dueOn, setDueOn] = useState(start?.dueOn ?? "");
  const [picked, setPicked] = useState<Set<string>>(new Set(start?.items.map((i) => i.id) ?? []));
  const [busy, setBusy] = useState(false);
  // An item already in another milestone isn't offered.
  const taken = new Set(all.filter((m) => m.id !== start?.id).flatMap((m) => m.items.map((i) => i.id)));
  const offer = items.filter((i) => !taken.has(i.id));
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try { await onSave({ name, dueOn, itemIds: [...picked] }); } finally { setBusy(false); }
  }
  return (
    <form className="panel" onSubmit={submit}>
      <div className="row" style={{ gap: "1rem", alignItems: "end", flexWrap: "wrap" }}>
        <label>Milestone<input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="Beta to Acme" required /></label>
        <label>Date<input type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} required /></label>
      </div>
      <p className="muted small" style={{ marginBottom: ".25rem" }}>
        Work in this milestone (optional). It's reached when these are all done; with none, you mark it reached yourself.
      </p>
      {offer.length === 0 ? <p className="muted small">{items.length === 0 ? "No work in this project yet." : "All of this project's work is in other milestones."}</p> : (
        <div className="pick">
          {offer.map((i) => (
            <label key={i.id}>
              <input type="checkbox" checked={picked.has(i.id)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(i.id); else n.delete(i.id); setPicked(n); }} />
              <span><span className="muted">TD-{i.number}</span> {i.title}{i.status === "done" && <span className="muted small"> (done)</span>}</span>
            </label>
          ))}
        </div>
      )}
      <div className="row" style={{ marginTop: ".75rem" }}>
        <button className="primary" disabled={busy}>{start ? "Save milestone" : "Add milestone"}</button>
        <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** The project page's milestones: list, add, change, mark reached, remove. */
export function MilestonesPanel({ projectId, items, canEdit, onChanged }: { projectId: string; items: Item[]; canEdit: boolean; onChanged?: () => void }) {
  const [list, setList] = useState<Milestone[] | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const load = useCallback(() => api.list(projectId).then(setList, (e) => setError(message(e))), [projectId]);
  useEffect(() => { void load(); }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setError("");
    try { await fn(); setAdding(false); setEditing(null); await load(); onChanged?.(); } catch (e) { setError(message(e)); }
  }

  // B4 slice 5: the canvas's Milestones card under the project's tasks.
  return (
    <section className="kit-card milestones-card">
      <div><h3 id="ms-h">Milestones</h3><p className="kit-sub">Named, dated goals inside this project</p></div>
      {error && <p role="alert" className="error">{error}</p>}
      {list === null ? <p className="muted">Loading…</p> : list.length === 0 ? (
        !adding && <p className="muted">No milestones. A milestone is a dated goal inside the project, such as a beta or a handover, and shows on the Roadmap.</p>
      ) : (
        <div className="table-scroll"><table>
          <thead><tr><th>Milestone</th><th>Date</th><th>State</th><th>Work</th>{canEdit && <th />}</tr></thead>
          <tbody>
            {list.map((m) => editing === m.id ? (
              <tr key={m.id}><td colSpan={canEdit ? 5 : 4}>
                <MilestoneForm items={items} all={list} start={m} onCancel={() => setEditing(null)}
                  onSave={(v) => run(() => api.update(m.id, { ...v, expectedVersion: m.version }))} />
              </td></tr>
            ) : (
              <tr key={m.id}>
                <td><strong>{m.name}</strong><div className="muted small">{milestoneWhen(m)}</div></td>
                <td>{day(m.dueOn)}</td>
                <td><MilestoneBadge m={m} /></td>
                <td>{m.items.length === 0 ? <span className="muted">None</span> : <>{m.doneItems} of {m.items.length} done
                  <div className="muted small">{m.items.slice(0, 3).map((i) => `TD-${i.number}`).join(", ")}{m.items.length > 3 ? ` and ${m.items.length - 3} more` : ""}</div></>}</td>
                {canEdit && (
                  <td className="actions">
                    <button className="link" onClick={() => { setEditing(m.id); setAdding(false); }}>Edit</button>{" · "}
                    {m.items.length === 0 && (m.markedReached
                      ? <><button className="link" onClick={() => run(() => api.update(m.id, { reached: false, expectedVersion: m.version }))}>Not reached</button>{" · "}</>
                      : <><button className="link" onClick={() => run(() => api.update(m.id, { reached: true, expectedVersion: m.version }))}>Mark reached</button>{" · "}</>)}
                    <button className="link" onClick={() => { if (window.confirm(`Remove the milestone "${m.name}"? Its work stays in the project.`)) void run(() => api.remove(m.id)); }}>Remove</button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {adding && list && <MilestoneForm items={items} all={list} onCancel={() => setAdding(false)} onSave={(v) => run(() => api.create(projectId, v))} />}
      {canEdit && !adding && <button className="secondary wide-btn" onClick={() => { setAdding(true); setEditing(null); }}><Icon name="plus" size={16} />Add milestone</button>}
      <p className="muted small" style={{ margin: 0 }}>A milestone with work items is reached when they are all done. With none, someone marks it reached.</p>
    </section>
  );
}
