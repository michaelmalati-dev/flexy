// The work item's right-hand panel and the New work item / New sprint dialogs
// (B4 slice 8). The panel keeps role="dialog" named TD-n. Its first rows are the
// mock's (Status, Assignee, Priority, Points, Linked ticket); what the build has
// beyond the mock sits below them (decision 46).
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useModal } from "./modal";
import { Avatar } from "./kit";
import { projects, work, type Me, type Priority, type Project, type Sprint, type WorkDetail, type WorkItem, type WorkKind, type WorkPatch, type WorkStatus } from "./api";
import { COLUMNS, KINDS, PRIORITIES, cap, day, inDays, message, statusLabel, today } from "./work-common";

export function ItemPanel({ me, id, onClose, onChanged }: { me: Me; id: string; onClose: () => void; onChanged: () => void }) {
  const canEdit = me.can.includes("work:edit");
  const [d, setD] = useState<WorkDetail | null>(null);
  const [error, setError] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [projectList, setProjectList] = useState<Project[]>([]);
  useEffect(() => { projects.list().then(setProjectList, () => setProjectList([])); }, []);

  const load = useCallback(() => {
    work.get(id).then((x) => { setD(x); setTitle(x.item.title); setDescription(x.item.description ?? ""); setError(""); }).catch((e) => setError(message(e)));
  }, [id]);
  useEffect(() => { load(); }, [load]);
  // A title or description typed but not yet saved is saved when the panel closes by Escape or a tap outside (QA round 5, R5-L-3).
  const pending = useRef<WorkPatch | null>(null);
  const item = d?.item;
  pending.current = item && canEdit ? {
    ...(title.trim() && title !== item.title ? { title } : {}),
    ...(description !== (item.description ?? "") ? { description } : {}),
  } : null;
  const closeSaving = useCallback(() => {
    const patch = pending.current;
    if (patch && Object.keys(patch).length) void work.update(id, patch).then(onChanged, () => undefined);
    onClose();
  }, [id, onChanged, onClose]);
  const box = useRef<HTMLDivElement>(null);
  useModal(box, closeSaving);

  async function save(patch: WorkPatch) {
    setError("");
    try { await work.update(id, patch); onChanged(); load(); } catch (e) { setError(message(e)); }
  }

  const i = d?.item;
  // The newest event, whichever way the server orders them.
  const latest = d?.events.reduce<WorkDetail["events"][number] | undefined>((a, e) => (!a || e.createdAt > a.createdAt ? e : a), undefined);
  return (
    <div className="overlay side-overlay" role="presentation" onMouseDown={(e) => {
      if (e.target === e.currentTarget) { e.preventDefault(); closeSaving(); }
    }}>
      <div className="work-panel stack" role="dialog" aria-modal="true" aria-label={i ? `TD-${i.number}` : "Work item"} ref={box} tabIndex={-1}>
        <div className="row-end">
          <strong>{i ? `TD-${i.number}` : "Work item"}</strong>
          <button className="link" onClick={closeSaving}>Close</button>
        </div>
        {error && <p role="alert" className="error">{error}</p>}
        {!i && !error && <p className="muted">Loading…</p>}
        {i && d && (
          <>
            <label className="panel-title">Title<input value={title} maxLength={200} disabled={!canEdit} onChange={(e) => setTitle(e.target.value)}
              onBlur={() => { if (title.trim() && title !== i.title) void save({ title }); }} /></label>
            {latest && <p className="muted small panel-activity">{latest.actorName} changed {latest.kind} to {latest.to ? (latest.kind === "status" ? statusLabel(latest.to) : latest.to) : "none"} on {day(latest.createdAt)}.</p>}
            <div className="panel-rows">
              <label><span>Status</span><select value={i.status} disabled={!canEdit} onChange={(e) => void save({ status: e.target.value as WorkStatus })}>{COLUMNS.map((c) => <option key={c.status} value={c.status}>{c.label}</option>)}</select></label>
              <label><span>Assignee</span>
                <span className="panel-assignee">
                  {i.assigneeName && <Avatar name={i.assigneeName} size={22} />}
                  <select value={i.assigneeId ?? ""} disabled={!canEdit} onChange={(e) => void save({ assigneeId: e.target.value || null })}>
                    <option value="">Unassigned</option>{d.team.map((m) => <option key={m.id} value={m.id}>{m.name}{m.id === me.user.id ? " (you)" : ""}</option>)}</select>
                </span>
              </label>
              <label><span>Priority</span><select value={i.priority} disabled={!canEdit} onChange={(e) => void save({ priority: e.target.value as Priority })}>{PRIORITIES.map((p) => <option key={p} value={p}>{cap(p)}</option>)}</select></label>
              <label><span>Points</span><input type="number" min={0} max={100} defaultValue={i.points ?? ""} disabled={!canEdit}
                onBlur={(e) => { const v = e.target.value === "" ? null : Number(e.target.value); if (v !== i.points) void save({ points: v }); }} /></label>
              <div className="panel-row"><span>Linked ticket</span><span>{i.ticketNumber != null ? `HELP-${i.ticketNumber}` : <span className="muted">None</span>}</span></div>
            </div>
            <h2 className="panel-more">More on this item</h2>
            <div className="panel-rows">
              <label><span>Kind</span><select value={i.kind} disabled={!canEdit} onChange={(e) => void save({ kind: e.target.value as WorkKind })}>{KINDS.map((k) => <option key={k} value={k}>{cap(k)}</option>)}</select></label>
              <label><span>Sprint</span><select value={i.sprintId ?? ""} disabled={!canEdit} onChange={(e) => void save({ sprintId: e.target.value || null })}>
                <option value="">Backlog</option>
                {d.sprints.filter((s) => s.status !== "completed" || s.id === i.sprintId).map((s) => <option key={s.id} value={s.id} disabled={s.status === "completed"}>{s.name}</option>)}</select></label>
              <label><span>Project</span><select value={i.projectId ?? ""} disabled={!canEdit} onChange={(e) => {
                const to = e.target.value || null;
                if (i.projectId && to !== i.projectId && !window.confirm(`Move TD-${i.number} out of ${i.projectName}? Its "waits for" links there are removed.`)) return;
                setError("");
                projects.moveItem(i.id, to).then(() => { onChanged(); load(); }, (err) => setError(message(err)));
              }}>
                <option value="">No project</option>
                {projectList.filter((p) => p.status !== "done" || p.id === i.projectId).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select></label>
            </div>
            <label>Description<textarea rows={4} value={description} disabled={!canEdit} onChange={(e) => setDescription(e.target.value)}
              onBlur={() => { if (description !== (i.description ?? "")) void save({ description }); }} /></label>
            <p className="muted small">Created by {i.createdByName}{i.ticketNumber != null ? ` from ticket HELP-${i.ticketNumber}` : ""}.</p>
            {d.events.length > 0 && (
              <details><summary>History ({d.events.length})</summary>
                <ul className="history">
                  {d.events.map((e, n) => <li key={n}><strong>{e.actorName}</strong> changed {e.kind} from {e.from ?? "none"} to {e.to ?? "none"} <span className="muted">· {new Date(e.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</span></li>)}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** The New work item form in a dialog (the Create button on the Board, Backlog and My tasks). */
export function NewItemDialog({ sprints, assigneeId, onCreated, onClose }: { sprints: Sprint[]; assigneeId?: string; onCreated: (i: WorkItem) => void; onClose: () => void }) {
  const [id] = useState(() => crypto.randomUUID());
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<WorkKind>("task");
  const [priority, setPriority] = useState<Priority>("medium");
  const [points, setPoints] = useState("");
  const [sprintId, setSprintId] = useState("");
  const [ticket, setTicket] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const box = useRef<HTMLFormElement>(null);
  useModal(box, onClose);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try {
      onCreated(await work.create({
        id, title, kind, priority, ...(description.trim() ? { description } : {}), ...(assigneeId ? { assigneeId } : {}),
        ...(points !== "" ? { points: Number(points) } : {}), ...(sprintId ? { sprintId } : {}), ...(ticket !== "" ? { ticketNumber: Number(ticket.replace("#", "")) } : {}),
      }));
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  return (
    <div className="overlay" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); onClose(); } }}>
      <form className="panel dialog stack" role="dialog" aria-modal="true" aria-label="New work item" ref={box} tabIndex={-1} onSubmit={submit}>
        <div className="row-end"><strong>New work item</strong><button type="button" className="link" onClick={onClose}>Cancel</button></div>
        {error && <p role="alert" className="error">{error}</p>}
        <label>Title<input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} required /></label>
        <div className="grid2">
          <label>Kind<select value={kind} onChange={(e) => setKind(e.target.value as WorkKind)}>{KINDS.map((k) => <option key={k} value={k}>{cap(k)}</option>)}</select></label>
          <label>Priority<select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>{PRIORITIES.map((p) => <option key={p} value={p}>{cap(p)}</option>)}</select></label>
          <label>Points<input type="number" min={0} max={100} step={1} value={points} onChange={(e) => setPoints(e.target.value)} /></label>
          <label>Sprint<select value={sprintId} onChange={(e) => setSprintId(e.target.value)}><option value="">Backlog</option>{sprints.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
          <label>From ticket number (optional)<input inputMode="numeric" value={ticket} onChange={(e) => setTicket(e.target.value)} placeholder="e.g. 12" /></label>
        </div>
        <label>Description<textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
        <div><button type="submit" className="primary" disabled={busy}>{busy ? "Creating…" : "Create"}</button></div>
      </form>
    </div>
  );
}

export function NewSprint({ onCreated }: { onCreated: (s: Sprint) => void }) {
  const [id] = useState(() => crypto.randomUUID());
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [startsOn, setStartsOn] = useState(today());
  const [endsOn, setEndsOn] = useState(inDays(13));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try { onCreated(await work.createSprint({ id, name, startsOn, endsOn, ...(goal.trim() ? { goal } : {}) })); } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  return (
    <form className="panel stack" onSubmit={submit}>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="grid2">
        <label>Name<input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} required /></label>
        <label>Starts<input type="date" value={startsOn} onChange={(e) => setStartsOn(e.target.value)} required /></label>
        <label>Ends<input type="date" value={endsOn} onChange={(e) => setEndsOn(e.target.value)} required /></label>
      </div>
      <label>Goal (optional)<input value={goal} maxLength={500} onChange={(e) => setGoal(e.target.value)} /></label>
      <div><button type="submit" className="primary" disabled={busy}>{busy ? "Creating…" : "Create sprint"}</button></div>
    </form>
  );
}
