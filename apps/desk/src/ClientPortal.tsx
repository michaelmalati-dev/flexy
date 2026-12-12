// The client's side (B4 slice 11), as the canvas draws it: the dark header, the
// "Ask for help" card beside "Your requests" with its four-step line, the
// request page with its chat, and the phone's list with one button. The same
// screens serve the team's read-only "Client view" (decision 42): a person on
// the team picks a company and sees exactly what that company's people see,
// with nothing that sends.
//
// Left out (decision 40): files and attachments, "These may already answer it"
// and "This may help" (no help articles), "Handled by", "Next reply" and "Also
// on this request" (the team's names and targets are not shown to clients).
// A client sees its own company's numbers (#n), never HELP-n, internal notes or
// the team's ticket number (decisions 33 and 45). The client People screen
// stays below the mock's content (decision 46).

import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, customers, ticketsApi, type Me, type Priority, type Ticket, type TicketDetail } from "./api";
import { AccessScreen, AccountDialog } from "./AccessScreen";
import { LogoMark } from "./icons";
import { Avatar, Pill, Stepper } from "./kit";
import { STEPS, URGENCY, asClientSees, headerName, messageTime, portalHint, portalStatus, stamp, stepOf, updatedText, urgencyLabel } from "./portal-math";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");

/** Where the portal gets its requests: the signed-in client's own, or a chosen company's for the team's preview. */
export interface PortalData {
  list: () => Promise<Ticket[]>;
  get: (id: string) => Promise<TicketDetail>;
  /** Absent in the preview: nothing is sent from it. */
  create?: (t: { id: string; subject: string; body: string; priority: Priority }) => Promise<Ticket>;
  send?: (ticketId: string, m: { id: string; body: string }) => Promise<unknown>;
}

export const liveData: PortalData = {
  list: () => ticketsApi.list({ view: "all" }),
  get: (id) => ticketsApi.get(id),
  create: (t) => ticketsApi.create(t),
  send: (id, m) => ticketsApi.send(id, { ...m, visibility: "client" }),
};

/** The team's preview: the company's tickets in the numbers and words a client sees, internal notes dropped. */
export const previewData = (companyId: string): PortalData => ({
  // In the client's order and with the client's "Updated" time (QA round 6, R6-12): team-only activity never shows.
  list: async () => (await ticketsApi.list({ view: "all", company: companyId, order: "client" })).map(asClientSees),
  get: async (id) => {
    const d = await ticketsApi.get(id);
    return { ...d, ticket: asClientSees(d.ticket), messages: d.messages.filter((m) => m.visibility !== "internal").map((m) => ({ ...m, mine: false })) };
  },
});

/** The dark header. `links` are the pages the person may open. */
function Frame({ name, company, links, page, onPage, onPassword, onSignOut, banner, children }: {
  name: string; company: string; links: { id: string; label: string }[]; page: string; onPage: (id: string) => void;
  onPassword?: () => void; onSignOut?: () => void; banner?: ReactNode; children: ReactNode;
}) {
  return (
    <div className="portal">
      <header className="portal-head">
        <div className="portal-bar">
          <span className="portal-logo" aria-label="Taper"><LogoMark size={26} /><span aria-hidden="true">TAPER</span></span>
          <nav aria-label="Portal" className="portal-nav">
            {links.length > 1 && links.map((l) => <button key={l.id} type="button" aria-current={page === l.id ? "page" : undefined} className={page === l.id ? "on" : ""} onClick={() => onPage(l.id)}>{l.label}</button>)}
          </nav>
          <div className="portal-who">
            <Avatar name={name} size={28} />
            <span className="portal-name">{name}</span>
            <span className="portal-co">{company}</span>
            {onPassword && <button type="button" className="portal-link" onClick={onPassword}>Password</button>}
            {onSignOut && <button type="button" className="portal-link" onClick={onSignOut}>Sign out</button>}
          </div>
          <span className="portal-who-phone">{headerName(name, company)}</span>
        </div>
      </header>
      {banner}
      <main className="portal-main">{children}</main>
    </div>
  );
}

// ---- the signed-in client -------------------------------------------------------------

