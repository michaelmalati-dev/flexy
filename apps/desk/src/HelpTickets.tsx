// Help tickets and the ticket page, as the team sees them (B4 slice 3), from
// the canvas artboards "Help tickets" and "Ticket detail". The team names a
// ticket HELP-n (decision 45); the client's own number (decision 33) stays
// beside it. A client's screens are in TicketsScreen.tsx (slice 11).

import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, ticketsApi, work, type Me, type Priority, type Ticket, type TicketDetail, type TicketStatus } from "./api";
import { Icon } from "./icons";
import { Avatar, BarChart, Card, PageHead, Pill, type Tone } from "./kit";
import { Suggestions } from "./Suggestions";
import { companyDay } from "./today";
import { Composer, NewTicket } from "./TicketsScreen";
import { wholeMoney } from "./clientRate";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const PRIORITIES: Priority[] = ["highest", "high", "medium", "low"];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const helpKey = (n: number) => `HELP-${n}`;

// ---- words shared by the list and the page ------------------------------------

/** "38 min", "1 hour", "19 hours", "2 days". */
export function span(ms: number): string {
  const min = Math.max(1, Math.round(Math.abs(ms) / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} ${h === 1 ? "hour" : "hours"}`;
  const d = Math.round(h / 24);
  return `${d} ${d === 1 ? "day" : "days"}`;
}

/** "2h ago", "1d ago", "just now". */
export function ago(iso: string, now = Date.now()): string {
  const min = Math.round((now - new Date(iso).getTime()) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

/** Where the ticket stands for the team, as the canvas names it. */
export function statusOf(t: Ticket): { label: string; tone: Tone } {
  if (t.status === "resolved") return { label: "Resolved", tone: "green" };
  if (t.status === "closed") return { label: "Closed", tone: "gray" };
  if (t.status === "waiting_on_client") return { label: "Waiting", tone: "gray" };
  if ((t.devActive ?? 0) > 0) return { label: "In dev", tone: "gray" };
  if ((t.devOpen ?? 0) > 0) return { label: "Escalated", tone: "amber" };
  return t.status === "new" ? { label: "New", tone: "indigo" } : { label: "Open", tone: "indigo" };
}

/** The ticket's clock: the reply target until the first reply, then the fix target; paused while it waits on the client. */
export function clockOf(t: Ticket, now = Date.now()): { text: string; tone: Tone } {
  if (t.status === "waiting_on_client") return { text: "Waiting on client, paused", tone: "gray" };
  if (t.status === "resolved" || t.status === "closed") return { text: t.fixOverdue ? "Fixed late" : "Fixed on time", tone: t.fixOverdue ? "amber" : "green" };
  const replying = !t.firstResponseAt;
  const due = new Date((replying ? t.replyDueAt : t.fixDueAt) ?? now).getTime() - now;
  const what = replying ? "Reply" : "Fix";
  if (due < 0) return { text: `${what} ${span(due)} late`, tone: "red" };
  return { text: `${what} due in ${span(due)}`, tone: due < 3_600_000 ? "amber" : "green" };
}

function PriorityCell({ p }: { p: Priority }) {
  return <span className={`prio-cell prio ${p}`}><Icon name={p === "low" ? "arrowDown" : "arrowUp"} size={14} />{cap(p)}</span>;
}

// ---- Help tickets -----------------------------------------------------------------

type Tab = "open" | "mine" | "late" | "waiting" | "escalated" | "resolved" | "all";
const OPEN: TicketStatus[] = ["new", "open", "waiting_on_client"];

export function HelpTicketList({ me, onOpen, startNew = false }: { me: Me; onOpen: (id: string) => void; startNew?: boolean }) {
  const canEdit = me.can.includes("tickets:reply");
  const [all, setAll] = useState<Ticket[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState<Tab>("open");
  const [adding, setAdding] = useState(startNew && canEdit);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [team, setTeam] = useState<{ id: string; name: string }[]>([]);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    ticketsApi.list({ view: "all" }).then((t) => { setAll(t); setError(""); }).catch((e) => setError(message(e)));
  }, []);
  useEffect(() => { reload(); }, [reload]);
  // The people a ticket can go to: the team list the ticket page uses.
  useEffect(() => {
    const first = all?.[0];
    if (!first || team.length || !canEdit) return;
    ticketsApi.get(first.id).then((d) => setTeam(d.team ?? []), () => {});
  }, [all, team.length, canEdit]);

  const open = useMemo(() => (all ?? []).filter((t) => OPEN.includes(t.status)), [all]);
  const late = (t: Ticket) => !!(t.replyOverdue || t.fixOverdue);
  const tabs: { id: Tab; label: string; rows: Ticket[] }[] = [
    { id: "open", label: "All open", rows: open },
    { id: "mine", label: "Mine", rows: open.filter((t) => t.assigneeId === me.user.id) },
    { id: "late", label: "Late", rows: open.filter((t) => t.status !== "waiting_on_client" && late(t)) },
    { id: "waiting", label: "Waiting", rows: open.filter((t) => t.status === "waiting_on_client") },
    { id: "escalated", label: "Escalated", rows: open.filter((t) => (t.devOpen ?? 0) > 0) },
  ];
  const views: { id: Tab; label: string; rows: Ticket[] }[] = [
    { id: "resolved", label: "Resolved", rows: (all ?? []).filter((t) => !OPEN.includes(t.status)) },
    { id: "all", label: "All tickets", rows: all ?? [] },
  ];
  const shown = [...tabs, ...views].find((x) => x.id === tab)!.rows;
  const lateCount = tabs[2]!.rows.length;

  // Tickets opened on each of the last 7 days, in the company's days, today last.
  const today = companyDay();
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(Date.parse(`${today}T12:00:00Z`) - (6 - i) * 86_400_000).toISOString().slice(0, 10);
    const name = new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
    return { day: d, label: i === 6 ? name : name.charAt(0), value: (all ?? []).filter((t) => companyDay(new Date(t.createdAt)) === d).length };
  });

  async function bulk(what: string, patch: Parameters<typeof ticketsApi.update>[1]) {
    setBusy(true); setError(""); setNotice("");
    let done = 0;
    try {
      for (const id of picked) { await ticketsApi.update(id, patch); done++; }
      setNotice(`${what} ${done} ${done === 1 ? "ticket" : "tickets"}.`);
      setPicked(new Set());
    } catch (e) { setError(`${done ? `${what} ${done}, then: ` : ""}${message(e)}`); } finally { setBusy(false); reload(); }
  }
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allPicked = shown.length > 0 && shown.every((t) => picked.has(t.id));

  return (
    <>
      <PageHead title="Help tickets"
        subtitle={all ? `${open.length} open, ${lateCount} late` : " "}
        actions={(
          <>
            <label className="views-select">
              <Icon name="filter" size={16} />
              <span className="sr">Views</span>
              <select aria-label="Views" value={views.some((v) => v.id === tab) ? tab : ""} onChange={(e) => { setTab((e.target.value || "open") as Tab); setPicked(new Set()); }}>
                <option value="">Views</option>
                {views.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
              </select>
            </label>
            {canEdit && <button className="primary" onClick={() => setAdding(!adding)}>{adding ? "Cancel" : <><Icon name="plus" size={16} />Create ticket</>}</button>}
          </>
        )} />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {adding && <NewTicket me={me} onCreated={(t) => { setAdding(false); onOpen(t.id); }} />}
      <div className="tabs" role="tablist" aria-label="Which tickets">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "tab on" : "tab"} onClick={() => { setTab(t.id); setPicked(new Set()); }}>
            {t.label} <span className="tab-count">{t.rows.length}</span>
          </button>
        ))}
        {views.some((v) => v.id === tab) && <button role="tab" aria-selected className="tab on">{views.find((v) => v.id === tab)!.label} <span className="tab-count">{shown.length}</span></button>}
      </div>
      <div className="tickets-top">
        <Suggestions screen="tickets" />
        <Card title="Tickets per day" subtitle="Last 7 days" className="per-day">
          <BarChart values label="Tickets opened on each of the last 7 days" height={150}
            bars={days.map((d, i) => ({ label: d.label, value: d.value, ...(i === 6 ? { colour: "#D97706" } : {}) }))} />
        </Card>
      </div>
      {canEdit && picked.size > 0 && (
        <div className="bulk-bar" role="group" aria-label="Selected tickets">
          <strong>{picked.size} selected</strong>
          <select aria-label="Assign" className="btn-select" disabled={busy} value="" onChange={(e) => { const v = e.target.value; if (v) void bulk("Assigned", { assigneeId: v === "-" ? null : v }); }}>
            <option value="">Assign</option>
            <option value="-">Nobody</option>
            {team.map((m) => <option key={m.id} value={m.id}>{m.name}{m.id === me.user.id ? " (you)" : ""}</option>)}
          </select>
          <select aria-label="Set priority" className="btn-select" disabled={busy} value="" onChange={(e) => { const v = e.target.value as Priority; if (v) void bulk("Set the priority of", { priority: v }); }}>
            <option value="">Set priority</option>
            {PRIORITIES.map((p) => <option key={p} value={p}>{cap(p)}</option>)}
          </select>
          <button className="secondary" disabled={busy} onClick={() => void bulk("Closed", { status: "closed" })}>Close</button>
        </div>
      )}
      {all === null && !error ? <p className="muted">Loading…</p> : (
        <section className="kit-card flush"><div className="table-scroll"><table className="help-table">
          <thead>
            <tr>
              {canEdit && <th className="pick"><label className="tap"><input type="checkbox" aria-label="Select every ticket shown" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(shown.map((t) => t.id)))} /></label></th>}
              <th>Key</th><th>Subject</th><th>Priority</th><th>Clock</th><th>Owner</th><th>Status</th><th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((t) => {
              const clock = clockOf(t);
              const st = statusOf(t);
              return (
                <tr key={t.id}>
                  {canEdit && <td className="pick"><label className="tap"><input type="checkbox" aria-label={`Select ${helpKey(t.number)}`} checked={picked.has(t.id)} onChange={() => toggle(t.id)} /></label></td>}
                  <td className="muted key" title={`${t.companyName} sees it as #${t.clientNumber}`}>{helpKey(t.number)}</td>
                  <td className="subject">
                    <button className="link left" onClick={() => onOpen(t.id)}>{t.subject}</button>
                    <div className="muted small">{t.companyName}</div>
                  </td>
                  <td><PriorityCell p={t.priority} /></td>
                  <td><span className={`clock tone-${clock.tone}`}><Icon name="clock" size={14} />{clock.text}</span></td>
                  <td>{t.assigneeName ? <Avatar name={t.assigneeName} seed={t.assigneeId ?? t.assigneeName} size={26} /> : <span className="muted">None</span>}</td>
                  <td><Pill tone={st.tone}>{st.label}</Pill></td>
                  <td className="muted">{ago(t.updatedAt)}</td>
                </tr>
              );
            })}
            {shown.length === 0 && <tr><td colSpan={8} className="muted">No tickets here.</td></tr>}
          </tbody>
        </table></div></section>
      )}
    </>
  );
}

