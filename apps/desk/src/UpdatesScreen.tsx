import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, updates, type Me, type UpdateDraft, type UpdateHealth, type WeeklyUpdate } from "./api";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const HEALTH: Record<UpdateHealth, string> = { on_track: "On track", at_risk: "At risk", late: "Late" };
const day = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
const when = (iso: string) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function Lines({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return <><h3>{title}</h3><ul>{items.map((x, i) => <li key={i}>{x}</li>)}</ul></>;
}

function View({ u, canPublish, onChanged }: { u: WeeklyUpdate; canPublish: boolean; onChanged: () => void }) {
  const [error, setError] = useState("");
  return (
    <div className="panel">
      <div className="row"><h2 style={{ margin: 0 }}>Update for the week of {day(u.weekStart)}</h2>
        <span className={`health ${u.health}`}>{HEALTH[u.health]}</span>
        <span className="grow" />
        <span className={`status ${u.status === "published" ? "approved" : ""}`}>{u.status === "published" ? "Published" : "Draft"}</span>
      </div>
      <p className="muted small">{u.status === "published" ? `Published by ${u.publishedByName ?? "?"} on ${when(u.publishedAt!)}` : `Draft by ${u.createdByName}, saved ${when(u.updatedAt)}`}</p>
      <p>{u.summary}</p>
      <Lines title="Done this week" items={u.done} /><Lines title="Next week" items={u.next} />
      <Lines title="Risks" items={u.risks} /><Lines title="Decisions we need" items={u.decisions} />
      {error && <p role="alert" className="error">{error}</p>}
      {u.status === "draft" && canPublish && (
        <p><button className="primary" onClick={async () => { try { await updates.publish(u.id); onChanged(); } catch (e) { setError(message(e)); } }}>Publish update</button>
          {" "}<span className="muted small">Nothing is emailed. Publishing makes it final and visible here.</span></p>
      )}
    </div>
  );
}

const toText = (a: string[]) => a.join("\n");
const toLines = (t: string) => t.split("\n").map((x) => x.trim()).filter(Boolean);

function Editor({ draft, existing, onSaved, onCancel }: { draft: UpdateDraft; existing: WeeklyUpdate | null; onSaved: (u: WeeklyUpdate) => void; onCancel: () => void }) {
  const base = existing ?? draft.content;
  const [id] = useState(() => existing?.id ?? crypto.randomUUID());
  const [health, setHealth] = useState<UpdateHealth>(base.health);
  const [summary, setSummary] = useState(base.summary);
  const [done, setDone] = useState(toText(base.done));
  const [next, setNext] = useState(toText(base.next));
  const [risks, setRisks] = useState(toText(base.risks));
  const [decisions, setDecisions] = useState(toText(base.decisions));
  const [error, setError] = useState("");
  const s = draft.stats;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      onSaved(await updates.save({ id, weekStart: draft.weekStart, health, summary, done: toLines(done), next: toLines(next), risks: toLines(risks), decisions: toLines(decisions), ...(existing ? { expectedVersion: existing.version } : {}) }));
    } catch (err) { setError(message(err)); }
  }
  return (
    <form className="panel" onSubmit={submit} style={{ display: "grid", gap: ".75rem" }}>
      <h2 style={{ margin: 0 }}>Update for the week of {day(draft.weekStart)}</h2>
      <p className="muted small">Drafted from this week's work, tickets, time and projects: {s.tasksFinished} tasks finished, {s.newTickets} new tickets, {s.hoursLogged} hours logged. Edit anything before saving.</p>
      <label>Overall
        <select value={health} onChange={(e) => setHealth(e.target.value as UpdateHealth)}>
          {(Object.keys(HEALTH) as UpdateHealth[]).map((h) => <option key={h} value={h}>{HEALTH[h]}</option>)}
        </select>
      </label>
      <label>Summary<textarea required rows={2} maxLength={2000} value={summary} onChange={(e) => setSummary(e.target.value)} /></label>
      <label>Done this week (one per line)<textarea rows={4} value={done} onChange={(e) => setDone(e.target.value)} /></label>
      <label>Next week<textarea rows={3} value={next} onChange={(e) => setNext(e.target.value)} /></label>
      <label>Risks<textarea rows={3} value={risks} onChange={(e) => setRisks(e.target.value)} /></label>
      <label>Decisions we need<textarea rows={2} value={decisions} onChange={(e) => setDecisions(e.target.value)} /></label>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary">Save draft</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

export function UpdatesScreen({ me, openFirst = null }: { me: Me; openFirst?: string | null }) {
  const canEdit = me.can.includes("plan:edit");
  const canPublish = me.can.includes("updates:publish");
  const [list, setList] = useState<WeeklyUpdate[] | null>(null);
  const [open, setOpen] = useState<string | null>(openFirst);
  const [editing, setEditing] = useState<{ draft: UpdateDraft; existing: WeeklyUpdate | null } | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try { const l = await updates.list(); setList(l); setOpen((o) => (o && l.some((u) => u.id === o) ? o : l[0]?.id ?? null)); } catch (e) { setError(message(e)); setList([]); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function write(existing: WeeklyUpdate | null) {
    setError("");
    try { setEditing({ draft: await updates.draft(existing?.weekStart), existing }); } catch (e) { setError(message(e)); }
  }

  if (list === null) return <p className="muted">Loading…</p>;
  const current = list.find((u) => u.id === open);
  return (
    <>
      <div className="row"><h1 style={{ margin: 0 }}>Updates</h1><span className="grow" />
        {canEdit && !editing && <button className="primary" onClick={() => write(list.find((u) => u.status === "draft") ?? null)}>Write this week's update</button>}
      </div>
      <p className="muted">A weekly update for the partners, drafted from live data. Edit anything before it is published.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {editing && <Editor draft={editing.draft} existing={editing.existing} onCancel={() => setEditing(null)}
        onSaved={(u) => { setEditing(null); setOpen(u.id); void load(); }} />}
      {list.length === 0 ? <p className="muted">No updates yet.</p> : (
        <div className="ticket-layout">
          <div>{current && !editing && <View u={current} canPublish={canPublish} onChanged={() => void load()} />}
            {current && !editing && current.status === "draft" && canEdit && <p><button className="secondary" onClick={() => write(current)}>Edit draft</button></p>}</div>
          <div className="panel side">
            <h3 style={{ marginTop: 0 }}>All updates</h3>
            <ul className="plain">
              {list.map((u) => (
                <li key={u.id}><button className={u.id === open ? "link left" : "link left muted"} onClick={() => { setOpen(u.id); setEditing(null); }}>
                  Week of {day(u.weekStart)}</button> <span className={`health ${u.health}`}>{HEALTH[u.health]}</span> {u.status === "draft" && <span className="badge">Draft</span>}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </>
  );
}
