import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, customers, ticketsApi, work, type Me, type Priority, type TargetRow, type Ticket, type TicketDetail, type TicketStatus } from "./api";
import { HelpTicketList, HelpTicketPage } from "./HelpTickets";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const PRIORITIES: Priority[] = ["highest", "high", "medium", "low"];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function statusLabel(s: TicketStatus, client: boolean): string {
  if (s === "waiting_on_client") return client ? "Waiting on you" : "Waiting on client";
  return cap(s);
}

function when(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/** "in 3h", "2h overdue": how far a target is from now. */
function due(iso: string, met: boolean): { text: string; late: boolean } {
  const ms = new Date(iso).getTime() - Date.now();
  const h = Math.abs(ms) / 3_600_000;
  const span = h < 1 ? `${Math.max(1, Math.round(h * 60))}m` : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`;
  if (met) return { text: "Met", late: false };
  return ms >= 0 ? { text: `in ${span}`, late: false } : { text: `${span} overdue`, late: true };
}

// ---- list -----------------------------------------------------------------------

export function TicketsScreen({ me, openFirst = null, startNew = false }: { me: Me; openFirst?: string | null; startNew?: boolean }) {
  const [openId, setOpenId] = useState<string | null>(openFirst);
  // The team's Help tickets and ticket page follow the canvas (B4 slice 3); a client's stay here until slice 11.
  if (me.user.kind === "staff") {
    if (openId) return <HelpTicketPage me={me} id={openId} onBack={() => setOpenId(null)} />;
    return <HelpTicketList me={me} onOpen={setOpenId} startNew={startNew} />;
  }
  if (openId) return <TicketPage me={me} id={openId} onBack={() => setOpenId(null)} />;
  return <TicketList me={me} onOpen={setOpenId} startNew={startNew} />;
}

function TicketList({ me, onOpen, startNew = false }: { me: Me; onOpen: (id: string) => void; startNew?: boolean }) {
  const client = me.user.kind === "client";
  const [view, setView] = useState<"open" | "done" | "all">("open");
  const [mine, setMine] = useState(false);
  const [list, setList] = useState<Ticket[] | null>(null);
  const [error, setError] = useState("");
  const canCreate = me.can.includes(client ? "portal:create_ticket" : "tickets:reply");
  const [adding, setAdding] = useState(startNew && canCreate);
  const [filter, setFilter] = useState("");

  const reload = useCallback(() => {
    ticketsApi.list({ view, mine: mine ? "1" : undefined }).then((t) => { setList(t); setError(""); }).catch((e) => setError(message(e)));
  }, [view, mine]);
  useEffect(() => { reload(); }, [reload]);

  const f = filter.trim().toLowerCase();
  const shown = (list ?? []).filter((t) => !f || t.subject.toLowerCase().includes(f) || t.companyName.toLowerCase().includes(f) || String(t.number) === f.replace("#", ""));

  return (
    <>
      <h1>{client ? "My tickets" : "Tickets"}</h1>
      <p className="muted">{client ? `Your requests to the Taper team, for ${me.user.name.split(" ")[0]} and everyone at your company.` : "Every customer's help tickets, newest activity first."}</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="stack">
        <div className="toolbar">
          <div className="tabs" role="tablist">
            {(["open", "done", "all"] as const).map((v) => (
              <button key={v} role="tab" aria-selected={view === v} className={view === v ? "tab on" : "tab"} onClick={() => setView(v)}>
                {v === "open" ? "Open" : v === "done" ? (client ? "Closed" : "Resolved") : "All"}
              </button>
            ))}
          </div>
          <input type="search" aria-label="Search tickets" placeholder="Search" value={filter} onChange={(e) => setFilter(e.target.value)} />
          {!client && <label className="check"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Assigned to me</label>}
          {canCreate && <button className="primary" onClick={() => setAdding(!adding)}>{adding ? "Cancel" : "New ticket"}</button>}
        </div>
        {adding && <NewTicket me={me} onCreated={(t) => { setAdding(false); onOpen(t.id); }} />}
        {list === null && !error ? <p className="muted">Loading…</p> : (
          <div className="table-scroll"><table>
            <thead>
              <tr>
                <th>#</th><th>Subject</th>{!client && <th>Company</th>}<th>Priority</th><th>Status</th>
                {!client && <th>Assignee</th>}{!client && <th>Reply</th>}<th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((t) => {
                const reply = !client && t.replyDueAt ? due(t.replyDueAt, t.firstResponseAt != null && !t.replyOverdue) : null;
                return (
                  <tr key={t.id}>
                    <td className="muted" title={!client && t.clientNumber !== undefined ? `${t.companyName} sees it as #${t.clientNumber}` : undefined}>{t.number}</td>
                    <td><button className="link" onClick={() => onOpen(t.id)}>{t.subject}</button></td>
                    {!client && <td>{t.companyName}</td>}
                    <td><span className={`prio ${t.priority}`}>{cap(t.priority)}</span></td>
                    <td><span className={`status ${t.status}`}>{statusLabel(t.status, client)}</span></td>
                    {!client && <td>{t.assigneeName ?? <span className="muted">Unassigned</span>}</td>}
                    {!client && <td>{reply && <span className={reply.late || t.replyOverdue ? "late" : "muted"}>{t.replyOverdue && t.firstResponseAt ? "Missed" : reply.text}</span>}</td>}
                    <td className="muted">{when(t.updatedAt)}</td>
                  </tr>
                );
              })}
              {shown.length === 0 && <tr><td colSpan={8} className="muted">No tickets here.</td></tr>}
            </tbody>
          </table></div>
        )}
      </div>
    </>
  );
}