// ---- the ticket page ----------------------------------------------------------------

const WORK_STATE: Record<string, string> = { todo: "To do", in_progress: "In progress", review: "In review", done: "Done" };

export function HelpTicketPage({ me, id, onBack }: { me: Me; id: string; onBack: () => void }) {
  const [d, setD] = useState<TicketDetail | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    ticketsApi.get(id).then((x) => { setD(x); setError(""); }).catch((e) => setError(message(e)));
  }, [id]);
  useEffect(() => {
    reload();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") reload(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [reload]);

  async function run(fn: () => Promise<unknown>, done: string) {
    setBusy(true); setError(""); setNotice("");
    try { await fn(); setNotice(done); reload(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }

  const back = <button className="link" onClick={onBack}>Help tickets</button>;
  if (!d) return (
    <>
      <div className="crumb">{back}</div>
      {error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>}
    </>
  );
  const t = d.ticket;
  const canEdit = me.can.includes("tickets:reply");
  const canEscalate = me.can.includes("work:edit");
  const clock = clockOf(t);
  const done = t.status === "resolved" || t.status === "closed";
  const linked = d.work ?? [];
  const cust = d.customer;

  return (
    <>
      <PageHead crumb={back} title={t.subject}
        subtitle={`${helpKey(t.number)} from ${t.companyName}, their #${t.clientNumber}. Opened ${ago(t.createdAt)}`}
        actions={(
          <>
            <Pill tone={clock.tone}>{clock.text}</Pill>
            {canEdit && (
              <select aria-label="Assign" className="btn-select" disabled={busy} value="" onChange={(e) => {
                const v = e.target.value; if (!v) return;
                void run(() => ticketsApi.update(t.id, { assigneeId: v === "-" ? null : v }), v === "-" ? "Unassigned." : `Assigned to ${d.team?.find((m) => m.id === v)?.name ?? "them"}.`);
              }}>
                <option value="">{t.assigneeName ? `Assign (${t.assigneeName})` : "Assign"}</option>
                <option value="-">Nobody</option>
                {(d.team ?? []).map((m) => <option key={m.id} value={m.id}>{m.name}{m.id === me.user.id ? " (you)" : ""}</option>)}
              </select>
            )}
            {canEdit && (done
              ? <button className="secondary" disabled={busy} onClick={() => void run(() => ticketsApi.update(t.id, { status: "open" }), "Reopened.")}><Icon name="undo" size={16} />Reopen</button>
              : <button className="secondary" disabled={busy} onClick={() => void run(() => ticketsApi.update(t.id, { status: "resolved" }), "Resolved.")}><Icon name="check" size={16} />Resolve</button>)}
          </>
        )} />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className="ticket-layout help">
        <div className="stack">
          <ol className="chat" aria-label="Conversation">
            {d.messages.map((m) => {
              const internal = m.visibility === "internal";
              return (
                <li key={m.id} className={`msg-card${internal ? " internal" : ""}`}>
                  {internal ? <span className="msg-lock" aria-hidden="true"><Icon name="lock" size={16} /></span> : <Avatar name={m.fromTeam ? m.authorName : t.companyName} size={30} max={1} />}
                  <div className="msg-main">
                    <div className="msg-head">
                      <strong>{internal ? `${m.authorName}, internal note` : m.fromTeam ? m.authorName : `${m.authorName}, ${t.companyName}`}</strong>
                      <span className="muted small">{ago(m.createdAt)}</span>
                    </div>
                    {internal && <div className="msg-only">Only your team sees this</div>}
                    <div className="body">{m.body}</div>
                  </div>
                </li>
              );
            })}
          </ol>
          <Composer me={me} ticket={t} onSent={reload} />
        </div>
        <aside className="stack">
          {cust && (
            <Card className="cust-card">
              <div className="cust-head"><Avatar name={cust.name} size={40} max={1} /><div><strong>{cust.name}</strong>
                {cust.plan && <div className="muted small">{cust.plan.name} plan, {wholeMoney(cust.plan.monthlyCents)} a month</div>}</div></div>
              <dl className="facts">
                {cust.since && <><dt>Customer since</dt><dd>{new Date(`${cust.since}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}</dd></>}
                <dt>Open tickets</dt><dd>{cust.openTickets}</dd>
                <dt>Last 90 days</dt><dd>{cust.last90} {cust.last90 === 1 ? "ticket" : "tickets"}{cust.last90Escalated ? `, ${cust.last90Escalated} escalated` : ""}</dd>
              </dl>
            </Card>
          )}
          <Card title="Details">
            <dl className="facts">
              <dt>Priority</dt>
              <dd>{canEdit
                ? <select aria-label="Priority" value={t.priority} disabled={busy} onChange={(e) => void run(() => ticketsApi.update(t.id, { priority: e.target.value as Priority }), `Priority is now ${e.target.value}.`)}>
                    {PRIORITIES.map((p) => <option key={p} value={p}>{cap(p)}</option>)}
                  </select>
                : cap(t.priority)}</dd>
              <dt>Status</dt>
              <dd>{canEdit
                ? <select aria-label="Status" value={t.status} disabled={busy} onChange={(e) => void run(() => ticketsApi.update(t.id, { status: e.target.value as TicketStatus }), "Status changed.")}>
                    {t.status === "new" && <option value="new">New</option>}
                    <option value="open">Open</option><option value="waiting_on_client">Waiting on client</option><option value="resolved">Resolved</option><option value="closed">Closed</option>
                  </select>
                : statusOf(t).label}</dd>
              <dt>Reply target</dt><dd>{replyTarget(t)}</dd>
              <dt>Fix target</dt><dd>{fixTarget(t)}</dd>
            </dl>
            {(d.events ?? []).length > 0 && (
              <details>
                <summary>History ({d.events!.length})</summary>
                <ul className="history">
                  {d.events!.map((e, i) => <li key={i}><strong>{e.actorName}</strong> changed {e.kind} from {e.from ?? (e.kind === "assignee" ? "nobody" : "none")} to {e.to ?? (e.kind === "assignee" ? "nobody" : "none")} <span className="muted">· {ago(e.createdAt)}</span></li>)}
                </ul>
              </details>
            )}
          </Card>
          <Card title="Dev work">
            {linked.length === 0 && <p className="muted small" style={{ margin: 0 }}>Nothing linked yet.</p>}
            {linked.map((w) => (
              <div key={w.id} className="dev-item">
                <strong>TD-{w.number}</strong>
                <p className="small" style={{ margin: ".2rem 0" }}>{cap(w.kind)}: {w.title}. {WORK_STATE[w.status] ?? w.status} and linked to this ticket.</p>
                {canEscalate && <button className="link" disabled={busy} onClick={() => void run(() => work.unlinkTicket(w.id, t.id), `Unlinked. TD-${w.number} stays in the backlog.`)}>Undo</button>}
              </div>
            ))}
            {canEscalate && linked.length === 0 && (
              <button className="primary wide" disabled={busy} onClick={() => void run(async () => {
                const w = await work.create({ id: crypto.randomUUID(), title: t.subject, kind: "bug", priority: t.priority, ticketNumber: t.number });
                return w;
              }, "Escalated. The work item is in the backlog and linked to this ticket.")}>Escalate to dev</button>
            )}
          </Card>
        </aside>
      </div>
    </>
  );
}

const at = (iso: string) => new Date(iso).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
function replyTarget(t: Ticket): string {
  if (t.firstResponseAt) return t.replyOverdue ? `Missed, replied ${at(t.firstResponseAt)}` : `Met, replied ${at(t.firstResponseAt)}`;
  if (t.status === "waiting_on_client") return "Paused while it waits on the client";
  const ms = new Date(t.replyDueAt!).getTime() - Date.now();
  return ms < 0 ? `${span(ms)} late` : `${span(ms)} left`;
}
function fixTarget(t: Ticket): string {
  if (t.resolvedAt) return t.fixOverdue ? `Missed, fixed ${at(t.resolvedAt)}` : `Met, fixed ${at(t.resolvedAt)}`;
  return `${at(t.fixDueAt!)}${new Date(t.fixDueAt!).getTime() < Date.now() ? ", late" : ""}`;
}
