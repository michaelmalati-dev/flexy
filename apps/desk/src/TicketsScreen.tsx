import { useEffect, useState, type FormEvent } from "react";
import { ApiError, customers, ticketsApi, type Me, type Priority, type Ticket } from "./api";
import { HelpTicketList, HelpTicketPage } from "./HelpTickets";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const PRIORITIES: Priority[] = ["highest", "high", "medium", "low"];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function TicketsScreen({ me, openFirst = null, startNew = false }: { me: Me; openFirst?: string | null; startNew?: boolean }) {
  const [openId, setOpenId] = useState<string | null>(openFirst);
  // The team's Help tickets and ticket page follow the canvas (B4 slice 3). A client's screens are in ClientPortal.tsx (slice 11).
  if (openId) return <HelpTicketPage me={me} id={openId} onBack={() => setOpenId(null)} />;
  return <HelpTicketList me={me} onOpen={setOpenId} startNew={startNew} />;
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
              <button type="submit" className="primary named" disabled={busy || body.trim() === ""}>
                {busy ? "Sending…" : internal ? "Save note for the team" : client ? "Send" : `Send to ${ticket.companyName}`}
              </button>
            </div>
          </>
        )}
    </form>
  );
}