export function ClientPortal({ me, onSignedOut, signOut }: { me: Me; onSignedOut: () => void; signOut: () => Promise<void> }) {
  const links = [{ id: "requests", label: "Your requests" }, ...(me.can.includes("portal:manage_users") ? [{ id: "people", label: "People" }] : [])];
  const [page, setPage] = useState("requests");
  const [open, setOpen] = useState<string | null>(null);
  const [password, setPassword] = useState(false);
  const company = me.company ?? "your company";
  void onSignedOut;
  return (
    <Frame name={me.user.name} company={company} links={links} page={page} onPage={(p) => { setPage(p); setOpen(null); }}
      onPassword={() => setPassword(true)} onSignOut={() => void signOut()}>
      {page === "people" ? <AccessScreen me={me} mode="own" /> : <Requests me={me} data={liveData} open={open} onOpen={setOpen} />}
      {password && <AccountDialog onClose={() => setPassword(false)} />}
    </Frame>
  );
}

// ---- the team's read-only Client view (decision 42) ----------------------------------------

export function ClientViewScreen() {
  const [companies, setCompanies] = useState<{ id: string; name: string }[] | null>(null);
  const [companyId, setCompanyId] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { customers.list().then((c) => { setCompanies(c); setCompanyId((id) => id || c[0]?.id || ""); }, (e) => setError(message(e))); }, []);
  const company = companies?.find((c) => c.id === companyId);
  const data = useMemo(() => previewData(companyId), [companyId]);
  if (!companies) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  if (companies.length === 0) return <><h1>Client view</h1><p className="muted">No customers yet.</p></>;
  return (
    <>
      <div className="preview-bar">
        <label>Show the client view for
          <select value={companyId} onChange={(e) => { setCompanyId(e.target.value); setOpen(null); }}>{companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        </label>
        <p className="muted small">A preview of what {company?.name} sees. Nothing here sends, and internal notes never show.</p>
      </div>
      <div className="portal preview" aria-label="Client view preview">
        <Frame name="A client" company={company?.name ?? ""} links={[{ id: "requests", label: "Your requests" }]} page="requests" onPage={() => setOpen(null)}>
          <Requests key={companyId} me={null} data={data} open={open} onOpen={setOpen} />
        </Frame>
      </div>
    </>
  );
}

// ---- Your requests and one request ------------------------------------------------------

function Requests({ me, data, open, onOpen }: { me: Me | null; data: PortalData; open: string | null; onOpen: (id: string | null) => void }) {
  return open ? <Request me={me} data={data} id={open} onBack={() => onOpen(null)} /> : <Home me={me} data={data} onOpen={onOpen} />;
}

function Home({ me, data, onOpen }: { me: Me | null; data: PortalData; onOpen: (id: string) => void }) {
  const [tickets, setTickets] = useState<Ticket[] | null>(null);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const now = Date.now();
  const canAsk = !!data.create && (me?.can.includes("portal:create_ticket") ?? false);
  const reload = useCallback(() => { data.list().then((t) => { setTickets(t); setError(""); }, (e) => setError(message(e))); }, [data]);
  useEffect(() => { reload(); }, [reload]);

  return (
    <div className="portal-home">
      {canAsk && <AskCard className={asking ? "ask open" : "ask"} onSent={reload} create={data.create!} />}
      <section className="portal-requests" aria-labelledby="yr">
        <h1 id="yr">Your requests</h1>
        {error && <p role="alert" className="error">{error}</p>}
        {tickets === null && !error && <p className="muted">Loading…</p>}
        {tickets?.length === 0 && <p className="muted">Nothing yet.{canAsk ? " Ask for help and it will show up here." : ""}</p>}
        <ul className="req-list">
          {(tickets ?? []).map((t) => {
            const st = portalStatus(t);
            const hint = portalHint(t);
            return (
              <li key={t.id} className="req-card">
                <div className="req-top">
                  <div>
                    <button type="button" className="req-title" onClick={() => onOpen(t.id)}>{t.subject}</button>
                    <div className="muted small">#{t.number} · {updatedText(t.updatedAt, now)}</div>
                  </div>
                  <Pill tone={st.tone}>{st.text}</Pill>
                </div>
                {hint && <p className="req-hint">{hint}</p>}
                <div className="req-steps"><Stepper steps={STEPS} current={stepOf(t)} label={`Where request ${t.number} stands`} /></div>
              </li>
            );
          })}
        </ul>
        <p className="muted small">You only see your own company's requests. Our team's private notes stay private.</p>
      </section>
      {canAsk && <button type="button" className="ask-fab primary" aria-expanded={asking} onClick={() => setAsking(!asking)}>{asking ? "Close" : "+ Ask for help"}</button>}
    </div>
  );
}

