// My tasks and Phone tasks (B4 slice 8). The same list two ways: a table at
// desktop width (the mock's Item, What, Project, Status, Priority, Points) and
// cards with a checkbox on a phone, split into "Due this week" and "Later". Due
// days come from the project's schedule (decision 13); hours left are the
// estimate less the time logged. Status changes happen in the item panel.
import { useCallback, useEffect, useState } from "react";
import { Pill } from "./kit";
import { useNarrow } from "./narrow";
import { Suggestions } from "./Suggestions";
import { NewItemDialog, ItemPanel } from "./WorkPanel";
import { work, type ItemPlan, type Me, type WorkItem } from "./api";
import { cap, day, inDays, message, pts, statusLabel, today } from "./work-common";

type Task = WorkItem & ItemPlan;

function duePill(due: string | null, now: string) {
  if (!due) return null;
  const tone = due < now ? "red" : due <= inDays(6) ? "indigo" : "gray";
  return <Pill tone={tone} dot={false}>{due < now ? `Overdue, ${day(due)}` : due === now ? "Today" : day(due)}</Pill>;
}

export function MyTasksScreen({ me }: { me: Me }) {
  const narrow = useNarrow();
  const canEdit = me.can.includes("work:edit");
  const [items, setItems] = useState<Task[] | null>(null);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [finishing, setFinishing] = useState<ReadonlySet<string>>(new Set());

  const load = useCallback(async () => {
    try { setItems(await work.mine()); setError(""); } catch (e) { setError(message(e)); setItems([]); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function finish(id: string) {
    setError("");
    setFinishing((f) => new Set(f).add(id));
    try { await work.update(id, { status: "done" }); await load(); } catch (e) { setError(message(e)); }
    setFinishing((f) => { const n = new Set(f); n.delete(id); return n; });
  }
  if (items === null) return <p className="muted">Loading…</p>;
  const now = today();
  const week = inDays(6);
  const dueSoon = items.filter((i) => i.dueOn !== null && i.dueOn <= week);
  const later = items.filter((i) => !(i.dueOn !== null && i.dueOn <= week));

  const dialogs = (
    <>
      {adding && <NewItemDialog sprints={[]} assigneeId={me.user.id} onClose={() => setAdding(false)} onCreated={() => { setAdding(false); void load(); }} />}
      {openId && <ItemPanel me={me} id={openId} onClose={() => setOpenId(null)} onChanged={() => void load()} />}
    </>
  );

  if (narrow) {
    const card = (i: Task) => (
      <li key={i.id} className="ptask">
        {canEdit && <label className="ptask-check"><span className="sr">Mark TD-{i.number} done</span><input type="checkbox" checked={finishing.has(i.id)} onChange={() => void finish(i.id)} /></label>}
        <div className="ptask-body">
          <button className="link title" onClick={() => setOpenId(i.id)}>{i.title}</button>
          <span className="muted small">{[i.projectName ?? "No project", i.hoursLeft !== null ? `${i.hoursLeft} ${i.hoursLeft === 1 ? "hour" : "hours"} left` : null].filter(Boolean).join(", ")}</span>
        </div>
        {duePill(i.dueOn, now)}
      </li>
    );
    return (
      <>
        <h1>My tasks</h1>
        <p className="muted">{items.length === 0 ? "Nothing is assigned to you." : `${items.length} open, ${dueSoon.length} due this week`}</p>
        {error && <p role="alert" className="error">{error}</p>}
        <Suggestions screen="my-tasks" />
        {dueSoon.length > 0 && <section aria-label="Due this week"><h2>Due this week</h2><ul className="ptask-list">{dueSoon.map(card)}</ul></section>}
        {later.length > 0 && <section aria-label="Later"><h2>Later</h2><ul className="ptask-list">{later.map(card)}</ul></section>}
        {dialogs}
      </>
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1>My tasks</h1>
          <p className="page-sub">{items.length === 0 ? "Nothing is assigned to you." : `${items.length} open, ${dueSoon.length} due this week`}</p>
        </div>
        {canEdit && <div className="page-actions"><button className="primary" onClick={() => setAdding(true)}>New work item</button></div>}
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      <Suggestions screen="my-tasks" />
      <div className="table-scroll"><table>
        <thead><tr><th>Item</th><th>What</th><th>Project</th><th>Status</th><th>Priority</th><th>Points</th></tr></thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id} className="my-task">
              <td className="muted">TD-{i.number}</td>
              <td><button className="link wtitle" onClick={() => setOpenId(i.id)}>{i.title}</button></td>
              <td>{i.projectName ?? <span className="muted">–</span>}</td>
              <td><span className={`wstatus ${i.status}`}>{statusLabel(i.status)}</span></td>
              <td><span className={`prio ${i.priority}`}>{cap(i.priority)}</span></td>
              <td>{pts(i.points)}</td>
            </tr>
          ))}
          {items.length === 0 && <tr><td colSpan={6} className="muted">Nothing is assigned to you.</td></tr>}
        </tbody>
      </table></div>
      <p className="muted small">Only work assigned to you. Done items are not shown.</p>
      {dialogs}
    </>
  );
}
