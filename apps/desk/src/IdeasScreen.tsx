// Ideas and Make a decision (B4 slice 12) as the canvas draws them: the list
// with demand pills, score and status, and each idea on its own page with
// "Your decision", the score bars and the sum. The rules stay (decision 16):
// only partners and owners decide, never on their own idea or one they
// changed; declining needs a reason; approved and declined are final. The
// idea what-if ("If you approve") and "Ask a question" are left out (Dec 10,
// decision 40); linking tickets stays below the mock's content (decision 46).

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, ideas, type Idea, type IdeaStatus, type Me } from "./api";
import { Icon } from "./icons";
import { Card, PageHead, Pill, ProgressBar, type Tone } from "./kit";
import { PopMenu } from "./PopMenu";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const TABS: { id: IdeaStatus; label: string }[] = [
  { id: "needs_decision", label: "Needs a decision" }, { id: "approved", label: "Approved" }, { id: "parked", label: "Parked" }, { id: "declined", label: "Declined" },
];
const LABEL: Record<IdeaStatus, string> = { needs_decision: "Needs a decision", approved: "Approved", parked: "Parked", declined: "Declined" };
const TONE: Record<IdeaStatus, Tone> = { needs_decision: "amber", approved: "green", parked: "gray", declined: "red" };
const day = (iso: string) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** "6 tickets, 3 clients", "2 tickets, 1 client", "1 ticket" as the canvas words demand. */
export const demandText = (i: Pick<Idea, "demand">) => (i.demand.tickets === 0 ? "None yet"
  : i.demand.tickets === 1 ? "1 ticket" : `${plural(i.demand.tickets, "ticket")}, ${plural(i.demand.clients, "client")}`);
const weeksText = (w: number) => (w === 1 ? "1 week" : `${w} weeks`);
type Sort = "score" | "newest";

/** Whether this person may decide on this idea now (decision 16; the server also refuses one they changed). */
export function mayDecide(idea: Pick<Idea, "status" | "submittedBy">, me: Pick<Me, "can" | "user">): boolean {
  return me.can.includes("ideas:decide") && (idea.status === "needs_decision" || idea.status === "parked") && idea.submittedBy !== me.user.id;
}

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

