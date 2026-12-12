// Board (B4 slice 8). Four fixed columns, cards in priority-then-number order,
// one active sprint (decision 8). The pace line, forecast and carry-over come
// from the server (packages/desk/src/board.ts) and are worked out on read; no
// percent-sure figure is shown anywhere.
import { useCallback, useEffect, useState, type DragEvent } from "react";
import { Avatar, Card, PageHead, Pill, ProgressBar, Sparkline } from "./kit";
import { NewItemDialog, ItemPanel } from "./WorkPanel";
import { work, type BoardItem, type BoardView, type Me, type Sprint, type WorkStatus } from "./api";
import { COLUMNS, day, epicOf, message, pts } from "./work-common";

type Chip = "everyone" | "mine" | "bugs" | "tickets" | "blocked";
const CHIPS: { id: Chip; label: string }[] = [
  { id: "everyone", label: "Everyone" }, { id: "mine", label: "Mine" }, { id: "bugs", label: "Bugs" },
  { id: "tickets", label: "From tickets" }, { id: "blocked", label: "Blocked" },
];

function WorkCard({ i, canEdit, onOpen, onMove }: { i: BoardItem; canEdit: boolean; onOpen: () => void; onMove: (s: WorkStatus) => void }) {
  const epic = epicOf(i);
  return (
    <li className={`wcard ${i.kind}`} draggable={canEdit}
      onDragStart={(e: DragEvent) => { e.dataTransfer.setData("text/plain", i.id); e.dataTransfer.effectAllowed = "move"; }}>
      <div className="wmeta">
        {epic && <span className={`epic-tag${i.kind === "bug" && !i.projectName ? " bug" : ""}`}>{epic}</span>}
        <span className="muted">TD-{i.number}</span>
        {i.ticketNumber != null && <span className="chip">From ticket HELP-{i.ticketNumber}</span>}
        <span className="grow" />
        {i.points != null && <span className="chip">{pts(i.points)}</span>}
      </div>
      <button className="link title" onClick={onOpen}>{i.title}</button>
      <div className="wmeta">
        {i.blocks > 0 && <span className="muted">Blocks {i.blocks} {i.blocks === 1 ? "task" : "tasks"}</span>}
        {i.waitingDays !== null && <span className="muted">Waiting {i.waitingDays} {i.waitingDays === 1 ? "day" : "days"}</span>}
        {i.likelyCarryOver && <Pill tone="amber" dot={false}>Likely to carry over</Pill>}
        {i.status === "done" && i.doneAt && <span className="muted">Done {day(i.doneAt)}</span>}
        {i.status !== "done" && i.dueOn && <span className="muted">Due {day(i.dueOn)}</span>}
        <span className="grow" />
        {i.assigneeName ? <Avatar name={i.assigneeName} size={22} /> : <span className="muted" title="Unassigned">–</span>}
      </div>
      {canEdit && (
        <label className="move"><span className="sr">Move TD-{i.number} to</span>
          <select value={i.status} onChange={(e) => onMove(e.target.value as WorkStatus)}>
            {COLUMNS.map((c) => <option key={c.status} value={c.status}>{c.label}</option>)}
          </select>
        </label>
      )}
    </li>
  );
}

