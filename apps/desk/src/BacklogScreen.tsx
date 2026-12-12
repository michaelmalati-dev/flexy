// Backlog and sprints (B4 slice 8). Epics are projects (decision 44); the
// capacity card is points each person can take (decision 41); rows are in rank
// order (priority, then number). The auto-plan card stays out (decision 38).
// Dragging a row onto a sprint or the backlog sets its sprint; the item panel
// has the same Sprint select for keyboard use.
import { useCallback, useEffect, useState, type DragEvent } from "react";
import { Avatar, Card, PageHead, Pill, ProgressBar } from "./kit";
import { NewItemDialog, NewSprint, ItemPanel } from "./WorkPanel";
import { work, type BacklogRowData, type BacklogView, type Me, type Readiness, type Sprint } from "./api";
import { cap, day, epicOf, message, pts } from "./work-common";

function ReadyPill({ r }: { r: Readiness }) {
  if (r.state === "ready") return <Pill tone="green">Ready</Pill>;
  if (r.state === "needs_estimate") return <Pill tone="amber">Needs estimate</Pill>;
  return <Pill tone="red">Away {r.from === r.to ? day(r.from) : `${day(r.from)} to ${day(r.to)}`}</Pill>;
}

function Row({ i, canEdit, onOpen }: { i: BacklogRowData; canEdit: boolean; onOpen: (id: string) => void }) {
  const epic = epicOf(i);
  return (
    <tr draggable={canEdit} onDragStart={(e: DragEvent) => { e.dataTransfer.setData("text/plain", i.id); e.dataTransfer.effectAllowed = "move"; }}>
      <td className="grip" aria-hidden="true">{canEdit ? "⋮⋮" : ""}</td>
      <td className="muted">TD-{i.number}</td>
      <td><button className="link wtitle" onClick={() => onOpen(i.id)}>{i.title}</button>{i.kind !== "task" && <span className={`kind ${i.kind}`}>{i.kind}</span>}{i.ticketNumber != null && <span className="chip">HELP-{i.ticketNumber}</span>}</td>
      <td className="epic-cell">{epic ? <span className={`epic-tag${i.kind === "bug" && !i.projectName ? " bug" : ""}`}>{epic}</span> : <span className="muted">–</span>}</td>
      <td><span className={`prio ${i.priority}`}>{cap(i.priority)}</span></td>
      <td>{pts(i.points)}</td>
      <td>{i.assigneeName ? <span className="person"><Avatar name={i.assigneeName} size={22} />{i.assigneeName}</span> : <span className="muted">Unassigned</span>}</td>
      <td><ReadyPill r={i.ready} /></td>
    </tr>
  );
}