/** "Your decision": approve, not now, or decline with a reason. */
function Decision({ idea, me, onChanged }: { idea: Idea; me: Me; onChanged: (i: Idea) => void }) {
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const can = mayDecide(idea, me);
  const decider = me.can.includes("ideas:decide");
  async function run(decision: "approve" | "park" | "decline") {
    setBusy(true); setError("");
    try { onChanged(await ideas.decide(idea.id, decision, decision === "decline" ? note : undefined)); }
    catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  const decided = idea.status !== "needs_decision" && idea.decidedByName;
  return (
    <Card title="Your decision" className="decision-card">
      {decided && (
        <p className="decided-line" role="status">
          {LABEL[idea.status]} by {idea.decidedByName} on {day(idea.decidedAt!)}{idea.decisionNote ? `: ${idea.decisionNote}` : ""}.
          {idea.workItemNumber ? ` Added to the backlog as TD-${idea.workItemNumber}.` : ""}
          {idea.status === "approved" || idea.status === "declined" ? " This is final." : ""}
        </p>
      )}
      {can && !declining && (
        <div className="decision-buttons">
          <button type="button" className="primary" disabled={busy} onClick={() => void run("approve")}>Approve and add to backlog</button>
          {idea.status === "needs_decision" && <button type="button" className="secondary" disabled={busy} onClick={() => void run("park")}>Not now</button>}
          <button type="button" className="secondary" disabled={busy} onClick={() => setDeclining(true)}>Decline</button>
        </div>
      )}
      {can && declining && (
        <form className="decision-buttons" onSubmit={(e) => { e.preventDefault(); void run("decline"); }}>
          <label>Why not? (the reason is kept with the idea)<textarea required rows={3} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} /></label>
          <button className="primary" disabled={busy || note.trim() === ""}>Decline this idea</button>
          <button type="button" className="link" onClick={() => setDeclining(false)}>Cancel</button>
        </form>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      <p className="muted small decision-note">
        {can ? `${idea.submittedByName} did not submit this idea, so you can approve it. One owner or partner approval is needed.${idea.status === "needs_decision" ? ` Approving adds a story of ${Math.max(1, Math.round(idea.weeks * 40))} hours to the backlog.` : ""}`
          : idea.status === "approved" || idea.status === "declined" ? "Approved and declined ideas are final."
          : decider && idea.submittedBy === me.user.id ? "You submitted this idea, so another partner or owner decides it."
          : "One owner or partner approval is needed. Nobody decides on their own idea."}
      </p>
    </Card>
  );
}

function ScoreCard({ idea }: { idea: Idea }) {
  const rows: [string, number][] = [["Reach", idea.reach], ["Impact", idea.impact], ["Sure", idea.sure]];
  return (
    <Card title="Score">
      <div className="score-bars">
        {rows.map(([k, v]) => (
          <div key={k} className="idea-bar"><span>{k}</span><ProgressBar value={v} whole={5} label={`${k}: ${v} of 5`} /><b>{v}</b></div>
        ))}
      </div>
      <div className="score-sum">
        <span>{idea.reach} reach × {idea.impact} impact × {idea.sure} sure ÷ {weeksText(idea.weeks)}</span>
        <b>{idea.score.toFixed(1)}</b>
      </div>
    </Card>
  );
}

/** The idea's own page: Make a decision. */
function IdeaPage({ idea, me, onBack, onChanged, onEdit }: { idea: Idea; me: Me; onBack: () => void; onChanged: (i: Idea) => void; onEdit: () => void }) {
  const [add, setAdd] = useState("");
  const [error, setError] = useState("");
  const open = idea.status === "needs_decision" || idea.status === "parked";
  const canEdit = me.can.includes("plan:edit") && open;
  async function run(f: () => Promise<Idea>) { setError(""); try { onChanged(await f()); } catch (e) { setError(message(e)); } }
  return (
    <>
      <PageHead crumb={<button className="link" onClick={onBack}>Ideas</button>} title={idea.title}
        subtitle={`Idea submitted by ${idea.submittedByName} on ${day(idea.createdAt)}`}
        actions={<>
          {mayDecide(idea, me) && <Pill tone="amber">Waiting on you</Pill>}
          {!mayDecide(idea, me) && <Pill tone={TONE[idea.status]}>{LABEL[idea.status]}</Pill>}
          {canEdit && <button type="button" className="secondary" onClick={onEdit}>Edit idea</button>}
        </>} />
      {error && <p role="alert" className="error">{error}</p>}
      <div className="split-main idea-split">
        <div className="main-stack">
          <section className="kit-card idea-body" aria-label="The idea">
            <div><h3>The problem</h3><p>{idea.problem}</p></div>
            {idea.build && <div><h3>What we would build</h3><p>{idea.build}</p></div>}
            {idea.doneWhen && <div><h3>It is done when</h3><p>{idea.doneWhen}</p></div>}
            <div>
              <h3>What clients said</h3>
              {idea.tickets.length === 0 ? <p className="muted">No tickets linked yet.</p> : (
                <ul className="quotes">{idea.tickets.map((t) => <li key={t.number}>{t.company} asked: “{t.subject}” <span className="muted">HELP-{t.number}</span></li>)}</ul>
              )}
            </div>
          </section>
        </div>
        <div className="side-stack">
          <Decision idea={idea} me={me} onChanged={onChanged} />
          <ScoreCard idea={idea} />
        </div>
      </div>
      {canEdit && (
        <Card className="below-mock" title="Linked tickets" subtitle="Demand comes from the client tickets linked here. Staff link them by number.">
          {idea.tickets.length > 0 && (
            <ul className="plain">{idea.tickets.map((t) => <li key={t.number}>HELP-{t.number} {t.subject} <span className="muted">({t.company})</span>{" "}
              <button className="link" onClick={() => run(() => ideas.setTickets(idea.id, { remove: [t.number] }))}>Remove</button></li>)}</ul>
          )}
          <form className="link-ticket" onSubmit={(e) => { e.preventDefault(); const n = Number(add.trim().replace(/^(#|help-)/i, "")); if (!Number.isInteger(n) || n < 1) { setError("Enter a ticket number."); return; } void run(() => ideas.setTickets(idea.id, { add: [n] })).then(() => setAdd("")); }}>
            <input aria-label="Ticket number" value={add} placeholder="Ticket number" onChange={(e) => setAdd(e.target.value)} style={{ width: "9rem" }} /><button className="secondary">Link ticket</button>
          </form>
        </Card>
      )}
    </>
  );
}

export function IdeasScreen({ me, startNew = false, openFirst = null }: { me: Me; startNew?: boolean; openFirst?: string | null }) {
  const [rows, setRows] = useState<Idea[] | null>(null);
  const [tab, setTab] = useState<IdeaStatus>("needs_decision");
  const [sort, setSort] = useState<Sort>("score");
  const [open, setOpen] = useState<string | null>(openFirst);
  const [form, setForm] = useState<"new" | "edit" | null>(startNew && me.can.includes("plan:edit") ? "new" : null);
  const [error, setError] = useState("");

  const load = useCallback(async () => { try { setRows(await ideas.list()); } catch (e) { setError(message(e)); setRows([]); } }, []);
  useEffect(() => { void load(); }, [load]);

  const [current, setCurrent] = useState<Idea | null>(null);
  useEffect(() => {
    if (!open) { setCurrent(null); return; }
    let live = true;
    ideas.get(open).then((i) => { if (live) setCurrent(i); }, (e) => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [open, rows]);
  const count = (s: IdeaStatus) => (rows ?? []).filter((i) => i.status === s).length;
  const saved = (i: Idea) => { setForm(null); setOpen(i.id); setTab(i.status); void load(); };

  if (form === "edit" && current) return <Form existing={current} onCancel={() => setForm(null)} onSaved={saved} />;
  if (open && form === null) {
    if (!current || current.id !== open) return <><div className="crumb"><button className="link" onClick={() => setOpen(null)}>Ideas</button></div>{error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>}</>;
    return <IdeaPage key={`${current.id}-${current.version}`} idea={current} me={me} onBack={() => setOpen(null)} onEdit={() => setForm("edit")}
      onChanged={(i) => { setCurrent(i); setTab(i.status); void load(); }} />;
  }

  const shown = (rows ?? []).filter((i) => i.status === tab)
    .sort((a, b) => (sort === "score" ? b.score - a.score : 0) || b.createdAt.localeCompare(a.createdAt));
  return (
    <>
      <PageHead title="Ideas" subtitle="Score is reach × impact × how sure we are, divided by weeks of work"
        actions={<>
          <PopMenu label={`Sort: ${sort}`} className="range-menu" align="down" button={<span className="range-button"><Icon name="filter" size={16} />Sort: {sort}</span>}>
            {(close) => <>
              <button type="button" role="menuitem" aria-current={sort === "score"} onClick={() => { close(); setSort("score"); }}>Score, highest first</button>
              <button type="button" role="menuitem" aria-current={sort === "newest"} onClick={() => { close(); setSort("newest"); }}>Newest first</button>
            </>}
          </PopMenu>
          {me.can.includes("plan:edit") && <button className="primary icon-text" onClick={() => setForm("new")}><Icon name="plus" size={16} color="#fff" />Add idea</button>}
        </>} />
      {error && <p role="alert" className="error">{error}</p>}
      {form === "new" && <Form existing={null} onCancel={() => setForm(null)} onSaved={saved} />}
      <div className="tabs" role="tablist">
        {TABS.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "tab on" : "tab"} onClick={() => setTab(t.id)}>{t.label} {rows && count(t.id)}</button>)}
      </div>
      {rows === null ? <p className="muted">Loading…</p> : shown.length === 0 ? <p className="muted">Nothing here.</p> : (
        <div className="kit-card flush"><div className="table-scroll"><table className="ideas-table">
          <thead><tr><th>Idea</th><th>Demand from tickets</th><th className="num">Reach</th><th className="num">Impact</th><th className="num">Sure</th><th className="num">Weeks</th><th className="num">Score</th><th>Status</th></tr></thead>
          <tbody>{shown.map((i) => (
            <tr key={i.id}>
              <td><button className="link left idea-name" onClick={() => { setOpen(i.id); setForm(null); }}>{i.title}</button><div className="muted small">{i.submittedByName}, {day(i.createdAt)}</div></td>
              <td><Pill tone={i.demand.clients >= 2 ? "indigo" : "gray"} dot={false}>{demandText(i)}</Pill></td>
              <td className="num">{i.reach}</td><td className="num">{i.impact}</td><td className="num">{i.sure}</td><td className="num">{i.weeks}</td>
              <td className="num"><strong className="idea-score">{i.score.toFixed(1)}</strong></td>
              <td><span className="idea-status"><Pill tone={TONE[i.status]}>{LABEL[i.status]}</Pill>
                {mayDecide(i, me) && <button type="button" className="primary small-btn" onClick={() => { setOpen(i.id); setForm(null); }}>Decide</button>}</span></td>
            </tr>))}</tbody>
        </table></div></div>
      )}
    </>
  );
}
