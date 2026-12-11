import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, collections, type CollectionRow, type Collections, type Me } from "./api";
import { day, dollars } from "./InvoicesScreen";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const SCHEDULE: [string, string][] = [
  ["3 days before", "Friendly note with the invoice"], ["1 day after", "Short reminder"], ["14 days after", "Second reminder"],
  ["30 days after", "Call, then a notice"], ["60 days after", "Final notice"],
];
const STEP_LABEL: Record<string, string> = { before_due: "Friendly note", day_1: "Short reminder", day_14: "Second reminder", day_30: "Call and notice", day_60: "Final notice" };

function lateBy(d: number) { return d > 0 ? `${d} days` : d === 0 ? "Due today" : `Due in ${-d} days`; }

function Detail({ row, me, onChange }: { row: CollectionRow; me: Me; onChange: (c: Collections) => void }) {
  const [error, setError] = useState("");
  const [hold, setHold] = useState<{ reason: string; ticket: string } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const canWork = me.can.includes("books:draft");
  async function run(f: () => Promise<Collections>) { setError(""); try { onChange(await f()); setHold(null); setNote(null); } catch (e) { setError(message(e)); } }
  function submitHold(e: FormEvent) {
    e.preventDefault();
    if (!hold) return;
    const t = hold.ticket.trim() ? Number(hold.ticket.replace(/\D/g, "")) : undefined;
    void run(() => collections.hold(row.invoiceId, hold.reason, t));
  }
  return (
    <div className="panel" style={{ display: "grid", gap: ".5rem", margin: "1rem 0" }}>
      <div className="row"><h2 style={{ margin: 0 }}>{row.customerName} · {row.number}</h2><span className="grow" /><strong>{dollars(row.owedCents)}</strong></div>
      <p className="muted small" style={{ margin: 0 }}>Due {day(row.dueOn)} · {lateBy(row.daysLate)}</p>
      {row.hold && <p className="error" style={{ background: "#fff7ed", color: "#9a3412" }}>On hold since {day(row.hold.since)}{row.hold.ticketNumber ? ` (ticket HELP-${row.hold.ticketNumber})` : ""}: {row.hold.reason}</p>}
      <div>
        <strong>Done so far</strong>
        {row.stepsDone.length === 0 ? <p className="muted small" style={{ margin: ".2rem 0" }}>Nothing logged yet.</p> : (
          <ul style={{ margin: ".2rem 0" }}>{row.stepsDone.map((s) => <li key={s.step}>{day(s.on)} · {STEP_LABEL[s.step]} by {s.byName}{s.note ? `: ${s.note}` : ""}</li>)}</ul>
        )}
        {row.notes.length > 0 && (
          <>
            <strong>Notes</strong>
            <ul style={{ margin: ".2rem 0" }}>{row.notes.map((n, i) => <li key={i}>{day(n.on)} · {n.byName}: {n.text}</li>)}</ul>
          </>
        )}
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {hold && (
        <form className="why" onSubmit={submitHold}>
          <div className="grid4">
            <label>Why it's on hold<input autoFocus required maxLength={1000} value={hold.reason} onChange={(e) => setHold({ ...hold, reason: e.target.value })} /></label>
            <label>Their ticket (optional)<input value={hold.ticket} placeholder="#2" onChange={(e) => setHold({ ...hold, ticket: e.target.value })} /></label>
          </div>
          <div className="row"><button className="primary">Put on hold</button><button type="button" className="link" onClick={() => setHold(null)}>Cancel</button></div>
        </form>
      )}
      {note !== null && (
        <form className="why" onSubmit={(e) => { e.preventDefault(); void run(() => collections.note(row.invoiceId, note)); }}>
          <label>Note<input autoFocus required maxLength={1000} value={note} placeholder="Promised to pay Friday" onChange={(e) => setNote(e.target.value)} /></label>
          <div className="row"><button className="primary">Save note</button><button type="button" className="link" onClick={() => setNote(null)}>Cancel</button></div>
        </form>
      )}
      {canWork && !hold && note === null && (
        <div className="row" style={{ flexWrap: "wrap" }}>
          {row.next.kind === "due" && row.next.step && row.next.step !== "day_30" && <button className="primary" onClick={() => run(() => collections.logStep(row.invoiceId, row.next.step!, undefined, true))}>Email it: {STEP_LABEL[row.next.step]}</button>}
          {row.next.kind === "due" && row.next.step && <button className={row.next.step === "day_30" ? "primary" : "secondary"} onClick={() => run(() => collections.logStep(row.invoiceId, row.next.step!))}>{row.next.step === "day_30" ? "Log the call" : "I sent it myself"}{row.next.step === "day_30" ? `: ${STEP_LABEL[row.next.step]}` : ""}</button>}
          {row.hold ? <button className="secondary" onClick={() => run(() => collections.release(row.invoiceId))}>Release the hold</button>
            : <button className="secondary" onClick={() => setHold({ reason: "", ticket: "" })}>Put on hold</button>}
          <button className="link" onClick={() => setNote("")}>Add a note</button>
        </div>
      )}
      <p className="muted small" style={{ margin: 0 }}>"Email it" sends the reminder to the customer's billing contact and logs the step. For the 30-day step, make the call, then log it.</p>
    </div>
  );
}

