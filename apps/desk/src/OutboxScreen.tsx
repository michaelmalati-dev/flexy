// Outbox (B4 slice 10): the canvas's three number cards and the When / Email /
// To / Status list. The build's own sections stay below the mock's content
// (decision 46): the "email isn't set up" banner, Send now, the stopped
// notice, and the Waiting / Failed / Sent views with Try again.

import { Fragment, useEffect, useState } from "react";
import { ApiError, outbox as api, type Outbox, type OutboxRow } from "./api";
import { Pill, PageHead, StatCard } from "./kit";
import { statusPill, whenText } from "./outbox-math";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const KIND: Record<string, string> = {
  ticket_reply: "Reply to a client", ticket_new: "New client ticket", ticket_client_reply: "Client replied",
  update_published: "Weekly update", collection_reminder: "Payment reminder", new_login: "New login",
};
const TABS = [["", "All"], ["queued", "Waiting"], ["failed", "Failed"], ["sent", "Sent"]] as const;

export function OutboxScreen() {
  const [o, setO] = useState<Outbox | null>(null);
  const [view, setView] = useState<Outbox | null>(null);
  const [tab, setTab] = useState<string>("");
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const now = Date.now();

  const load = async (t = tab) => {
    try {
      setO(await api.list());
      setView(t ? await api.list(t) : null);
    } catch (e) { setError(message(e)); }
  };
  useEffect(() => { void load(tab); }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  async function sendNow() {
    setError(""); setNotice("");
    try {
      const r = await api.send();
      setNotice(!r.configured ? "Nothing sent: email isn't set up on this site yet." : r.stopped ? `Sent ${r.sent}. ${r.stopped} The rest are still queued; fix the setting and send again.` : `Sent ${r.sent}.${r.retrying ? ` ${r.retrying === 1 ? "One didn't" : `${r.retrying} didn't`} go through and will be tried again after a wait.` : ""}${r.failed ? ` ${r.failed} failed for good.` : ""}`);
      await load();
    } catch (e) { setError(message(e)); }
  }
  async function retry(row: OutboxRow) {
    setError(""); setNotice("");
    try { await api.retry(row.id); await load(); setNotice(`The email to ${row.toEmail} is back in the queue.`); } catch (e) { setError(message(e)); }
  }

  if (!o) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;

  const list = (rows: OutboxRow[]) => (
    <div className="table-scroll"><table className="outbox-table">
      <thead><tr><th>When</th><th>Email</th><th>To</th><th>Status</th></tr></thead>
      <tbody>
        {rows.map((r) => {
          const st = statusPill(r, o.configured, now);
          return (
            <Fragment key={r.id}>
              <tr>
                <td className="muted">{whenText(r.createdAt, now)}</td>
                <td>
                  <button type="button" className="link left" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}><strong>{r.subject}</strong></button>
                  <span className="muted small block">{KIND[r.kind] ?? r.kind}</span>
                </td>
                <td>{r.toName ? `${r.toName} ` : ""}<span className={r.toName ? "muted small" : ""}>{r.toEmail}</span></td>
                <td><Pill tone={st.tone}>{st.text}</Pill></td>
              </tr>
              {open === r.id && (
                <tr>
                  <td colSpan={4}>
                    {r.lastError && <p className="error small">Last try: {r.lastError}</p>}
                    <pre style={{ whiteSpace: "pre-wrap", fontFamily: "inherit", margin: 0 }}>{r.body}</pre>
                    {r.status === "failed" && <button type="button" style={{ marginTop: "0.5rem" }} onClick={() => void retry(r)}>Try again</button>}
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table></div>
  );

  return (
    <>
      <PageHead title="Outbox" subtitle="Every email Taper sends is written here first, then sent every five minutes. Partners and owners only." />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className="stat-grid">
        <StatCard label="Sent this week" value={o.sentThisWeek} note={o.failed ? `${o.failed} failed for good` : "All delivered"} noteTone={o.failed ? "red" : "green"} />
        <StatCard label="Retrying" value={o.retrying} note="Up to 5 tries" noteTone="amber" />
        <StatCard label="Waiting" value={o.waiting} note={o.configured ? "Sent within five minutes" : "No sending key"} noteTone="gray" />
      </div>
      <div className="kit-card flush">
        {o.rows.length === 0 ? <p className="muted" style={{ padding: 16, margin: 0 }}>No emails yet.</p> : list(o.rows)}
      </div>
      <p className="muted small">Internal notes send nothing. Clients cannot see the outbox. Emails are plain text, and replies to an email are not read; clients reply inside Desk.</p>

      <section className="kit-card" aria-labelledby="sending-h" style={{ marginTop: 20 }}>
        <div className="kit-card-head"><div><h3 id="sending-h">Sending</h3><p className="kit-sub">{o.configured ? `Sending from ${o.from}.` : "Email isn't set up on this site yet."}</p></div>
          {o.configured && <button type="button" className="secondary" onClick={() => void sendNow()} disabled={o.queued === 0}>Send now</button>}
        </div>
        {!o.configured && (
          <p role="status" className="notice">Email isn't set up on this site yet, so emails wait here. Add DESK_RESEND_API_KEY and DESK_MAIL_FROM to the site's settings and they start going out.</p>
        )}
        {o.configured && o.stopped && (
          <p role="alert" className="error" data-testid="sending-stopped">
            Sending stopped {new Date(o.stopped.at).toLocaleString()}. {o.stopped.reason} Emails wait here until the setting is fixed; the next email that goes out clears this.
          </p>
        )}
        <div className="chips" role="tablist" aria-label="Show only">
          {TABS.map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "fchip on" : "fchip"} onClick={() => setTab(id)}>
              {label}{id === "queued" && o.queued ? ` (${o.queued})` : id === "failed" && o.failed ? ` (${o.failed})` : ""}
            </button>
          ))}
        </div>
        {tab === "" ? <p className="muted small">Pick Waiting, Failed or Sent to list only those. All of them are in the list above.</p>
          : view === null ? <p className="muted">Loading…</p>
          : view.rows.length === 0 ? <p className="muted">No emails here.</p> : list(view.rows)}
      </section>
    </>
  );
}