/** A new ticket. `partyId` fixes the company, for "New ticket for them" on a customer's page (B4 slice 4). */
export function NewTicket({ me, onCreated, partyId: fixed }: { me: Me; onCreated: (t: Ticket) => void; partyId?: string }) {
  const client = me.user.kind === "client";
  // One id per ticket being written, so a retried send can't make two.
  const [id] = useState(() => crypto.randomUUID());
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [priority, setPriority] = useState<Priority>("medium");
  const [companies, setCompanies] = useState<{ id: string; name: string }[]>([]);
  const [partyId, setPartyId] = useState(fixed ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (client || fixed) return;
    customers.list().then((c) => { setCompanies(c); setPartyId((p) => p || (c[0]?.id ?? "")); }).catch((e) => setError(message(e)));
  }, [client]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      onCreated(await ticketsApi.create({ id, subject, body, priority, ...(client ? {} : { partyId }) }));
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }

  return (
    <form className="panel stack" onSubmit={submit}>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="grid2">
        {!client && !fixed && (
          <label>Customer
            <select value={partyId} onChange={(e) => setPartyId(e.target.value)} required>
              {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
        )}
        <label>Priority
          <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
            {PRIORITIES.map((p) => <option key={p} value={p}>{cap(p)}</option>)}
          </select>
        </label>
      </div>
      <label>Subject<input value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} required /></label>
      <label>{client ? "What do you need help with?" : "First message (the customer sees it)"}
        <textarea rows={5} value={body} maxLength={10000} onChange={(e) => setBody(e.target.value)} required />
      </label>
      <div><button type="submit" className="primary" disabled={busy}>{busy ? "Opening…" : "Open ticket"}</button></div>
    </form>
  );
}

// ---- one ticket -------------------------------------------------------------------

