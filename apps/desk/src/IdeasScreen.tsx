import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, ideas, type Idea, type IdeaStatus, type Me } from "./api";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const TABS: { id: IdeaStatus; label: string }[] = [
  { id: "needs_decision", label: "Needs a decision" }, { id: "approved", label: "Approved" }, { id: "parked", label: "Parked" }, { id: "declined", label: "Declined" },
];
const LABEL: Record<IdeaStatus, string> = { needs_decision: "Needs a decision", approved: "Approved", parked: "Parked", declined: "Declined" };
const day = (iso: string) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
const demand = (i: Idea) => (i.demand.tickets === 0 ? "None yet" : `${i.demand.tickets} ticket${i.demand.tickets === 1 ? "" : "s"}, ${i.demand.clients} client${i.demand.clients === 1 ? "" : "s"}`);

function Rating({ label, value, set }: { label: string; value: number; set: (n: number) => void }) {
  return <label>{label}<select value={value} onChange={(e) => set(Number(e.target.value))}>{[1, 2, 3, 4, 5].map((n) => <option key={n}>{n}</option>)}</select></label>;
}

function Form({ existing, onCancel, onSaved }: { existing: Idea | null; onCancel: () => void; onSaved: (i: Idea) => void }) {
  const [id] = useState(() => existing?.id ?? crypto.randomUUID());
  const [title, setTitle] = useState(existing?.title ?? "");
  const [problem, setProblem] = useState(existing?.problem ?? "");
  const [build, setBuild] = useState(existing?.build ?? "");
  const [doneWhen, setDoneWhen] = useState(existing?.doneWhen ?? "");
  const [reach, setReach] = useState(existing?.reach ?? 3);
  const [impact, setImpact] = useState(existing?.impact ?? 3);
  const [sure, setSure] = useState(existing?.sure ?? 3);
  const [weeks, setWeeks] = useState(String(existing?.weeks ?? 2));
  const [tickets, setTickets] = useState("");
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    const fields = { title, problem, build: build.trim() || null, doneWhen: doneWhen.trim() || null, reach, impact, sure, weeks: Number(weeks) };
    try {
      if (existing) onSaved(await ideas.update(id, { ...fields, expectedVersion: existing.version }));
      else {
        const nums = tickets.replace(/help-/gi, "").split(/[\s,#]+/).filter(Boolean).map(Number);
        if (nums.some((n) => !Number.isInteger(n) || n < 1)) { setError("Ticket numbers are whole numbers, like 12 or HELP-12."); return; }
        onSaved(await ideas.create({ id, ...fields, ticketNumbers: nums }));
      }
    } catch (err) { setError(message(err)); }
  }
  return (
    <form className="panel" onSubmit={submit} style={{ display: "grid", gap: ".75rem" }}>
      <h2 style={{ margin: 0 }}>{existing ? "Edit idea" : "Add an idea"}</h2>
      <label>Idea<input required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label>The problem<textarea required rows={3} value={problem} onChange={(e) => setProblem(e.target.value)} /></label>
      <label>What we would build<textarea rows={2} value={build} onChange={(e) => setBuild(e.target.value)} /></label>
      <label>It is done when<textarea rows={2} value={doneWhen} onChange={(e) => setDoneWhen(e.target.value)} /></label>
      <div className="row">
        <Rating label="Reach (1-5)" value={reach} set={setReach} /><Rating label="Impact (1-5)" value={impact} set={setImpact} /><Rating label="Sure (1-5)" value={sure} set={setSure} />
        <label>Weeks of work<input type="number" min="0.1" max="25" step="0.1" required value={weeks} onChange={(e) => setWeeks(e.target.value)} style={{ width: "5rem" }} /></label>
      </div>
      {!existing && <label>Tickets that ask for it (numbers, optional)<input value={tickets} placeholder="12, 15" onChange={(e) => setTickets(e.target.value)} /></label>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary">{existing ? "Save" : "Add idea"}</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function Detail({ idea, me, onChanged, onEdit }: { idea: Idea; me: Me; onChanged: (i: Idea) => void; onEdit: () => void }) {
  const [note, setNote] = useState("");
  const [add, setAdd] = useState("");
  const [error, setError] = useState("");
  const open = idea.status === "needs_decision" || idea.status === "parked";
  const canEdit = me.can.includes("plan:edit") && open;
  const canDecide = me.can.includes("ideas:decide") && open && idea.submittedByName !== me.user.name;

  async function run(f: () => Promise<Idea>) { setError(""); try { onChanged(await f()); } catch (e) { setError(message(e)); } }
  return (
    <div className="panel">
      <div className="row"><h2 style={{ margin: 0 }}>{idea.title}</h2><span className="grow" /><span className="status">{LABEL[idea.status]}</span></div>
      <p className="muted small">Submitted by {idea.submittedByName} on {day(idea.createdAt)}</p>
      <h3>The problem</h3><p>{idea.problem}</p>
      {idea.build && <><h3>What we would build</h3><p>{idea.build}</p></>}
      {idea.doneWhen && <><h3>It is done when</h3><p>{idea.doneWhen}</p></>}
      <h3>What clients said</h3>
      {idea.tickets.length === 0 ? <p className="muted">No tickets linked yet.</p> : <ul>{idea.tickets.map((t) => <li key={t.number}>HELP-{t.number} {t.subject} <span className="muted">({t.company})</span>{canEdit && <>{" "}<button className="link" onClick={() => run(() => ideas.setTickets(idea.id, { remove: [t.number] }))}>Remove</button></>}</li>)}</ul>}
      {canEdit && <form className="inline-form" onSubmit={(e) => { e.preventDefault(); const n = Number(add.trim().replace(/^(#|help-)/i, "")); if (!Number.isInteger(n) || n < 1) { setError("Enter a ticket number."); return; } void run(() => ideas.setTickets(idea.id, { add: [n] })).then(() => setAdd("")); }}>
        <input value={add} placeholder="Ticket number" onChange={(e) => setAdd(e.target.value)} style={{ width: "8rem" }} /> <button className="secondary">Link ticket</button>
      </form>}
      <h3>Score</h3>
      <p>{idea.reach} reach × {idea.impact} impact × {idea.sure} sure ÷ {idea.weeks} weeks = <strong>{idea.score.toFixed(1)}</strong></p>
      {idea.status !== "needs_decision" && idea.decidedByName && <p className="muted small">{LABEL[idea.status]} by {idea.decidedByName} on {day(idea.decidedAt!)}{idea.decisionNote ? `: ${idea.decisionNote}` : ""}{idea.workItemNumber ? `. Added to the backlog as TD-${idea.workItemNumber}.` : ""}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {canEdit && <p><button className="secondary" onClick={onEdit}>Edit idea</button></p>}
      {open && me.can.includes("ideas:decide") && idea.submittedByName === me.user.name && <p className="muted small">You submitted this idea, so another partner or owner decides it.</p>}
      {canDecide && (
        <div className="why">
          <h3 style={{ marginTop: 0 }}>Your decision</h3>
          <label>Note (needed to decline)<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
          <div className="row">
            <button className="primary" onClick={() => run(() => ideas.decide(idea.id, "approve", note))}>Approve and add to backlog</button>
            {idea.status === "needs_decision" && <button className="secondary" onClick={() => run(() => ideas.decide(idea.id, "park", note))}>Not now</button>}
            <button className="secondary" onClick={() => run(() => ideas.decide(idea.id, "decline", note))}>Decline</button>
          </div>
          <p className="muted small">Approving adds a story of {Math.round(idea.weeks * 40)} hours to the backlog. Approved and declined ideas are final.</p>
        </div>
      )}
    </div>
  );
}

export function IdeasScreen({ me, startNew = false, openFirst = null }: { me: Me; startNew?: boolean; openFirst?: string | null }) {
  const [rows, setRows] = useState<Idea[] | null>(null);
  const [tab, setTab] = useState<IdeaStatus>("needs_decision");
  const [open, setOpen] = useState<string | null>(openFirst);
  const [form, setForm] = useState<"new" | "edit" | null>(startNew && me.can.includes("plan:edit") ? "new" : null);
  const [error, setError] = useState("");

  const load = useCallback(async () => { try { setRows(await ideas.list()); } catch (e) { setError(message(e)); setRows([]); } }, []);
  useEffect(() => { void load(); }, [load]);

  const shown = (rows ?? []).filter((i) => i.status === tab);
  const [current, setCurrent] = useState<Idea | null>(null);
  useEffect(() => {
    if (!open) { setCurrent(null); return; }
    let live = true;
    ideas.get(open).then((i) => { if (live) setCurrent(i); }, (e) => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [open, rows]);
  const count = (s: IdeaStatus) => (rows ?? []).filter((i) => i.status === s).length;
  const saved = (i: Idea) => { setForm(null); setOpen(i.id); setTab(i.status); void load(); };

  return (
    <>
      <div className="row"><h1 style={{ margin: 0 }}>Ideas</h1><span className="grow" />
        {me.can.includes("plan:edit") && <button className="primary" onClick={() => setForm("new")}>Add idea</button>}</div>
      <p className="muted">Score is reach × impact × how sure we are, divided by weeks of work. Demand comes from the tickets linked to each idea.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {form === "new" && <Form existing={null} onCancel={() => setForm(null)} onSaved={saved} />}
      {form === "edit" && current && <Form existing={current} onCancel={() => setForm(null)} onSaved={saved} />}
      <div className="tabs" role="tablist">
        {TABS.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "tab on" : "tab"} onClick={() => { setTab(t.id); setOpen(null); }}>{t.label} {rows && count(t.id)}</button>)}
      </div>
      {rows === null ? <p className="muted">Loading…</p> : shown.length === 0 ? <p className="muted">Nothing here.</p> : (
        <div className="table-scroll"><table>
          <thead><tr><th>Idea</th><th>Demand from tickets</th><th>Reach</th><th>Impact</th><th>Sure</th><th>Weeks</th><th>Score</th></tr></thead>
          <tbody>{shown.map((i) => (
            <tr key={i.id} className={i.id === open ? "selected" : ""}>
              <td><button className="link left" onClick={() => { setOpen(i.id); setForm(null); }}>{i.title}</button><div className="muted small">{i.submittedByName}, {day(i.createdAt)}</div></td>
              <td>{demand(i)}</td><td>{i.reach}</td><td>{i.impact}</td><td>{i.sure}</td><td>{i.weeks}</td><td><strong>{i.score.toFixed(1)}</strong></td>
            </tr>))}</tbody>
        </table></div>
      )}
      {current && form === null && <Detail key={`${current.id}-${current.version}`} idea={current} me={me} onEdit={() => setForm("edit")} onChanged={(i) => { setTab(i.status); setOpen(i.id); void load(); }} />}
    </>
  );
}