export function BacklogScreen({ me, startNew = false }: { me: Me; startNew?: boolean }) {
  const canEdit = me.can.includes("work:edit");
  const [data, setData] = useState<BacklogView | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState<"item" | "sprint" | null>(startNew && canEdit ? "item" : null);
  const [showDone, setShowDone] = useState(false);
  const [projectFilter, setProjectFilter] = useState("");
  const [editing, setEditing] = useState<string | null>(null);

  const reload = useCallback(() => {
    work.backlog().then((d) => { setData(d); setError(""); }).catch((e) => setError(message(e)));
  }, []);
  useEffect(() => { reload(); }, [reload]);

  async function act(run: () => Promise<unknown>, done: string) {
    setError(""); setNotice("");
    try { await run(); setNotice(done); } catch (e) { setError(message(e)); }
    reload();
  }
  const drop = (sprintId: string | null) => (e: DragEvent) => {
    e.preventDefault();
    const id = e.dataTransfer.getData("text/plain");
    const all = [...(data?.backlog ?? []), ...(data?.sprints.flatMap((s) => s.items) ?? [])];
    const it = all.find((x) => x.id === id);
    if (!it || !canEdit || it.sprintId === sprintId) return;
    void act(() => work.update(id, { sprintId }), `TD-${it.number} moved.`);
  };

  if (!data) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  const keep = (i: BacklogRowData) => projectFilter === "" || (projectFilter === "none" ? i.projectId === null : i.projectId === projectFilter);
  const all = [...data.backlog, ...data.sprints.flatMap((s) => s.items)];
  const projectsSeen = [...new Map(all.filter((i) => i.projectId).map((i) => [i.projectId!, i.projectName ?? ""])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const live = data.sprints.map((s) => s.sprint);
  const planned = live.filter((s) => s.status === "planned");
  const cap_ = data.capacitySprint;

  const Head = () => <thead><tr><th aria-label="Drag"></th><th>Key</th><th>Title</th><th>Epic</th><th>Priority</th><th>Points</th><th>Assignee</th><th>Ready</th></tr></thead>;
  const sprintPoints = (s: Sprint) => data.capacityTotal !== null && s.id === cap_?.id ? `${s.points} of ${data.capacityTotal} points` : `${s.points} points`;

  return (
    <>
      <PageHead title="Backlog and sprints" subtitle="Plan the next sprint from approved work"
        actions={canEdit && <button className="primary" onClick={() => setAdding("item")}>Create</button>} />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className="backlog-top">
        <Card title="Epics" subtitle="Each project is an epic">
          {data.epics.length === 0 && <p className="muted small">No work in a project yet.</p>}
          <ul className="epic-list">
            {data.epics.map((e) => (
              <li key={e.key}>
                <div className="row-end"><strong>{e.name}</strong><span className="muted small">{e.percent}% done, {e.left} {e.left === 1 ? "task" : "tasks"} left</span></div>
                <ProgressBar value={e.done} whole={e.total} label={`${e.name} done`} />
              </li>
            ))}
          </ul>
        </Card>
        <Card title={cap_ ? `Capacity for ${cap_.name}` : "Capacity"} subtitle="Points assigned against points each person can take">
          {!cap_ && <p className="muted small">No sprint to plan yet.</p>}
          <ul className="cap-list">
            {cap_ && data.capacity.map((c) => {
              const over = c.capacity !== null && c.assigned > c.capacity;
              return (
                <li key={c.userId}>
                  <Avatar name={c.name} size={24} />
                  <span className="cap-name">{c.name}</span>
                  {editing === c.userId
                    ? <form className="cap-edit" onSubmit={(e) => { e.preventDefault(); const v = (e.currentTarget.elements.namedItem("pts") as HTMLInputElement).value; setEditing(null); void act(() => work.setPoints(c.userId, v === "" ? null : Number(v)), `Points for ${c.name} saved.`); }}>
                      <label><span className="sr">Points {c.name} can take</span><input name="pts" type="number" min={0} max={500} step={1} defaultValue={c.capacity ?? ""} autoFocus /></label>
                      <button className="secondary" type="submit">Save</button>
                    </form>
                    : <span className={over ? "cap-num over" : "cap-num"}>{c.capacity === null ? `${c.assigned}, not set` : `${c.assigned} of ${c.capacity}`}</span>}
                  {data.canSetCapacity && editing !== c.userId && <button className="link small" onClick={() => setEditing(c.userId)} aria-label={`Set points for ${c.name}`}>Set</button>}
                  {c.capacity !== null && <ProgressBar value={Math.min(c.assigned, c.capacity)} whole={c.capacity || 1} tone={over ? "amber" : "indigo"} label={`${c.name} points assigned`} />}
                </li>
              );
            })}
          </ul>
        </Card>
      </div>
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
      {adding === "sprint" && <NewSprint onCreated={(s) => { setAdding(null); setNotice(`Created ${s.name}.`); reload(); }} />}

      {data.sprints.map(({ sprint: s, items }) => {
        const rows = items.filter(keep);
        return (
          <section key={s.id} className="panel stack" aria-label={s.name} onDragOver={(e) => { if (canEdit) e.preventDefault(); }} onDrop={drop(s.id)}>
            <div className="row-end">
              <div>
                <h2 className="h2">{s.name}, {day(s.startsOn)} to {day(s.endsOn)} <span className="muted small">{sprintPoints(s)}</span> {s.status === "active" && <span className="badge active">active</span>}</h2>
                {s.goal && <p className="muted small">{s.goal}</p>}
              </div>
              {canEdit && s.status === "planned" && <button className="secondary" onClick={() => void act(() => work.start(s.id), `${s.name} started.`)}>Start sprint</button>}
              {canEdit && s.status === "active" && (
                <button className="secondary" onClick={() => {
                  const open = items.filter((i) => i.status !== "done").length;
                  const next = planned[0];
                  if (window.confirm(`Complete ${s.name}? ${open} unfinished item${open === 1 ? "" : "s"} move ${next ? `to ${next.name}` : "back to the backlog"}.`)) {
                    void act(() => work.complete(s.id, next?.id ?? "backlog"), `${s.name} completed.`);
                  }
                }}>Complete sprint</button>
              )}
            </div>
            <div className="table-scroll"><table><Head /><tbody>
              {rows.map((i) => <Row key={i.id} i={i} canEdit={canEdit} onOpen={setOpenId} />)}
              {rows.length === 0 && <tr><td colSpan={8} className="muted">Nothing in this sprint yet.</td></tr>}
            </tbody></table></div>
          </section>
        );
      })}

      <section className="stack" aria-label="Backlog" onDragOver={(e) => { if (canEdit) e.preventDefault(); }} onDrop={drop(null)}>
        <div>
          <h2 className="h2">Backlog <span className="muted">{data.backlog.filter(keep).length}</span></h2>
          <p className="muted small">Approved work, in rank order</p>
        </div>
        <div className="table-scroll"><table><Head /><tbody>
          {data.backlog.filter(keep).map((i) => <Row key={i.id} i={i} canEdit={canEdit} onOpen={setOpenId} />)}
          {data.backlog.filter(keep).length === 0 && <tr><td colSpan={8} className="muted">The backlog is empty.</td></tr>}
        </tbody></table></div>
      </section>

      {canEdit && <div className="toolbar"><button className="secondary" onClick={() => setAdding(adding === "sprint" ? null : "sprint")}>{adding === "sprint" ? "Cancel" : "New sprint"}</button></div>}
      {data.completed.length > 0 && (
        <section className="stack">
          <button className="link left" onClick={() => setShowDone(!showDone)}>{showDone ? "Hide" : "Show"} completed sprints ({data.completed.length})</button>
          {showDone && data.completed.map((s) => (
            <p key={s.id} className="muted">{s.name}: {s.doneItems} of {s.items} items done, {s.donePoints} of {s.points} points ({day(s.startsOn)} to {day(s.endsOn)})</p>
          ))}
        </section>
      )}
      {adding === "item" && <NewItemDialog sprints={live} onClose={() => setAdding(null)} onCreated={(i) => { setAdding(null); setNotice(`Created TD-${i.number}.`); reload(); }} />}
      {openId && <ItemPanel me={me} id={openId} onClose={() => setOpenId(null)} onChanged={reload} />}
    </>
  );
}