function TicketPage({ me, id, onBack }: { me: Me; id: string; onBack: () => void }) {
  const client = me.user.kind === "client";
  const [d, setD] = useState<TicketDetail | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const reload = useCallback(() => {
    ticketsApi.get(id).then((x) => { setD(x); setError(""); }).catch((e) => setError(message(e)));
  }, [id]);
  useEffect(() => {
    reload();
    // The chat refreshes on its own while the page is open.
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") reload(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [reload]);

  async function change(patch: Parameters<typeof ticketsApi.update>[1], done: string) {
    setError(""); setNotice("");
    try { await ticketsApi.update(id, patch); setNotice(done); reload(); } catch (e) { setError(message(e)); }
  }

  if (!d) return (
    <>
      <p><button className="link" onClick={onBack}>← All tickets</button></p>
      {error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>}
    </>
  );
  const t = d.ticket;
  const canEdit = !client && me.can.includes("tickets:reply");
  async function toWork() {
    setError(""); setNotice("");
    try {
      const w = await work.create({ id: crypto.randomUUID(), title: t.subject, priority: t.priority, ticketNumber: t.number });
      setNotice(`Created TD-${w.number} in the backlog.`);
    } catch (e) { setError(message(e)); }
  }

  return (
    <>
      <p><button className="link" onClick={onBack}>← All tickets</button></p>
      <h1><span className="muted">#{t.number}</span> {t.subject}</h1>
      <p className="muted">
        {client ? `Opened by ${t.openedBy} on ${when(t.createdAt)}` : `${t.companyName} · their #${t.clientNumber} · opened by ${t.openedBy} on ${when(t.createdAt)}`}
      </p>
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className={client ? "stack" : "ticket-layout"}>
        <div className="stack">
          <ol className="chat" aria-label="Conversation">
            {d.messages.map((m) => (
              <li key={m.id} className={`msg ${m.visibility === "internal" ? "internal" : m.fromTeam ? "team" : "client"} ${m.mine ? "mine" : ""}`}>
                <div className="meta">
                  <strong>{m.authorName}</strong>
                  {m.fromTeam && client && <span className="chip">Taper</span>}
                  {m.visibility === "internal" && <span className="badge note">Internal note</span>}
                  <span className="muted">{when(m.createdAt)}</span>
                </div>
                <div className="body">{m.body}</div>
              </li>
            ))}
          </ol>
          <Composer me={me} ticket={t} onSent={reload} />
        </div>
        {!client && (
          <aside className="panel stack side">
            <label>Status
              <select value={t.status} disabled={!canEdit} onChange={(e) => void change({ status: e.target.value as TicketStatus }, `Status is now ${statusLabel(e.target.value as TicketStatus, false).toLowerCase()}.`)}>
                {t.status === "new" && <option value="new">New</option>}
                {(["open", "waiting_on_client", "resolved", "closed"] as TicketStatus[]).map((s) => <option key={s} value={s}>{statusLabel(s, false)}</option>)}
              </select>
            </label>
            <label>Priority
              <select value={t.priority} disabled={!canEdit} onChange={(e) => void change({ priority: e.target.value as Priority }, `Priority is now ${e.target.value}.`)}>
                {PRIORITIES.map((p) => <option key={p} value={p}>{cap(p)}</option>)}
              </select>
            </label>
            <label>Assignee
              <select value={t.assigneeId ?? ""} disabled={!canEdit} onChange={(e) => void change({ assigneeId: e.target.value || null }, e.target.value ? "Assigned." : "Unassigned.")}>
                <option value="">Unassigned</option>
                {(d.team ?? []).map((m) => <option key={m.id} value={m.id}>{m.name}{m.id === me.user.id ? " (you)" : ""}</option>)}
              </select>
            </label>
            {t.replyDueAt && t.fixDueAt && (
              <dl className="targets">
                <dt>First reply</dt>
                <dd>{t.firstResponseAt
                  ? <span className={t.replyOverdue ? "late" : ""}>{t.replyOverdue ? "Missed" : "Met"}, {when(t.firstResponseAt)}</span>
                  : <Due iso={t.replyDueAt} />}</dd>
                <dt>Fix</dt>
                <dd>{t.resolvedAt
                  ? <span className={t.fixOverdue ? "late" : ""}>{t.fixOverdue ? "Missed" : "Met"}, {when(t.resolvedAt)}</span>
                  : <Due iso={t.fixDueAt} />}</dd>
              </dl>
            )}
            {me.can.includes("work:edit") && <button type="button" className="secondary" onClick={() => void toWork()}>Create work item</button>}
            {(d.events ?? []).length > 0 && (
              <details>
                <summary>History ({d.events!.length})</summary>
                <ul className="history">
                  {d.events!.map((e, i) => (
                    <li key={i}><strong>{e.actorName}</strong> changed {e.kind} from {fmt(e.kind, e.from)} to {fmt(e.kind, e.to)} <span className="muted">· {when(e.createdAt)}</span></li>
                  ))}
                </ul>
              </details>
            )}
          </aside>
        )}
      </div>
    </>
  );
}

function fmt(kind: string, v: string | null): string {
  if (v == null) return kind === "assignee" ? "nobody" : "none";
  return kind === "status" ? statusLabel(v as TicketStatus, false).toLowerCase() : v;
}

function Due({ iso }: { iso: string }) {
  const d = due(iso, false);
  return <span className={d.late ? "late" : ""}>{d.text} <span className="muted">({when(iso)})</span></span>;
}

export function Composer({ me, ticket, onSent }: { me: Me; ticket: Ticket; onSent: () => void }) {
  const client = me.user.kind === "client";
  const canReply = me.can.includes(client ? "portal:reply" : "tickets:reply");
  const canNote = !client && me.can.includes("tickets:internal_notes");
  const [mode, setMode] = useState<"client" | "internal">(canReply ? "client" : "internal");
  const [body, setBody] = useState("");
  // A new id per message; kept across a failed send so a retry can't post twice.
  const [id, setId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!canReply && !canNote) return null;
  const closed = ticket.status === "closed";
  if (client && closed) return <p className="muted">This ticket is closed. If you need more help, open a new ticket.</p>;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      await ticketsApi.send(ticket.id, { id, body, visibility: mode });
      setBody(""); setId(crypto.randomUUID()); onSent();
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }

  const internal = mode === "internal";
  return (
    <form className={`composer ${internal ? "internal" : ""}`} onSubmit={submit}>
      {!client && (
        <div className="tabs" role="tablist">
          {canReply && <button type="button" role="tab" aria-selected={!internal} className={!internal ? "tab on" : "tab"} onClick={() => setMode("client")}>Reply to {ticket.companyName}</button>}
          {canNote && <button type="button" role="tab" aria-selected={internal} className={internal ? "tab on" : "tab"} onClick={() => setMode("internal")}>Internal note</button>}
        </div>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      {!client && closed && !internal
        ? <p className="muted">This ticket is closed. Set it to open to write to the customer, or add an internal note.</p>
        : (
          <>
            <label>
              <span className="sr">{internal ? "Internal note" : "Message"}</span>
              <textarea rows={4} value={body} maxLength={10000} onChange={(e) => setBody(e.target.value)} required
                placeholder={internal ? "Write a note for the team" : client ? "Write to the Taper team" : `Write to ${ticket.companyName}`} />
            </label>
            <div className="row-end">
              <span className="muted small">{internal ? "Only your team sees notes. Nothing is emailed." : client ? "" : `Visible to ${ticket.companyName}.`}</span>
              <button type="submit" className="primary" disabled={busy || body.trim() === ""}>
                {busy ? "Sending…" : internal ? "Save note for the team" : client ? "Send" : `Send to ${ticket.companyName}`}
              </button>
            </div>
          </>
        )}
    </form>
  );
}

// ---- targets ------------------------------------------------------------------------

export function TargetsScreen() {
  const [rows, setRows] = useState<TargetRow[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { ticketsApi.targets().then(setRows).catch((e) => setError(message(e))); }, []);
  const hours = (h: number) => `${h} business hour${h === 1 ? "" : "s"}`;
  return (
    <>
      <h1>Targets</h1>
      <p className="muted">Response targets by priority, in business hours (8 am to 5 pm, Monday to Friday, skipping company holidays) from when a ticket is opened, and the open tickets against them now.</p>
      {error && <p role="alert" className="error">{error}</p>}
      <Suggestions screen="targets" />
      {!rows && !error && <p className="muted">Loading…</p>}
      {rows && (
        <div className="table-scroll"><table>
          <thead><tr><th>Priority</th><th>First reply within</th><th>Fix within</th><th>Open</th><th>Awaiting first reply</th><th>Reply overdue</th><th>Fix overdue</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.priority}>
                <td><span className={`prio ${r.priority}`}>{cap(r.priority)}</span></td>
                <td>{hours(r.replyHours)}</td><td>{hours(r.fixHours)}</td>
                <td>{r.open}</td><td>{r.awaitingReply}</td>
                <td className={r.replyOverdue ? "late" : ""}>{r.replyOverdue}</td>
                <td className={r.fixOverdue ? "late" : ""}>{r.fixOverdue}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </>
  );
}
