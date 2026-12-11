import { useCallback, useEffect, useState, type FormEvent } from "react";
import { companyDay } from "./today";
import { ApiError, time, type Me, type PendingSheet, type TimeChoices, type TimeEntry, type TimeReport, type Timer, type Week } from "./api";
import { costRatesText, hoursText, rateAt, rateText, valueOf, wholeMoney } from "./clientRate";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const pad = (n: number) => String(n).padStart(2, "0");
/** A date as the person's own calendar sees it (the server never guesses their time zone). */
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (iso: string, n: number) => { const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n); return localDate(d); };
const mondayOf = (iso: string) => { const d = new Date(`${iso}T12:00:00`); return addDays(iso, -((d.getDay() + 6) % 7)); };
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
const hm = (m: number) => `${Math.floor(m / 60)}:${pad(m % 60)}`;
const money = (minor: number, currency: string) => new Intl.NumberFormat([], { style: "currency", currency }).format(minor / 100);
const STATUS_LABEL = { open: "Open", submitted: "Waiting for approval", approved: "Approved", rejected: "Sent back" } as const;

/** "1.5", "1:30", "90m" or "2h" to whole minutes; null when it isn't a duration. */
export function parseDuration(text: string): number | null {
  const t = text.trim().toLowerCase();
  let m: RegExpExecArray | null;
  if ((m = /^(\d+):(\d{1,2})$/.exec(t))) return Number(m[1]) * 60 + Number(m[2]);
  if ((m = /^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?)?$/.exec(t))) return Math.round(Number(m[1]) * 60);
  if ((m = /^(\d+)\s*(m|min|mins|minutes?)$/.exec(t))) return Number(m[1]);
  return null;
}

function targetLabel(e: { companyName: string | null; workItemNumber: number | null; workItemTitle: string | null; ticketNumber: number | null }) {
  return [e.companyName, e.workItemNumber != null ? `TD-${e.workItemNumber} ${e.workItemTitle ?? ""}`.trim() : null, e.ticketNumber != null ? `Ticket #${e.ticketNumber}` : null].filter(Boolean).join(" · ") || "No customer";
}

function Elapsed({ since }: { since: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.floor((now - new Date(since).getTime()) / 1000));
  return <strong className="elapsed">{Math.floor(s / 3600)}:{pad(Math.floor(s / 60) % 60)}:{pad(s % 60)}</strong>;
}

type Target = { kind: "client" | "internal"; partyId: string; workItemId: string; ticketId: string; description: string };

