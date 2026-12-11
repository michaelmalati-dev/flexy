import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, collections, type CollectionRow, type Collections, type Me } from "./api";
import { day, dollars } from "./InvoicesScreen";
import { Icon } from "./icons";
import { Card, PageHead, Pill, ProgressBar, type Tone } from "./kit";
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

const BAR_TONE: Record<string, Tone> = { current: "green", "1_30": "amber", "31_60": "amber", "61_90": "red", over_90: "red" };

export function CollectionsScreen({ me }: { me: Me }) {
  const [data, setData] = useState<Collections | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => { try { setData(await collections.get()); } catch (e) { setError(message(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const row = data?.rows.find((r) => r.invoiceId === open) ?? null;
  const late = data?.rows.filter((r) => r.daysLate > 0) ?? [];
  const canWork = me.can.includes("books:draft");
  // Reminders that can go by email now: due, not on hold, and not the 30-day call.
  const emailable = (data?.rows ?? []).filter((r) => r.next.kind === "due" && r.next.step && r.next.step !== "day_30");
  const top = Math.max(1, ...(data?.buckets ?? []).map((b) => b.cents));

  /** "Send all due reminders": the same "Email it" as each row, one after another; a failure stops and says which. */
  async function sendAll() {
    if (!emailable.length || !window.confirm(`Email ${emailable.length} ${emailable.length === 1 ? "reminder" : "reminders"} to the billing contacts?`)) return;
    setBusy(true); setError(""); setNotice("");
    let sent = 0;
    try {
      for (const r of emailable) { setData(await collections.logStep(r.invoiceId, r.next.step!, undefined, true)); sent += 1; }
      setNotice(`${sent} ${sent === 1 ? "reminder" : "reminders"} written to the outbox.`);
    } catch (e) {
      setError(`${sent} sent. ${message(e)}`);
      await load();
    } finally { setBusy(false); }
  }

  const held = (data?.rows ?? []).filter((r) => r.hold);
  const holdLine = held.length === 0 ? "" : held.length === 1
    ? ` ${held[0]!.customerName}'s part is on hold${held[0]!.hold!.ticketNumber ? ` while ticket HELP-${held[0]!.hold!.ticketNumber} is open` : ""}.`
    : ` ${dollars(data!.onHoldCents)} is on hold.`;
  const summary = data ? `${dollars(data.lateCents)} is late.${holdLine} ${data.dueNow} ${data.dueNow === 1 ? "step is" : "steps are"} due.` : " ";
  return (
    <>
      <PageHead title="Collections" subtitle={summary}
        actions={canWork && <button className="primary" disabled={busy || emailable.length === 0} onClick={() => void sendAll()}><Icon name="mail" size={16} />Send all due reminders</button>} />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {data && (
        <div className="split-side">
          <div className="split-side-main">
            <Card title="Who owes us" subtitle={`${dollars(data.totalCents)} in total${data.matchesBooks ? ", matches receivables in the books" : `; accounts receivable in the books is ${dollars(data.receivablesCents)}, a difference of ${dollars(data.receivablesCents - data.totalCents)}`}`} className="owes-card">
              <div className="owes-bars">
                {data.buckets.map((b) => (
                  <div key={b.id} className="owes-row">
                    <span>{b.label}</span>
                    <ProgressBar value={b.cents} whole={top} tone={BAR_TONE[b.id] ?? "indigo"} label={`${b.label}: ${dollars(b.cents)}`} />
                    <strong>{dollars(b.cents)}</strong>
                  </div>
                ))}
              </div>
              {!data.matchesBooks && <p className="error" style={{ margin: 0 }}>The invoices and the books don't agree; tell the team.</p>}
            </Card>
            {row && <Detail key={row.invoiceId + row.stepsDone.length + row.notes.length + String(!!row.hold)} row={row} me={me} onChange={setData} />}
            {data.rows.length === 0 ? <p className="muted">Nobody owes us anything right now.</p> : (
              <div className="kit-card flush"><div className="table-scroll"><table className="collections-table">
                <thead><tr><th>Customer</th><th>Invoice</th><th className="num">Owed</th><th>Late by</th><th>Next step</th><th><span className="sr-only">Act</span></th></tr></thead>
                <tbody>{data.rows.map((r) => {
                  const email = canWork && r.next.kind === "due" && r.next.step && r.next.step !== "day_30";
                  return (
                    <tr key={r.invoiceId} style={{ cursor: "pointer" }} onClick={() => setOpen(r.invoiceId)}>
                      <td><strong>{r.customerName}</strong></td><td>{r.number}</td><td className="num">{dollars(r.owedCents)}</td>
                      <td>{lateBy(r.daysLate)}</td>
                      <td>{r.next.kind === "on_hold" ? <Pill tone="gray">On hold{r.hold?.ticketNumber ? `: ticket HELP-${r.hold.ticketNumber}` : ""}</Pill>
                        : r.next.kind === "due" ? <Pill tone={r.next.step === "day_30" ? "amber" : "red"}>{r.next.label}</Pill>
                        : r.next.kind === "upcoming" ? <span className="muted">{r.next.label} on {day(r.next.on!)}</span>
                        : r.stepsDone.length ? <Pill tone="indigo">{STEP_LABEL[r.stepsDone.at(-1)!.step]} sent {day(r.stepsDone.at(-1)!.on)}</Pill> : <span className="muted">{r.next.label}</span>}</td>
                      <td onClick={(e) => e.stopPropagation()}>
                        {email ? <button className="secondary small-btn" disabled={busy} aria-label={`Send ${r.number}'s reminder`} onClick={() => { setError(""); collections.logStep(r.invoiceId, r.next.step!, undefined, true).then(setData, (e) => setError(message(e))); }}>Send</button>
                          : <button className="secondary small-btn" aria-label={`Open ${r.number}`} onClick={() => setOpen(r.invoiceId)}>{r.next.kind === "due" && r.next.step === "day_30" ? "Plan call" : "Open"}</button>}
                      </td>
                    </tr>
                  );
                })}</tbody>
              </table></div></div>
            )}
            {late.length === 0 && data.rows.length > 0 && <p className="muted small">Nothing is late.</p>}
          </div>
          <div className="split-side-aside">
            <Suggestions screen="collections" onChanged={() => void load()} />
            <Card title="Reminder schedule" subtitle="The same for every customer, set once" className="schedule-card">
              <dl className="schedule-list">{SCHEDULE.map(([when, what]) => <div key={when}><dt>{when}</dt><dd>{what}</dd></div>)}</dl>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
