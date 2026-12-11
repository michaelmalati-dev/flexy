import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import { useModal } from "./modal";
import { companyDay } from "./today";
import { ApiError, projects, work, type Me, type Priority, type Project, type Sprint, type WorkDetail, type WorkItem, type WorkKind, type WorkPatch, type WorkStatus } from "./api";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const COLUMNS: { status: WorkStatus; label: string }[] = [
  { status: "todo", label: "To do" }, { status: "in_progress", label: "In progress" },
  { status: "review", label: "Review" }, { status: "done", label: "Done" },
];
const PRIORITIES: Priority[] = ["highest", "high", "medium", "low"];
const KINDS: WorkKind[] = ["task", "bug", "story"];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const statusLabel = (s: string) => COLUMNS.find((c) => c.status === s)?.label ?? s;
const day = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
// The browser's own calendar day, not UTC's.
const today = () => companyDay();
const inDays = (n: number) => companyDay(new Date(Date.now() + n * 86_400_000));

function Card({ i, onOpen, canEdit, onMove, draggable }: { i: WorkItem; onOpen: () => void; canEdit: boolean; onMove?: (s: WorkStatus) => void; draggable: boolean }) {
  return (
    <li className={`wcard ${i.kind}`} draggable={draggable}
      onDragStart={(e: DragEvent) => { e.dataTransfer.setData("text/plain", i.id); e.dataTransfer.effectAllowed = "move"; }}>
      <button className="link title" onClick={onOpen}>{i.title}</button>
      <div className="wmeta">
        <span className="muted">TD-{i.number}</span>
        {i.kind !== "task" && <span className={`kind ${i.kind}`}>{i.kind}</span>}
        <span className={`prio ${i.priority}`}>{cap(i.priority)}</span>
        {i.points != null && <span className="chip">{i.points} pts</span>}
        {i.ticketNumber != null && <span className="chip">Ticket #{i.ticketNumber}</span>}
        <span className="grow" />
        <span className="avatar" title={i.assigneeName ?? "Unassigned"}>{i.assigneeName ? i.assigneeName.charAt(0) : "–"}</span>
      </div>
      {canEdit && onMove && (
        <label className="move"><span className="sr">Move TD-{i.number} to</span>
          <select value={i.status} onChange={(e) => onMove(e.target.value as WorkStatus)}>
            {COLUMNS.map((c) => <option key={c.status} value={c.status}>{c.label}</option>)}
          </select>
        </label>
      )}
    </li>
  );
}

// ---- Board ------------------------------------------------------------------------

export function BoardScreen({ me }: { me: Me }) {
  const canEdit = me.can.includes("work:edit");
  const [data, setData] = useState<Awaited<ReturnType<typeof work.board>> | null>(null);
  const [mine, setMine] = useState(false);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);

  const reload = useCallback(() => {
    work.board(mine).then((d) => { setData(d); setError(""); }).catch((e) => setError(message(e)));
  }, [mine]);
  useEffect(() => { reload(); }, [reload]);

  async function move(id: string, status: WorkStatus) {
    const cur = data?.items.find((i) => i.id === id);
    if (!cur || cur.status === status) return;
    // Show it moving at once; the server's answer settles it.
    setData((d) => d && { ...d, items: d.items.map((i) => (i.id === id ? { ...i, status } : i)) });
    try { await work.update(id, { status }); } catch (e) { setError(message(e)); }
    reload();
  }

  if (!data && !error) return <p className="muted">Loading…</p>;
  const sprint = data?.sprint ?? null;
  return (
    <>
      <h1>Board</h1>
      {sprint ? (
        <p className="muted">{sprint.name} · {day(sprint.startsOn)} to {day(sprint.endsOn)}{sprint.goal ? ` · ${sprint.goal}` : ""} · {sprint.doneItems} of {sprint.items} done, {sprint.donePoints} of {sprint.points} points</p>
      ) : <p className="muted">No sprint is running. Start one from the Backlog.</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="stack">
        <label className="check"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Only my work</label>
        {sprint && (
          <div className="board">
            {COLUMNS.map((col) => {
              const items = (data?.items ?? []).filter((i) => i.status === col.status);
              return (
                <section key={col.status} className="col" aria-label={col.label}
                  onDragOver={(e) => { if (canEdit) e.preventDefault(); }}
                  onDrop={(e) => { e.preventDefault(); const id = e.dataTransfer.getData("text/plain"); if (id && canEdit) void move(id, col.status); }}>
                  <h2>{col.label} <span className="muted">{items.length}</span></h2>
                  <ul>
                    {items.map((i) => <Card key={i.id} i={i} canEdit={canEdit} draggable={canEdit} onOpen={() => setOpenId(i.id)} onMove={(s) => void move(i.id, s)} />)}
                    {items.length === 0 && <li className="empty muted">Nothing here</li>}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </div>
      {openId && <ItemDialog me={me} id={openId} onClose={() => setOpenId(null)} onChanged={reload} />}
    </>
  );
}

// ---- Backlog ----------------------------------------------------------------------

export function BacklogScreen({ me, startNew = false }: { me: Me; startNew?: boolean }) {
  const canEdit = me.can.includes("work:edit");
  const [sprints, setSprints] = useState<Sprint[] | null>(null);
  const [allItems, setItems] = useState<WorkItem[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState<"item" | "sprint" | null>(startNew && me.can.includes("work:edit") ? "item" : null);
  const [showDone, setShowDone] = useState(false);
  const [projectFilter, setProjectFilter] = useState("");

  const reload = useCallback(() => {
    Promise.all([work.sprints(), work.list("all")]).then(([s, i]) => { setSprints(s); setItems(i); setError(""); }).catch((e) => setError(message(e)));
  }, []);
  useEffect(() => { reload(); }, [reload]);

  async function act(run: () => Promise<unknown>, done: string) {
    setError(""); setNotice("");
    try { await run(); setNotice(done); } catch (e) { setError(message(e)); }
    reload();
  }

  if (!sprints || !allItems) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  // The project filter narrows every list below; "none" is work in no project.
  const projectsSeen = [...new Map(allItems.filter((i) => i.projectId).map((i) => [i.projectId!, i.projectName ?? ""])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const items = projectFilter === "" ? allItems : allItems.filter((i) => (projectFilter === "none" ? i.projectId === null : i.projectId === projectFilter));
  const live = sprints.filter((s) => s.status !== "completed");
  const finished = sprints.filter((s) => s.status === "completed");
  const planned = live.filter((s) => s.status === "planned");
  const backlog = items.filter((i) => i.sprintId === null && i.status !== "done");

  const Head = () => <thead><tr><th>#</th><th>Title</th><th>Priority</th><th>Points</th><th>Assignee</th><th>Status</th><th>Sprint</th></tr></thead>;

  return (
    <>
      <h1>Backlog</h1>
      <p className="muted">Plan sprints and keep the queue of work not yet scheduled.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className="stack">
        {canEdit && (
          <div className="toolbar">
            <button className="primary" onClick={() => setAdding(adding === "item" ? null : "item")}>{adding === "item" ? "Cancel" : "New work item"}</button>
            <button className="secondary" onClick={() => setAdding(adding === "sprint" ? null : "sprint")}>{adding === "sprint" ? "Cancel" : "New sprint"}</button>
          </div>
        )}
        {projectsSeen.length > 0 && (
          <label className="small">Project{" "}
            <select value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}>
              <option value="">All work</option>
              {projectsSeen.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              <option value="none">Not in a project</option>
            </select>
            {projectFilter && <span className="muted"> · sprint totals still count all work</span>}
          </label>
        )}
        {adding === "item" && <NewItem sprints={live} onCreated={(i) => { setAdding(null); setNotice(`Created TD-${i.number}.`); reload(); }} />}
        {adding === "sprint" && <NewSprint onCreated={(s) => { setAdding(null); setNotice(`Created ${s.name}.`); reload(); }} />}

        {live.map((s) => {
          const mine = items.filter((i) => i.sprintId === s.id);
          return (
            <section key={s.id} className="panel stack">
              <div className="row-end">
                <div>
                  <h2 className="h2">{s.name} <span className={`badge ${s.status === "active" ? "active" : ""}`}>{s.status}</span></h2>
                  <p className="muted small">{day(s.startsOn)} to {day(s.endsOn)}{s.goal ? ` · ${s.goal}` : ""} · {s.items} items, {s.points} points</p>
                </div>
                {canEdit && s.status === "planned" && <button className="secondary" onClick={() => void act(() => work.start(s.id), `${s.name} started.`)}>Start sprint</button>}
                {canEdit && s.status === "active" && (
                  <button className="secondary" onClick={() => {
                    const open = mine.filter((i) => i.status !== "done").length;
                    const next = planned[0];
                    const where = next ? `to ${next.name}` : "back to the backlog";
                    if (window.confirm(`Complete ${s.name}? ${open} unfinished item${open === 1 ? "" : "s"} move ${where}.`)) {
                      void act(() => work.complete(s.id, next?.id ?? "backlog"), `${s.name} completed.`);
                    }
                  }}>Complete sprint</button>
                )}
              </div>
              <div className="table-scroll"><table><Head /><tbody>
                {mine.map((i) => <BacklogRow key={i.id} i={i} canEdit={canEdit} showProject={!projectFilter} live={live} onOpen={setOpenId} act={act} />)}
                {mine.length === 0 && <tr><td colSpan={7} className="muted">Nothing in this sprint yet.</td></tr>}
              </tbody></table></div>
            </section>
          );
        })}

        <section className="stack">
          <h2 className="h2">Backlog <span className="muted">{backlog.length}</span></h2>
          <div className="table-scroll"><table><Head /><tbody>
            {backlog.map((i) => <BacklogRow key={i.id} i={i} canEdit={canEdit} showProject={!projectFilter} live={live} onOpen={setOpenId} act={act} />)}
            {backlog.length === 0 && <tr><td colSpan={7} className="muted">The backlog is empty.</td></tr>}
          </tbody></table></div>
        </section>

        {finished.length > 0 && (
          <section className="stack">
            <button className="link left" onClick={() => setShowDone(!showDone)}>{showDone ? "Hide" : "Show"} completed sprints ({finished.length})</button>
            {showDone && finished.map((s) => (
              <p key={s.id} className="muted">{s.name}: {s.doneItems} of {s.items} items done, {s.donePoints} of {s.points} points ({day(s.startsOn)} to {day(s.endsOn)})</p>
            ))}
          </section>
        )}
      </div>
      {openId && <ItemDialog me={me} id={openId} onClose={() => setOpenId(null)} onChanged={reload} />}
    </>
  );
}

function NewItem({ sprints, onCreated }: { sprints: Sprint[]; onCreated: (i: WorkItem) => void }) {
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

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try {
      onCreated(await work.create({
        id, title, kind, priority, ...(description.trim() ? { description } : {}),
        ...(points !== "" ? { points: Number(points) } : {}), ...(sprintId ? { sprintId } : {}), ...(ticket !== "" ? { ticketNumber: Number(ticket.replace("#", "")) } : {}),
      }));
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  return (
    <form className="panel stack" onSubmit={submit}>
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
  );
}

function NewSprint({ onCreated }: { onCreated: (s: Sprint) => void }) {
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

/**
 * One Backlog row. A component of its own, not one declared inside
 * BacklogScreen: declared there, every render (opening the dialog included)
 * made it a new component type, so React rebuilt every row and the title
 * button that opened the dialog was gone by the time focus went back to it
 * (QA round 5, R5-M-1).
 */
function BacklogRow({ i, canEdit, showProject, live, onOpen, act }: {
  i: WorkItem; canEdit: boolean; showProject: boolean; live: Sprint[]; onOpen: (id: string) => void;
  act: (run: () => Promise<unknown>, done: string) => Promise<void>;
}) {
  return (
    <tr>
      <td className="muted">TD-{i.number}</td>
      <td><button className="link wtitle" onClick={() => onOpen(i.id)}>{i.title}</button>{i.kind !== "task" && <span className={`kind ${i.kind}`}>{i.kind}</span>}{i.ticketNumber != null && <span className="chip">Ticket #{i.ticketNumber}</span>}{i.projectName && showProject && <span className="chip">{i.projectName}</span>}</td>
      <td><span className={`prio ${i.priority}`}>{cap(i.priority)}</span></td>
      <td>{i.points ?? <span className="muted">–</span>}</td>
      <td>{i.assigneeName ?? <span className="muted">Unassigned</span>}</td>
      <td><span className={`wstatus ${i.status}`}>{statusLabel(i.status)}</span></td>
      <td>
        {canEdit && (
          <label><span className="sr">Sprint for TD-{i.number}</span>
            <select value={i.sprintId ?? ""} onChange={(e) => void act(() => work.update(i.id, { sprintId: e.target.value || null }), `TD-${i.number} moved.`)}>
              <option value="">Backlog</option>
              {live.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
        )}
      </td>
    </tr>
  );
}

// ---- one item -------------------------------------------------------------------------

function ItemDialog({ me, id, onClose, onChanged }: { me: Me; id: string; onClose: () => void; onChanged: () => void }) {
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
  // A title or description typed but not yet saved (its field still has focus). Close saves it through the
  // field's blur; Escape and a backdrop tap close with no blur, so they save it here (QA round 5, R5-L-3).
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
  // Focus moves in, Tab stays inside, Escape closes it, and focus goes back to the card (QA round 4, M-12).
  const box = useRef<HTMLDivElement>(null);
  useModal(box, closeSaving);

  async function save(patch: WorkPatch) {
    setError("");
    try { await work.update(id, patch); onChanged(); load(); } catch (e) { setError(message(e)); }
  }

  const i = d?.item;
  return (
    <div className="overlay" role="presentation" onMouseDown={(e) => {
      // preventDefault keeps the browser from moving focus to the page after useModal has put it back (QA round 5, R5-L-2).
      if (e.target === e.currentTarget) { e.preventDefault(); closeSaving(); }
    }}>
      <div className="panel dialog stack" role="dialog" aria-modal="true" aria-label={i ? `TD-${i.number}` : "Work item"} ref={box} tabIndex={-1}>
        <div className="row-end"><strong>{i ? `TD-${i.number}` : "Work item"}</strong><button className="link" onClick={onClose}>Close</button></div>
        {error && <p role="alert" className="error">{error}</p>}
        {!i && !error && <p className="muted">Loading…</p>}
        {i && d && (
          <>
            <label>Title<input value={title} maxLength={200} disabled={!canEdit} onChange={(e) => setTitle(e.target.value)}
              onBlur={() => { if (title.trim() && title !== i.title) void save({ title }); }} /></label>
            <div className="grid2">
              <label>Status<select value={i.status} disabled={!canEdit} onChange={(e) => void save({ status: e.target.value as WorkStatus })}>{COLUMNS.map((c) => <option key={c.status} value={c.status}>{c.label}</option>)}</select></label>
              <label>Priority<select value={i.priority} disabled={!canEdit} onChange={(e) => void save({ priority: e.target.value as Priority })}>{PRIORITIES.map((p) => <option key={p} value={p}>{cap(p)}</option>)}</select></label>
              <label>Kind<select value={i.kind} disabled={!canEdit} onChange={(e) => void save({ kind: e.target.value as WorkKind })}>{KINDS.map((k) => <option key={k} value={k}>{cap(k)}</option>)}</select></label>
              <label>Points<input type="number" min={0} max={100} defaultValue={i.points ?? ""} disabled={!canEdit}
                onBlur={(e) => { const v = e.target.value === "" ? null : Number(e.target.value); if (v !== i.points) void save({ points: v }); }} /></label>
              <label>Assignee<select value={i.assigneeId ?? ""} disabled={!canEdit} onChange={(e) => void save({ assigneeId: e.target.value || null })}>
                <option value="">Unassigned</option>{d.team.map((m) => <option key={m.id} value={m.id}>{m.name}{m.id === me.user.id ? " (you)" : ""}</option>)}</select></label>
              <label>Sprint<select value={i.sprintId ?? ""} disabled={!canEdit} onChange={(e) => void save({ sprintId: e.target.value || null })}>
                <option value="">Backlog</option>
                {d.sprints.filter((s) => s.status !== "completed" || s.id === i.sprintId).map((s) => <option key={s.id} value={s.id} disabled={s.status === "completed"}>{s.name}</option>)}</select></label>
              <label>Project<select value={i.projectId ?? ""} disabled={!canEdit} onChange={(e) => {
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
            <p className="muted small">Created by {i.createdByName}{i.ticketNumber != null ? ` from ticket #${i.ticketNumber}` : ""}.</p>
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