function AskCard({ create, onSent, className }: { create: NonNullable<PortalData["create"]>; onSent: () => void; className: string }) {
  const [id, setId] = useState(() => crypto.randomUUID());
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [priority, setPriority] = useState<Priority>("low");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState<number | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      const t = await create({ id, subject, body, priority });
      setSent(t.number); setSubject(""); setBody(""); setId(crypto.randomUUID()); onSent();
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  return (
    <section className={`ask-card ${className}`} aria-labelledby="afh">
      <h2 id="afh">Ask for help</h2>
      <form onSubmit={submit}>
        <label>What do you need?<input required maxLength={200} value={subject} onChange={(e) => { setSubject(e.target.value); setSent(null); }} /></label>
        <label>Tell us more<textarea required rows={4} maxLength={10000} value={body} onChange={(e) => setBody(e.target.value)} /></label>
        <label>How urgent is it?
          <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>{URGENCY.map((u) => <option key={u.priority} value={u.priority}>{u.label}</option>)}</select>
        </label>
        {error && <p role="alert" className="error">{error}</p>}
        <button type="submit" className="primary" disabled={busy || subject.trim() === "" || body.trim() === ""}>{busy ? "Sending…" : "Send request"}</button>
      </form>
      {sent !== null && <p role="status" className="sent-note">Sent. Your request number is #{sent}. We will reply here and by email.</p>}
    </section>
  );
}

function Request({ me, data, id, onBack }: { me: Me | null; data: PortalData; id: string; onBack: () => void }) {
  const [d, setD] = useState<TicketDetail | null>(null);
  const [error, setError] = useState("");
  const now = Date.now();
  const reload = useCallback(() => { data.get(id).then((x) => { setD(x); setError(""); }, (e) => setError(message(e))); }, [data, id]);
  useEffect(() => {
    reload();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") reload(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [reload]);

  const crumb = <p className="crumb"><button type="button" className="link" onClick={onBack}>Your requests</button>{d && <> / #{d.ticket.number}</>}</p>;
  if (!d) return <>{crumb}{error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>}</>;
  const t = d.ticket;
  const st = portalStatus(t);
  const canReply = !!data.send && (me?.can.includes("portal:reply") ?? false);
  return (
    <>
      {crumb}
      <div className="req-head"><h1>{t.subject}</h1><Pill tone={st.tone}>{st.text}</Pill></div>
      <div className="req-steps big"><Stepper steps={STEPS} current={stepOf(t)} label={`Where request ${t.number} stands`} /></div>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="portal-ticket">
        <div className="stack">
          <ol className="bubbles" aria-label="Conversation">
            {d.messages.map((m) => (
              <li key={m.id} className={m.fromTeam ? "bubble team" : "bubble"}>
                <Avatar name={m.authorName} size={34} max={1} />
                <div className="bubble-body">
                  <div className="bubble-head"><strong>{m.authorName}{m.fromTeam ? " at Taper" : ""}</strong><span className="muted small">{messageTime(m.createdAt, now)}</span></div>
                  <div className="bubble-text">{m.body}</div>
                </div>
              </li>
            ))}
          </ol>
          {canReply && t.status !== "closed" && <ReplyBox send={data.send!} id={t.id} onSent={reload} />}
          {canReply && t.status === "closed" && <p className="muted">This request is done. If you need more help, ask for help again.</p>}
          <p className="muted small">Only people at {t.companyName} and Taper support can see this conversation. Our team's private notes are never shown here.</p>
        </div>
        <aside className="portal-details">
          <section className="ask-card" aria-labelledby="dh">
            <h2 id="dh">Details</h2>
            <dl className="facts">
              <dt>Opened</dt><dd>{stamp(t.createdAt, now)}</dd>
              <dt>Urgency</dt><dd>{urgencyLabel(t.priority)}</dd>
              <dt>Status</dt><dd>{st.text}</dd>
              <dt>Opened by</dt><dd>{t.openedBy}</dd>
            </dl>
          </section>
        </aside>
      </div>
    </>
  );
}

function ReplyBox({ send, id, onSent }: { send: NonNullable<PortalData["send"]>; id: string; onSent: () => void }) {
  const [body, setBody] = useState("");
  const [mid, setMid] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try { await send(id, { id: mid, body }); setBody(""); setMid(crypto.randomUUID()); setSent(true); onSent(); } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  return (
    <form className="reply-box" onSubmit={submit}>
      <label><span className="sr">Your reply</span>
        <textarea required rows={4} maxLength={10000} value={body} placeholder="Write to the Taper team" onChange={(e) => { setBody(e.target.value); setSent(false); }} />
      </label>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row-end"><button type="submit" className="primary" disabled={busy || body.trim() === ""}>{busy ? "Sending…" : "Send reply"}</button></div>
      {sent && <p role="status" className="sent-note">Sent. We will reply here and by email.</p>}
    </form>
  );
}
