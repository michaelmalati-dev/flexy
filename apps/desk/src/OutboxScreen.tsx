import { Fragment, useEffect, useState } from "react";
import { ApiError, outbox as api, type Outbox, type OutboxRow } from "./api";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const KIND: Record<string, string> = {
  ticket_reply: "Reply to a client", ticket_new: "New client ticket", ticket_client_reply: "Client replied",
  update_published: "Weekly update", collection_reminder: "Payment reminder", new_login: "New login",
};
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const TABS = [["", "All"], ["queued", "Waiting"], ["failed", "Failed"], ["sent", "Sent"]] as const;

export function OutboxScreen() {
  const [o, setO] = useState<Outbox | null>(null);
  const [tab, setTab] = useState<string>("");
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const load = (t = tab) => api.list(t || undefined).then(setO, (e) => setError(message(e)));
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
  return (
    <>
      <h1>Outbox</h1>
      <p className="muted">Every email Desk sends: replies to clients, new tickets, weekly updates, payment reminders and new logins. Emails go out every five minutes.</p>
      {!o.configured && (
        <p role="status" className="notice">Email isn't set up on this site yet, so emails wait here. Add DESK_RESEND_API_KEY and DESK_MAIL_FROM to the site's settings and they start going out.</p>
      )}
      {o.configured && <p className="muted small">Sending from {o.from}.</p>}
      {o.configured && o.stopped && (
        <p role="alert" className="error" data-testid="sending-stopped">
          Sending stopped {new Date(o.stopped.at).toLocaleString()}. {o.stopped.reason} Emails wait here until the setting is fixed; the next email that goes out clears this.
        </p>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className="row" style={{ alignItems: "flex-end" }}>
        <div className="tabs" role="tablist" style={{ flex: 1 }}>
          {TABS.map(([id, label]) => (
            <button key={id} role="tab" className={`tab${tab === id ? " on" : ""}`} onClick={() => setTab(id)}>
              {label}{id === "queued" && o.queued ? ` (${o.queued})` : id === "failed" && o.failed ? ` (${o.failed})` : ""}
            </button>
          ))}
        </div>
        {o.configured && <button className="secondary" style={{ marginBottom: "1rem" }} onClick={() => void sendNow()} disabled={o.queued === 0}>Send now</button>}
      </div>
      {o.rows.length === 0 ? <p className="muted">No emails here.</p> : (
        <div className="table-scroll"><table>
          <thead><tr><th>Queued</th><th>What</th><th>To</th><th>Subject</th><th>Status</th></tr></thead>
          <tbody>
            {o.rows.map((r) => (
              <Fragment key={r.id}>
                <tr onClick={() => setOpen(open === r.id ? null : r.id)} style={{ cursor: "pointer" }}>
                  <td>{when(r.createdAt)}</td>
                  <td>{KIND[r.kind] ?? r.kind}</td>
                  <td>{r.toName ? `${r.toName} ` : ""}<span className="muted small">{r.toEmail}</span></td>
                  <td>{r.subject}</td>
                  <td>
                    {r.status === "sent" ? <span>Sent {r.sentAt ? when(r.sentAt) : ""}</span>
                      : r.status === "failed" ? <span className="error">Failed</span>
                      : <span className="muted">Waiting{r.attempts ? `, tried ${r.attempts}×${r.nextAttemptAt ? `, next try ${when(r.nextAttemptAt)}` : ""}` : ""}</span>}
                  </td>
                </tr>
                {open === r.id && (
                  <tr>
                    <td colSpan={5}>
                      {r.lastError && <p className="error small">Last try: {r.lastError}</p>}
                      <pre style={{ whiteSpace: "pre-wrap", fontFamily: "inherit", margin: 0 }}>{r.body}</pre>
                      {r.status === "failed" && <button style={{ marginTop: "0.5rem" }} onClick={() => void retry(r)}>Try again</button>}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table></div>
      )}
    </>
  );
}