export function CollectionsScreen({ me }: { me: Me }) {
  const [data, setData] = useState<Collections | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => { try { setData(await collections.get()); } catch (e) { setError(message(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const row = data?.rows.find((r) => r.invoiceId === open) ?? null;
  const late = data?.rows.filter((r) => r.daysLate > 0) ?? [];
  return (
    <>
      <h1>Collections</h1>
      <p className="muted">{data ? `${dollars(data.lateCents)} is late.${data.onHoldCents ? ` ${dollars(data.onHoldCents)} is on hold.` : ""} ${data.dueNow} ${data.dueNow === 1 ? "step is" : "steps are"} due.` : " "}</p>
      {error && <p role="alert" className="error">{error}</p>}
      {data && (
        <>
          <div className="panel" style={{ margin: "1rem 0" }}>
            <div className="row-end"><strong>Who owes us: {dollars(data.totalCents)}</strong>
              <span className={data.matchesBooks ? "muted small" : "error"}>{data.matchesBooks ? "Matches accounts receivable in the books" : `Accounts receivable in the books is ${dollars(data.receivablesCents)}; the difference is ${dollars(data.receivablesCents - data.totalCents)}`}</span></div>
            <div className="grid4" style={{ marginTop: ".75rem" }}>
              {data.buckets.map((b) => <div key={b.id}><div className="muted small">{b.label}</div><strong>{dollars(b.cents)}</strong></div>)}
            </div>
          </div>
          <Suggestions screen="collections" onChanged={() => void load()} />
          {row && <Detail key={row.invoiceId + row.stepsDone.length + row.notes.length + String(!!row.hold)} row={row} me={me} onChange={setData} />}
          {data.rows.length === 0 ? <p className="muted">Nobody owes us anything right now.</p> : (
            <div className="table-scroll"><table>
              <thead><tr><th>Customer</th><th>Invoice</th><th style={{ textAlign: "right" }}>Owed</th><th>Late by</th><th>Next step</th></tr></thead>
              <tbody>{data.rows.map((r) => (
                <tr key={r.invoiceId} style={{ cursor: "pointer" }} onClick={() => setOpen(r.invoiceId)}>
                  <td>{r.customerName}</td><td>{r.number}</td><td style={{ textAlign: "right" }}>{dollars(r.owedCents)}</td>
                  <td>{lateBy(r.daysLate)}</td>
                  <td>{r.next.kind === "on_hold" ? <span className="status submitted">On hold{r.hold?.ticketNumber ? `: ticket HELP-${r.hold.ticketNumber}` : ""}</span>
                    : r.next.kind === "due" ? <span className="status rejected">{r.next.label}</span>
                    : r.next.kind === "upcoming" ? <span className="muted">{r.next.label} on {day(r.next.on!)}</span> : <span className="muted">{r.next.label}</span>}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
          {late.length === 0 && data.rows.length > 0 && <p className="muted small">Nothing is late.</p>}
        </>
      )}
      <div className="panel why" style={{ marginTop: "1rem" }}>
        <strong>Reminder schedule</strong>
        <span className="muted small">The same for every customer, set once.</span>
        {SCHEDULE.map(([when, what]) => <div key={when} className="row-end"><span>{when}</span><span>{what}</span></div>)}
      </div>
    </>
  );
}