export function BoardScreen({ me, startNew = false }: { me: Me; startNew?: boolean }) {
  const canEdit = me.can.includes("work:edit");
  const [data, setData] = useState<BoardView | null>(null);
  const [chip, setChip] = useState<Chip>("everyone");
  const [byEpic, setByEpic] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(startNew && canEdit);
  const [live, setLive] = useState<Sprint[]>([]);

  const reload = useCallback(() => {
    work.board().then((d) => { setData(d); setError(""); }).catch((e) => setError(message(e)));
  }, []);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => { work.sprints().then((s) => setLive(s.filter((x) => x.status !== "completed")), () => undefined); }, [data?.sprint?.id]);

  async function move(id: string, status: WorkStatus) {
    const cur = data?.items.find((i) => i.id === id);
    if (!cur || cur.status === status) return;
    setData((d) => d && { ...d, items: d.items.map((i) => (i.id === id ? { ...i, status } : i)) });
    try { await work.update(id, { status }); } catch (e) { setError(message(e)); }
    reload();
  }

  async function complete() {
    const s = data?.sprint;
    if (!s) return;
    const open = (data?.items ?? []).filter((i) => i.status !== "done").length;
    const next = live.find((x) => x.status === "planned");
    const where = next ? `to ${next.name}` : "back to the backlog";
    if (!window.confirm(`Complete ${s.name}? ${open} unfinished item${open === 1 ? "" : "s"} move ${where}.`)) return;
    setError("");
    try { await work.complete(s.id, next?.id ?? "backlog"); setNotice(`${s.name} completed.`); } catch (e) { setError(message(e)); }
    reload();
  }

  if (!data && !error) return <p className="muted">Loading…</p>;
  const sprint = data?.sprint ?? null;
  const all = data?.items ?? [];
  const keep = (i: BoardItem) => chip === "mine" ? i.assigneeId === me.user.id : chip === "bugs" ? i.kind === "bug" : chip === "tickets" ? i.ticketNumber !== null : chip === "blocked" ? i.blocked : true;
  const shown = all.filter(keep);
  const carry = sprint ? all.filter((i) => sprint.carryOver.includes(i.id)) : [];
  const epics = [...new Set(shown.map((i) => epicOf(i) ?? "No epic"))].sort((a, b) => (a === "No epic" ? 1 : b === "No epic" ? -1 : a.localeCompare(b)));

  const column = (col: { status: WorkStatus; label: string }, items: BoardItem[], heading = true) => (
    <section key={col.status} className="col" aria-label={col.label}
      onDragOver={(e) => { if (canEdit) e.preventDefault(); }}
      onDrop={(e) => { e.preventDefault(); const id = e.dataTransfer.getData("text/plain"); if (id && canEdit) void move(id, col.status); }}>
      {heading && <h2>{col.label} <span className="muted">{items.length}</span></h2>}
      <ul>
        {items.map((i) => <WorkCard key={i.id} i={i} canEdit={canEdit} onOpen={() => setOpenId(i.id)} onMove={(s) => void move(i.id, s)} />)}
        {items.length === 0 && <li className="empty muted">Nothing here</li>}
      </ul>
    </section>
  );

  return (
    <>
      <PageHead
        title={sprint ? sprint.name : "Board"}
        subtitle={sprint ? `${day(sprint.startsOn)} to ${day(sprint.endsOn)}${sprint.day > 0 ? `, day ${sprint.day} of ${sprint.length}` : ""}${sprint.goal ? ` · ${sprint.goal}` : ""}` : "No sprint is running. Start one from the Backlog."}
        actions={canEdit && <>
          {sprint && <button className="secondary" onClick={() => void complete()}>Complete sprint</button>}
          <button className="primary" onClick={() => setAdding(true)}>Create</button>
        </>} />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {sprint && (
        <Card title={`${sprint.donePoints} of ${sprint.points} points done`} subtitle={`${sprint.doneItems} of ${sprint.items} items done`} className="sprint-card">
          <div className="sprint-pace">
            <div className="sprint-bar">
              <div className="pace-wrap">
                <ProgressBar value={sprint.donePoints} whole={sprint.points || 1} label="Points done" />
                {sprint.points > 0 && sprint.day > 0 && <span className="pace-mark" style={{ left: `${(sprint.paceLine / sprint.points) * 100}%` }} aria-hidden="true" />}
              </div>
              <p className="muted small">Pace line: {sprint.paceLine} of {sprint.points} points by today.</p>
              <p className="small">
                {sprint.expected === null
                  ? <span className="muted">Taper forecasts the finish from day 3.</span>
                  : <>Taper expects <strong>{sprint.expected} of {sprint.points} points</strong> to finish.{carry.length > 0 && <> {carry.map((c) => `TD-${c.number}`).join(", ")} {carry.length === 1 ? "is the one" : "are the ones"} likely to carry over.</>}</>}
              </p>
            </div>
            {sprint.burndown.length > 1 && <div className="sprint-burn"><Sparkline values={sprint.burndown} label="Points left each day" width={160} height={44} /><span className="muted small">Points left</span></div>}
          </div>
        </Card>
      )}
      {sprint && (
        <div className="board-tools">
          <div className="chips" role="group" aria-label="Show">
            {CHIPS.map((c) => <button key={c.id} type="button" className={`fchip${chip === c.id ? " on" : ""}`} aria-pressed={chip === c.id} onClick={() => setChip(c.id)}>{c.label}</button>)}
          </div>
          <label className="check"><input type="checkbox" checked={byEpic} onChange={(e) => setByEpic(e.target.checked)} /> Group by epic</label>
          <span className="muted small grow">Sorted by priority, then number</span>
        </div>
      )}
      {sprint && !byEpic && <div className="board">{COLUMNS.map((c) => column(c, shown.filter((i) => i.status === c.status)))}</div>}
      {sprint && byEpic && epics.map((e) => (
        <section key={e} className="epic-group" aria-label={`Epic ${e}`}>
          <h2>{e}</h2>
          <div className="board">{COLUMNS.map((c) => column(c, shown.filter((i) => (epicOf(i) ?? "No epic") === e && i.status === c.status)))}</div>
        </section>
      ))}
      {adding && <NewItemDialog sprints={live} onClose={() => setAdding(false)} onCreated={(i) => { setAdding(false); setNotice(`Created TD-${i.number}.`); reload(); }} />}
      {openId && <ItemPanel me={me} id={openId} onClose={() => setOpenId(null)} onChanged={reload} />}
    </>
  );
}