/** What the time is for. Client work asks which client (B1); a ticket brings its client along. */
function TargetFields({ choices, v, set, idp }: { choices: TimeChoices | null; v: Target; set: (p: Partial<Target>) => void; idp: string }) {
  const rateNow = (id: string) => rateAt(choices, id, new Date().toISOString());
  return (
    <>
      <fieldset className="counts-as">
        <legend>Counts as</legend>
        <label className="check"><input type="radio" name={`${idp}-kind`} checked={v.kind === "client"} onChange={() => set({ kind: "client" })} /> Client work</label>
        <label className="check"><input type="radio" name={`${idp}-kind`} checked={v.kind === "internal"} onChange={() => set({ kind: "internal", partyId: "", ticketId: "" })} /> Internal</label>
      </fieldset>
      {v.kind === "client" && (
        <label>Which client
          <select value={v.partyId} onChange={(e) => set({ partyId: e.target.value, ticketId: "" })}>
            <option value="">Pick a client</option>
            {choices?.customers.map((c) => <option key={c.id} value={c.id}>{c.name} · {rateText(rateNow(c.id) ?? 0)} an hour</option>)}
          </select>
        </label>
      )}
      <label>Work item
        <select value={v.workItemId} onChange={(e) => set({ workItemId: e.target.value })}>
          <option value="">None</option>
          {choices?.workItems.map((w) => <option key={w.id} value={w.id}>TD-{w.number} {w.title}</option>)}
        </select>
      </label>
      {v.kind === "client" && (
        <label>Ticket
          <select value={v.ticketId} onChange={(e) => {
            const t = choices?.tickets.find((x) => x.id === e.target.value);
            set(t ? { ticketId: t.id, partyId: t.partyId } : { ticketId: "" });
          }}>
            <option value="">None</option>
            {choices?.tickets.filter((t) => !v.partyId || t.partyId === v.partyId).map((t) => <option key={t.id} value={t.id}>#{t.number} {t.subject} ({t.companyName})</option>)}
          </select>
        </label>
      )}
      <label>What you did
        <input value={v.description} maxLength={500} onChange={(e) => set({ description: e.target.value })} />
      </label>
    </>
  );
}

const blank: Target = { kind: "internal", partyId: "", workItemId: "", ticketId: "", description: "" };
const targetBody = (v: Target) => ({
  partyId: v.kind === "client" ? v.partyId || null : null, workItemId: v.workItemId || null,
  ticketId: v.kind === "client" ? v.ticketId || null : null, description: v.description.trim() || null,
});
/** Client work needs a client; null when the target is fine. */
const targetProblem = (v: Target) => (v.kind === "client" && !v.partyId ? "Pick which client this time is for, or mark it as internal." : null);

/** B1: what the entry costs and, for client work, what it is worth at the client's rate. */
function EntryCard({ minutes, v, choices, editing }: { minutes: number | null; v: Target; choices: TimeChoices | null; editing: TimeEntry | null }) {
  const costRate = editing?.costRateCents ?? choices?.costRateCents ?? 9000;
  const currency = choices?.currency ?? "USD";
  const at = editing?.loggedAt ?? new Date().toISOString();
  const rate = v.kind === "client" && v.partyId ? rateAt(choices, v.partyId, at) : null;
  const h = minutes != null && minutes > 0 ? hoursText(minutes) : null;
  return (
    <aside className="panel side-card" aria-label="This entry">
      <h2 style={{ marginTop: 0, fontSize: "1rem" }}>This entry</h2>
      <dl className="targets">
        <dt>Cost</dt><dd>{h ? `${money(valueOf(minutes!, costRate), currency)} (${h} at ${rateText(costRate)} loaded)` : "—"}</dd>
        <dt>Counts as</dt><dd>{v.kind === "client" ? "Client work" : "Internal"}</dd>
        <dt>Value at client rate</dt>
        <dd data-testid="entry-value">{v.kind === "internal" ? "None, internal" : rate == null ? <span className="muted">Pick a client</span>
          : h ? <span className="value-strong">{money(valueOf(minutes!, rate), currency)} ({h} at {rateText(rate)})</span> : `${rateText(rate)} an hour`}</dd>
      </dl>
    </aside>
  );
}

// ---- My time -------------------------------------------------------------------------

export function TimeScreen({ me }: { me: Me }) {
  void me;
  const todayIso = companyDay();
  const [weekStart, setWeekStart] = useState(() => mondayOf(todayIso));
  const [week, setWeek] = useState<Week | null>(null);
  const [timer, setTimer] = useState<Timer | null>(null);
  const [choices, setChoices] = useState<TimeChoices | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // The entry form: new, or editing one.
  const [editing, setEditing] = useState<TimeEntry | null>(null);
  const [entryId, setEntryId] = useState(() => crypto.randomUUID());
  const [date, setDate] = useState(todayIso);
  const [duration, setDuration] = useState("");
  const [target, setTarget] = useState(blank);
  // The timer's own target.
  const [timerTarget, setTimerTarget] = useState(blank);

  const reload = useCallback(() => {
    Promise.all([time.week(weekStart), time.timer()])
      .then(([w, t]) => { setWeek(w); setTimer(t); setError(""); })
      .catch((e) => setError(message(e)));
  }, [weekStart]);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => { time.choices().then(setChoices).catch((e) => setError(message(e))); }, []);
  // Keep the form's date inside the week on show.
  useEffect(() => { setDate((d) => (d >= weekStart && d <= addDays(weekStart, 6) && d <= todayIso ? d : weekStart <= todayIso && todayIso <= addDays(weekStart, 6) ? todayIso : weekStart)); }, [weekStart, todayIso]);

  const locked = week?.status === "submitted" || week?.status === "approved";
  const set = (p: Partial<Target>) => setTarget((t) => ({ ...t, ...p }));

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try { await work(); setError(""); reload(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }

  function resetForm() { setEditing(null); setEntryId(crypto.randomUUID()); setDuration(""); setTarget(blank); }

  async function save(e: FormEvent) {
    e.preventDefault();
    const minutes = parseDuration(duration);
    if (minutes == null || minutes < 1) { setError("Enter the time as hours (1.5), hours and minutes (1:30) or minutes (90m)."); return; }
    const problem = targetProblem(target);
    if (problem) { setError(problem); return; }
    await run(async () => {
      if (editing) await time.update(editing.id, { workDate: date, minutes, ...targetBody(target) });
      else await time.add({ id: entryId, workDate: date, minutes, ...targetBody(target) });
      resetForm();
    });
  }

  function edit(x: TimeEntry) {
    setEditing(x); setDate(x.workDate); setDuration(hm(x.minutes));
    setTarget({ kind: x.partyId ? "client" : "internal", partyId: x.partyId ?? "", workItemId: x.workItemId ?? "", ticketId: x.ticketId ?? "", description: x.description ?? "" });
  }

  const tset = (p: Partial<Target>) => setTimerTarget((t) => ({ ...t, ...p }));
  const week7 = [0, 1, 2, 3, 4, 5, 6].map((n) => addDays(weekStart, n));
  const thisWeek = mondayOf(todayIso);

  return (
    <>
      <h1>Time</h1>
      {error && <p className="error" role="alert">{error}</p>}

      <div className="panel timer">
        {timer ? (
          <div className="row">
            <div>
              <div className="muted">Timer running</div>
              <Elapsed since={timer.startedAt} />
              <div>{targetLabel(timer)}{timer.description ? ` — ${timer.description}` : ""}</div>
            </div>
            <span className="grow" />
            <button className="primary" disabled={busy} onClick={() => run(() => time.stop(crypto.randomUUID(), companyDay()))}>Stop and log</button>
            <button className="link" disabled={busy} onClick={() => run(() => time.discard())}>Discard</button>
          </div>
        ) : (
          <form className="grid4" onSubmit={(e) => {
            e.preventDefault();
            const problem = targetProblem(timerTarget);
            if (problem) { setError(problem); return; }
            void run(() => time.start(targetBody(timerTarget)));
          }}>
            <TargetFields choices={choices} v={timerTarget} set={tset} idp="timer" />
            <button className="primary" disabled={busy}>Start timer</button>
          </form>
        )}
      </div>

      <div className="toolbar" style={{ margin: "1rem 0 .5rem" }}>
        <button className="link" onClick={() => setWeekStart(addDays(weekStart, -7))}>← Previous week</button>
        <strong>{dayLabel(weekStart)} – {dayLabel(addDays(weekStart, 6))}</strong>
        <button className="link" disabled={weekStart >= thisWeek} onClick={() => setWeekStart(addDays(weekStart, 7))}>Next week →</button>
        <span className="grow" />
        {week && <span className={`status ${week.status}`}>{STATUS_LABEL[week.status]}</span>}
      </div>
      {week?.status === "rejected" && <p className="error">Sent back{week.decidedByName ? ` by ${week.decidedByName}` : ""}: {week.decisionNote}. Fix it and submit again.</p>}

      {week && (
        <div className="table-scroll"><table className="weektable">
          <thead><tr><th>Day</th><th>Time</th><th /></tr></thead>
          <tbody>
            {week7.map((d, i) => {
              const rows = week.entries.filter((x) => x.workDate === d);
              return [
                <tr key={d} className="dayrow"><th>{dayLabel(d)}</th><th>{hm(week.days[i] ?? 0)}</th><th /></tr>,
                ...rows.map((x) => (
                  <tr key={x.id}>
                    <td>{targetLabel(x)}{x.description ? ` — ${x.description}` : ""}</td>
                    <td><strong>{hm(x.minutes)}</strong></td>
                    <td>{!locked && <><button className="link" onClick={() => edit(x)}>Edit</button> <button className="link" disabled={busy} onClick={() => run(() => time.remove(x.id))}>Delete</button></>}</td>
                  </tr>
                )),
              ];
            })}
          </tbody>
          <tfoot><tr><td><strong>Week total</strong> · cost {money(week.costMinor, week.currency)}</td><td><strong>{hm(week.minutes)}</strong></td>
            <td>{!locked && <button className="primary" disabled={busy || week.minutes === 0} onClick={() => run(() => time.submit(weekStart))}>Submit week</button>}</td></tr></tfoot>
        </table></div>
      )}

      {!locked && (
        <div className="entry-split" style={{ marginTop: "1rem" }}>
        <form className="panel grid4" onSubmit={save}>
          <h2 style={{ gridColumn: "1 / -1", margin: 0 }}>{editing ? "Edit entry" : "Add time"}</h2>
          <label>Day
            <input type="date" value={date} min={weekStart} max={addDays(weekStart, 6) < todayIso ? addDays(weekStart, 6) : todayIso} onChange={(e) => setDate(e.target.value)} required />
          </label>
          <label>Time
            <input value={duration} placeholder="1.5, 1:30 or 90m" onChange={(e) => setDuration(e.target.value)} required />
          </label>
          <TargetFields choices={choices} v={target} set={set} idp="entry" />
          <div className="row" style={{ gridColumn: "1 / -1" }}>
            <button className="primary" disabled={busy}>{editing ? "Save changes" : "Add entry"}</button>
            {editing && <button type="button" className="link" onClick={resetForm}>Cancel</button>}
          </div>
        </form>
        <EntryCard minutes={parseDuration(duration)} v={target} choices={choices} editing={editing} />
        </div>
      )}
    </>
  );
}

// ---- Timesheets to approve -----------------------------------------------------------

export function TimesheetsScreen({ me }: { me: Me }) {
  const [sheets, setSheets] = useState<PendingSheet[] | null>(null);
  const [open, setOpen] = useState<Week | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => { time.pending().then((s) => { setSheets(s); setError(""); }).catch((e) => setError(message(e))); }, []);
  useEffect(() => { reload(); }, [reload]);

  async function look(s: PendingSheet) {
    try { setOpen(await time.week(s.weekStart, s.userId)); setNote(""); setError(""); } catch (e) { setError(message(e)); }
  }
  async function decide(decision: "approve" | "reject") {
    if (!open) return;
    setBusy(true);
    try { await time.decide(open.userId, open.weekStart, decision, note); setOpen(null); reload(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }

  return (
    <>
      <h1>Timesheets</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {sheets && sheets.length === 0 && <p className="muted">Nothing is waiting for approval.</p>}
      {sheets && sheets.length > 0 && (
        <div className="table-scroll"><table>
          <thead><tr><th>Person</th><th>Week of</th><th>Time</th><th>Cost</th><th /></tr></thead>
          <tbody>{sheets.map((s) => (
            <tr key={`${s.userId}${s.weekStart}`}>
              <td>{s.userName}</td><td>{dayLabel(s.weekStart)}</td><td>{hm(s.minutes)}</td><td>{money(s.costMinor, s.currency)}</td>
              <td><button className="link" onClick={() => look(s)}>Review</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {open && (
        <div className="panel" style={{ marginTop: "1rem" }}>
          <h2 style={{ marginTop: 0 }}>{open.userName} · week of {dayLabel(open.weekStart)}</h2>
          <ul className="plain">{open.entries.map((x) => (
            <li key={x.id}><strong>{hm(x.minutes)}</strong> · {dayLabel(x.workDate)} · {targetLabel(x)}{x.description ? ` — ${x.description}` : ""}</li>
          ))}</ul>
          <p><strong>Total {hm(open.minutes)}</strong> · {money(open.costMinor, open.currency)}</p>
          {open.userId === me.user.id ? <p className="muted">This is your own timesheet. Another partner or the owner approves it.</p> : (
            <label>Reason (needed to send it back)
              <input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
            </label>
          )}
          <div className="row" style={{ marginTop: ".6rem" }}>
            {open.userId !== me.user.id && <button className="primary" disabled={busy} onClick={() => decide("approve")}>Approve</button>}
            {open.userId !== me.user.id && <button className="link" disabled={busy || !note.trim()} onClick={() => decide("reject")}>Send back</button>}
            <button className="link" onClick={() => setOpen(null)}>Close</button>
          </div>
        </div>
      )}
    </>
  );
}

// ---- Report --------------------------------------------------------------------------

export function TimeReportScreen() {
  const today = companyDay();
  const [from, setFrom] = useState(() => addDays(today, -29));
  const [to, setTo] = useState(today);
  const [groupBy, setGroupBy] = useState("customer");
  const [report, setReport] = useState<TimeReport | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    time.report({ from, to, groupBy }).then((r) => { setReport(r); setError(""); }).catch((e) => setError(message(e)));
  }, [from, to, groupBy]);

  return (
    <>
      <h1>Time report</h1>
      <div className="toolbar">
        <label>From <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>To <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
        <label>Group by
          <select value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
            <option value="customer">Customer</option><option value="person">Person</option><option value="work_item">Work item</option>
          </select>
        </label>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {report && !report.everyone && <p className="muted">Showing your own time.</p>}
      {report && (
        <div className="table-scroll"><table style={{ marginTop: ".75rem" }}>
          <thead><tr><th>{groupBy === "person" ? "Person" : groupBy === "work_item" ? "Work item" : "Customer"}</th><th>Time</th><th>Approved</th><th>Cost</th><th>Entries</th></tr></thead>
          <tbody>
            {report.rows.length === 0 && <tr><td colSpan={5} className="muted">No time in this range.</td></tr>}
            {report.rows.map((r) => <tr key={r.key || r.label}><td>{r.label}</td><td>{hm(r.minutes)}</td><td>{hm(r.approvedMinutes)}</td><td>{money(r.costMinor, report.currency)}</td><td>{r.entries}</td></tr>)}
          </tbody>
          <tfoot><tr><td><strong>Total</strong></td><td>{hm(report.minutes)}</td><td>{hm(report.approvedMinutes)}</td><td>{money(report.costMinor, report.currency)}</td><td /></tr></tfoot>
        </table></div>
      )}
      {report && <ClientHoursCard report={report} />}
    </>
  );
}

const rangeText = (rates: number[]) => (rates.length <= 1 ? rateText(rates[0] ?? 0) : `${rateText(rates[0]!)} to ${rateText(rates.at(-1)!)}`);

/** B1: client hours in the range valued at each customer's rate, against what they cost. */
function ClientHoursCard({ report }: { report: TimeReport }) {
  const ch = report.clientHours;
  const hours = Number((ch.minutes / 60).toFixed(2)).toLocaleString();
  return (
    <section className="panel" style={{ marginTop: "1rem" }} aria-labelledby="client-hours-h">
      <h2 id="client-hours-h" style={{ margin: 0 }}>Client hours at their rates</h2>
      <p className="muted small" style={{ marginTop: ".2rem" }}>{hours} hours, {dayLabel(report.from)} to {dayLabel(report.to)}{report.everyone ? "" : ", your own time"}</p>
      {ch.rows.length === 0 ? <p className="muted">No client time in this range.</p> : (
        <>
          <div className="table-scroll"><table>
            <thead><tr><th>Customer</th><th>Hours</th><th className="num">Value</th></tr></thead>
            <tbody>{ch.rows.map((r) => (
              <tr key={r.key}><td>{r.label}</td><td>{hoursText(r.minutes)} at {rangeText(r.rates)}</td><td className="num">{wholeMoney(r.valueMinor)}</td></tr>
            ))}</tbody>
            <tfoot><tr><td><strong>Value</strong></td><td>{hoursText(ch.minutes)}</td><td className="num"><strong>{wholeMoney(ch.valueMinor)}</strong></td></tr></tfoot>
          </table></div>
          <p className="small" style={{ marginBottom: 0 }}>
            Our cost for those hours is {wholeMoney(ch.costMinor)} {costRatesText(ch.costRates, ch.costRateCents)}, so they are worth {wholeMoney(Math.abs(ch.aboveCostMinor))} {ch.aboveCostMinor >= 0 ? "above" : "below"} cost.
          </p>
        </>
      )}
    </section>
  );
}
