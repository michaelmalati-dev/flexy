// Time, Time entry, Timesheet approvals and Time report, as the canvas draws
// them (B4 slice 1), with B1's client rates. The rules stay the build's
// (decision 9): a week runs Monday to Sunday, one timesheet per person; a
// submitted or approved week is locked; no time for future days; at most 24
// hours a day; the timer rounds up to the next minute. Only partners and
// owners approve, never their own.

import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { companyDay } from "./today";
import {
  ApiError, time, type Approvals, type InternalKind, type Me, type PendingSheet, type ProjectHoursCard, type SheetStatus, type TimeChoices, type TimeEntry, type TimeReport, type Timer, type Week,
} from "./api";
import { costRatesText, hoursText, rateAt, rateText, valueOf, wholeMoney } from "./clientRate";
import { download } from "./csv";
import { Icon } from "./icons";
import { Avatar, Card, PageHead, Pill, ProgressBar, StatCard, SuggestionCard, type Tone } from "./kit";
import { gridRows, hoursFigure, pctOf, whereWent, type GridRow } from "./time-grid";
import { roleLabel } from "./kit-math";
import { Suggestions } from "./Suggestions";

type Go = (page: string, id?: string, edit?: boolean) => void;

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const pad = (n: number) => String(n).padStart(2, "0");
/** A date as the person's own calendar sees it (the server never guesses their time zone). */
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (iso: string, n: number) => { const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n); return localDate(d); };
const mondayOf = (iso: string) => { const d = new Date(`${iso}T12:00:00`); return addDays(iso, -((d.getDay() + 6) % 7)); };
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
/** "Nov 30" */
const shortDay = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
/** "Mon 30", the grid's column heading. */
const colDay = (iso: string) => `${new Date(`${iso}T12:00:00`).toLocaleDateString([], { weekday: "short" })} ${Number(iso.slice(8))}`;
const hm = (m: number) => `${Math.floor(m / 60)}:${pad(m % 60)}`;
const money = (minor: number, currency: string) => new Intl.NumberFormat([], { style: "currency", currency }).format(minor / 100);
const STATUS: Record<SheetStatus, { label: string; tone: Tone }> = {
  open: { label: "Open", tone: "gray" }, submitted: { label: "Submitted", tone: "amber" }, approved: { label: "Approved", tone: "green" }, rejected: { label: "Sent back", tone: "red" },
};
/** The rules line under the Time screen, as the canvas writes it (decision 9 and B1). */
const RULES = "A week runs Monday to Sunday, one timesheet per person. A submitted or approved week is locked; a sent-back week can be fixed and sent again. No hours for future days, at most 24 hours a day, and the timer rounds up to the next minute. Members see their own time; partners and owners see everyone’s. Hours feed forecasts, workload and the weekly update, and are valued at cost or the client rate, not billed.";

/** "1.5", "1:30", "90m" or "2h" to whole minutes; null when it isn't a duration. */
export function parseDuration(text: string): number | null {
  const t = text.trim().toLowerCase();
  let m: RegExpExecArray | null;
  if ((m = /^(\d+):(\d{1,2})$/.exec(t))) return Number(m[1]) * 60 + Number(m[2]);
  if ((m = /^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?)?$/.exec(t))) return Math.round(Number(m[1]) * 60);
  if ((m = /^(\d+)\s*(m|min|mins|minutes?)$/.exec(t))) return Number(m[1]);
  return null;
}

/** "TD-31 Bank feed connection", "HELP-2 Sales tax fix", "Acme Corp", "Meetings". */
function shortTarget(e: { companyName: string | null; workItemNumber: number | null; workItemTitle: string | null; ticketNumber: number | null; description: string | null; internalKind: InternalKind | null }) {
  if (e.workItemNumber != null) return `TD-${e.workItemNumber} ${e.workItemTitle ?? ""}`.trim();
  if (e.ticketNumber != null) return `HELP-${e.ticketNumber}${e.description ? ` ${e.description}` : ""}`;
  if (e.companyName) return e.description ? `${e.companyName}, ${e.description}` : e.companyName;
  if (e.internalKind) return e.internalKind === "meetings" ? "Meetings" : "Admin";
  return e.description ?? "Internal time";
}

function Elapsed({ since, className }: { since: string; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.floor((now - new Date(since).getTime()) / 1000));
  return <strong className={className ?? "elapsed"}>{Math.floor(s / 3600)}:{pad(Math.floor(s / 60) % 60)}:{pad(s % 60)}</strong>;
}

type Target = { kind: "client" | "internal"; partyId: string; workItemId: string; ticketId: string; description: string; internalKind: "" | InternalKind };
const blank: Target = { kind: "internal", partyId: "", workItemId: "", ticketId: "", description: "", internalKind: "" };
const targetBody = (v: Target) => ({
  partyId: v.kind === "client" ? v.partyId || null : null, workItemId: v.workItemId || null,
  ticketId: v.kind === "client" ? v.ticketId || null : null, description: v.description.trim() || null,
  internalKind: v.kind === "internal" && !v.workItemId && v.internalKind ? v.internalKind : null,
});
/** Client work needs a client; null when the target is fine. */
const targetProblem = (v: Target) => (v.kind === "client" && !v.partyId ? "Pick which client this time is for, or mark it as internal." : null);
const targetOf = (x: { partyId: string | null; workItemId: string | null; ticketId: string | null; description: string | null; internalKind: InternalKind | null }): Target => ({
  kind: x.partyId ? "client" : "internal", partyId: x.partyId ?? "", workItemId: x.workItemId ?? "", ticketId: x.ticketId ?? "",
  description: x.description ?? "", internalKind: x.internalKind ?? "",
});

/** What the time is for. Client work asks which client (B1); a ticket brings its client along. */
function TargetFields({ choices, v, set, idp, disabled = false, project }: {
  choices: TimeChoices | null; v: Target; set: (p: Partial<Target>) => void; idp: string; disabled?: boolean; project?: string | null;
}) {
  const rateNow = v.kind === "client" && v.partyId ? rateAt(choices, v.partyId, new Date().toISOString()) : null;
  return (
    <>
      <fieldset className="counts-as" disabled={disabled}>
        <legend>Counts as</legend>
        <label className={v.kind === "client" ? "kind-card on" : "kind-card"}>
          <input type="radio" name={`${idp}-kind`} checked={v.kind === "client"} onChange={() => set({ kind: "client", internalKind: "" })} />
          <span><b>Client work</b><span className="kind-sub">Counts toward {project ?? "its project"} and any client it is for</span></span>
        </label>
        <label className={v.kind === "internal" ? "kind-card on" : "kind-card"}>
          <input type="radio" name={`${idp}-kind`} checked={v.kind === "internal"} onChange={() => set({ kind: "internal", partyId: "", ticketId: "" })} />
          <span><b>Internal</b><span className="kind-sub">Counted as team cost only</span></span>
        </label>
      </fieldset>
      {v.kind === "client" && (
        <div className="which-client">
          <label>Which client
            <select value={v.partyId} disabled={disabled} onChange={(e) => set({ partyId: e.target.value, ticketId: "" })}>
              <option value="">Pick a client</option>
              {choices?.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          {rateNow != null && <span className="rate-beside" data-testid="client-rate">{rateText(rateNow)} an hour</span>}
        </div>
      )}
      <label>Work item
        <select value={v.workItemId} disabled={disabled} onChange={(e) => set({ workItemId: e.target.value, ...(e.target.value ? { internalKind: "" as const } : {}) })}>
          <option value="">None</option>
          {choices?.workItems.map((w) => <option key={w.id} value={w.id}>TD-{w.number} {w.title}</option>)}
        </select>
      </label>
      {v.kind === "client" && (
        <label>Ticket
          <select value={v.ticketId} disabled={disabled} onChange={(e) => {
            const t = choices?.tickets.find((x) => x.id === e.target.value);
            set(t ? { ticketId: t.id, partyId: t.partyId } : { ticketId: "" });
          }}>
            <option value="">None</option>
            {choices?.tickets.filter((t) => !v.partyId || t.partyId === v.partyId).map((t) => <option key={t.id} value={t.id}>HELP-{t.number} {t.subject} ({t.companyName})</option>)}
          </select>
        </label>
      )}
      {v.kind === "internal" && !v.workItemId && (
        <label>What it was
          <select value={v.internalKind} disabled={disabled} onChange={(e) => set({ internalKind: e.target.value as Target["internalKind"] })}>
            <option value="">Other internal time</option>
            <option value="meetings">Meetings</option>
            <option value="admin">Admin</option>
          </select>
        </label>
      )}
    </>
  );
}

/** B1: what the entry costs and, for client work, what it is worth at the client's rate. */
function EntryCard({ minutes, v, choices, editing }: { minutes: number | null; v: Target; choices: TimeChoices | null; editing: TimeEntry | null }) {
  const costRate = editing?.costRateCents ?? choices?.costRateCents ?? 9000;
  const currency = choices?.currency ?? "USD";
  const at = editing?.loggedAt ?? new Date().toISOString();
  const rate = v.kind === "client" && v.partyId ? rateAt(choices, v.partyId, at) : null;
  const h = minutes != null && minutes > 0 ? hoursText(minutes) : null;
  return (
    <aside className="kit-card side-card" aria-label="This entry">
      <h3>This entry</h3>
      <dl className="facts">
        <dt>Cost</dt><dd>{h ? `${money(valueOf(minutes!, costRate), currency)} (${h} at ${rateText(costRate)} loaded)` : "—"}</dd>
        <dt>Counts as</dt><dd>{v.kind === "client" ? "Client work" : "Internal"}</dd>
        <dt>Value at client rate</dt>
        <dd data-testid="entry-value">{v.kind === "internal" ? "None, internal" : rate == null ? <span className="muted">Pick a client</span>
          : h ? <span className="value-strong">{money(valueOf(minutes!, rate), currency)} ({h} at {rateText(rate)})</span> : `${rateText(rate)} an hour`}</dd>
      </dl>
    </aside>
  );
}

// ---- Time entry ----------------------------------------------------------------------

/** One entry on its own page (the canvas's Time entry), or a new one ("Add time"). */
function EntryPage({ week, entry, day, start, choices, today, onBack, onSaved }: {
  week: Week; entry: TimeEntry | null; day: string; start: Target; choices: TimeChoices | null; today: string; onBack: () => void; onSaved: () => void;
}) {
  const locked = week.status === "submitted" || week.status === "approved";
  const [id] = useState(() => crypto.randomUUID());
  const [date, setDate] = useState(entry?.workDate ?? day);
  const [duration, setDuration] = useState(entry ? hm(entry.minutes) : "");
  const [target, setTarget] = useState<Target>(entry ? targetOf(entry) : start);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<Target>) => setTarget((t) => ({ ...t, ...p }));
  const last = addDays(week.weekStart, 6) < today ? addDays(week.weekStart, 6) : today;
  const minutes = parseDuration(duration);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (minutes == null || minutes < 1) { setError("Enter the time as hours (1.5), hours and minutes (1:30) or minutes (90m)."); return; }
    const problem = targetProblem(target);
    if (problem) { setError(problem); return; }
    setBusy(true); setError("");
    try {
      if (entry) await time.update(entry.id, { workDate: date, minutes, ...targetBody(target) });
      else await time.add({ id, workDate: date, minutes, ...targetBody(target) });
      onSaved();
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  async function remove() {
    if (!entry) return;
    setBusy(true); setError("");
    try { await time.remove(entry.id); onSaved(); } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }

  const heading = entry ? `${hoursFigure(entry.minutes)} hours on ${entry.workItemNumber != null ? `TD-${entry.workItemNumber}` : entry.ticketNumber != null ? `HELP-${entry.ticketNumber}` : shortTarget(entry)}` : "New time";
  const sub = entry ? [entry.workItemTitle ?? entry.ticketSubject, entry.projectName ?? entry.companyName, dayLabel(entry.workDate)].filter(Boolean).join(" · ") : `Week of ${shortDay(week.weekStart)}`;
  const status = STATUS[week.status];
  const submitted = week.submittedAt ? `, submitted ${shortDay(week.submittedAt.slice(0, 10))}` : "";

  return (
    <>
      <PageHead title={entry ? "Time entry" : "Add time"} actions={<button type="button" className="secondary" onClick={onBack}>Back to the week</button>} />
      {error && <p className="error" role="alert">{error}</p>}
      <div className="split-main">
        <form className="kit-card entry-form" onSubmit={save} noValidate>
          <div className="entry-head">
            <div><h2>{heading}</h2><p className="kit-sub">{sub}</p></div>
            <Pill tone={status.tone}>{status.label}</Pill>
          </div>
          <label>Note
            <textarea rows={3} maxLength={500} value={target.description} disabled={locked} onChange={(e) => set({ description: e.target.value })} />
          </label>
          <div className="field-row">
            <label>Day
              <input type="date" value={date} min={week.weekStart} max={last} disabled={locked} onChange={(e) => setDate(e.target.value)} required />
            </label>
            <label>Length
              <input value={duration} placeholder="1.5, 1:30 or 90m" disabled={locked} onChange={(e) => setDuration(e.target.value)} required />
            </label>
          </div>
          <TargetFields choices={choices} v={target} set={set} idp="entry" disabled={locked} project={entry?.projectName ?? null} />
          {!locked && (
            <div className="row">
              <button className="primary" disabled={busy}>{entry ? "Save" : "Add entry"}</button>
              {entry && <button type="button" className="secondary danger" disabled={busy} onClick={() => void remove()}>Delete</button>}
              <button type="button" className="link" onClick={onBack}>Cancel</button>
            </div>
          )}
          {locked && <p className="muted small">This week is {week.status}, so this entry takes no changes.</p>}
        </form>
        <div className="side-stack">
          <EntryCard minutes={minutes} v={target} choices={choices} editing={entry} />
          <Card title="Week">
            <dl className="facts">
              <dt>Week</dt><dd>{shortDay(week.weekStart)}{submitted}</dd>
              {/* The canvas names one approver; here any partner or owner approves, never the person themselves (decision 9). */}
              <dt>Approver</dt><dd>A partner or owner</dd>
              <dt>Status</dt><dd>{week.status === "submitted" ? "Locked until reviewed" : week.status === "approved" ? `Approved${week.decidedByName ? ` by ${week.decidedByName}` : ""}` : week.status === "rejected" ? "Sent back, can be fixed" : "Open"}</dd>
            </dl>
          </Card>
        </div>
      </div>
    </>
  );
}

// ---- Timer ---------------------------------------------------------------------------

/** The timer card: what runs, or what it starts on (the latest thing worked on), and Stop and save. */
function TimerCard({ timer, rows, choices, busy, run, onError, phone = false, todayIso, todayEntries }: {
  timer: Timer | null; rows: GridRow[]; choices: TimeChoices | null; busy: boolean; run: (w: () => Promise<unknown>) => Promise<void>; onError: (m: string) => void;
  phone?: boolean; todayIso: string; todayEntries: TimeEntry[];
}) {
  const [pick, setPick] = useState("");
  const [other, setOther] = useState<Target>(blank);
  // With nothing logged yet, the timer starts as internal time unless the person says what it is for.
  const [saying, setSaying] = useState(false);
  const chosen = rows.find((r) => r.key === pick) ?? (pick === "" ? rows[0] : undefined);
  const otherOpen = pick === "other" || rows.length === 0;
  const showFields = pick === "other" || (rows.length === 0 && saying);
  async function start() {
    if (otherOpen) {
      const problem = targetProblem(other);
      if (problem) { onError(problem); return; }
      await run(() => time.start(targetBody(other)));
    } else if (chosen) {
      await run(() => time.start(chosen.target));
    }
  }
  const startLabel = otherOpen ? "Start timer" : `Start on ${chosen!.short}`;
  const body = timer ? (
    <>
      <Elapsed since={timer.startedAt} className={phone ? "timer-big running" : "timer-figure running"} />
      <p className={phone ? "timer-target" : "kit-sub"}>{phone ? shortTarget(timer) : `Running on ${shortTarget(timer)}`}</p>
      <div className="row">
        <button className={phone ? "primary wide" : "primary"} disabled={busy} onClick={() => void run(() => time.stop(crypto.randomUUID(), companyDay()))}><Icon name="clock" size={16} />Stop and save</button>
        <button className="ghost" disabled={busy} onClick={() => void run(() => time.discard())}>Discard</button>
      </div>
    </>
  ) : (
    <>
      <strong className={phone ? "timer-big" : "timer-figure"}>0:00:00</strong>
      <p className={phone ? "timer-target" : "kit-sub"}>Nothing running</p>
      {rows.length > 0 && (
        <label className="timer-on">Start on
          <select value={otherOpen ? "other" : chosen?.key ?? ""} onChange={(e) => setPick(e.target.value)}>
            {rows.map((r) => <option key={r.key} value={r.key}>{r.short}{r.short !== r.label ? ` ${r.label}` : ""}</option>)}
            <option value="other">Something else…</option>
          </select>
        </label>
      )}
      {rows.length === 0 && !saying && <button type="button" className="link" onClick={() => setSaying(true)}>Say what it’s for</button>}
      {showFields && <div className="stack"><TargetFields choices={choices} v={other} set={(p) => setOther((t) => ({ ...t, ...p }))} idp={phone ? "ptimer" : "timer"} /></div>}
      <button className={phone ? "primary wide" : "primary"} disabled={busy} onClick={() => void start()}><Icon name="clock" size={16} />{startLabel}</button>
    </>
  );
  if (!phone) return <Card title="Timer" className="timer-card">{body}</Card>;
  const total = todayEntries.reduce((a, e) => a + e.minutes, 0);
  return (
    <div className="phone-timer">
      <div className="kit-card timer-phone-card" aria-label="Timer">{body}</div>
      <Card title="Today so far">
        <dl className="facts lined">
          {todayEntries.length === 0 && <><dt className="muted">Nothing logged for {shortDay(todayIso)} yet</dt><dd /></>}
          {todayEntries.map((e) => <FactRow key={e.id} label={shortTarget(e)} value={`${hoursFigure(e.minutes)} h`} />)}
          <FactRow label="Total" value={`${hoursFigure(total)} h`} strong />
        </dl>
      </Card>
    </div>
  );
}

function FactRow({ label, value, strong = false }: { label: ReactNode; value: ReactNode; strong?: boolean }) {
  return <><dt>{label}</dt><dd className={strong ? "strong" : undefined}>{value}</dd></>;
}

// ---- Time: the week ------------------------------------------------------------------

type View = { mode: "week" } | { mode: "entry"; entry: TimeEntry | null; day: string; start: Target } | { mode: "cell"; row: GridRow; day: number };

export function TimeScreen({ me, go }: { me: Me; go?: Go }) {
  const todayIso = companyDay();
  const approver = me.can.includes("time:approve");
  const [weekStart, setWeekStart] = useState(() => mondayOf(todayIso));
  const [week, setWeek] = useState<Week | null>(null);
  const [timer, setTimer] = useState<Timer | null>(null);
  const [choices, setChoices] = useState<TimeChoices | null>(null);
  const [lastWeek, setLastWeek] = useState<Approvals | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<View>({ mode: "week" });

  const reload = useCallback(() => {
    Promise.all([time.week(weekStart), time.timer()])
      .then(([w, t]) => { setWeek(w); setTimer(t); setError(""); })
      .catch((e) => setError(message(e)));
  }, [weekStart]);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => { time.choices().then(setChoices).catch((e) => setError(message(e))); }, []);
  useEffect(() => { if (approver) time.approvals().then(setLastWeek).catch(() => setLastWeek(null)); }, [approver]);

  const rows = useMemo(() => (week ? gridRows(week.entries, week.weekStart) : []), [week]);
  const locked = week?.status === "submitted" || week?.status === "approved";
  const thisWeek = mondayOf(todayIso);
  const days = useMemo(() => [0, 1, 2, 3, 4, 5, 6].map((n) => addDays(weekStart, n)), [weekStart]);
  // Product share as the week goes on: work item hours so far over all hours so far.
  const shareSeries = useMemo(() => {
    if (!week) return [];
    let all = 0, product = 0;
    return days.map((d) => {
      for (const e of week.entries.filter((x) => x.workDate === d)) { all += e.minutes; if (e.workItemId) product += e.minutes; }
      return pctOf(product, all);
    });
  }, [week, days]);

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try { await work(); setError(""); reload(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }

  if (week && view.mode === "entry") {
    return <EntryPage key={view.entry?.id ?? `new-${view.day}`} week={week} entry={view.entry} day={view.day} start={view.start} choices={choices} today={todayIso}
      onBack={() => setView({ mode: "week" })} onSaved={() => { setView({ mode: "week" }); reload(); }} />;
  }

  const newDay = weekStart <= todayIso && todayIso <= addDays(weekStart, 6) ? todayIso : weekStart;
  function openCell(row: GridRow, i: number) {
    const cell = row.cells[i]!;
    if (cell.length === 1) setView({ mode: "entry", entry: cell[0]!, day: days[i]!, start: blank });
    else if (cell.length === 0) setView({ mode: "entry", entry: null, day: days[i]!, start: targetOf(row.target) });
    else setView({ mode: "cell", row, day: i });
  }

  const w = week ? whereWent(week.entries) : null;
  const weekly = week?.weeklyHours ?? 40;
  const left = week ? Math.max(0, weekly * 60 - week.minutes) : 0;
  const daySeries = week?.days.map((m) => m / 60) ?? [];
  const missing = lastWeek?.rows.filter((r) => r.status === "open" || r.status === "rejected") ?? null;
  const costRate = choices?.costRateCents ?? 9000;
  const todayEntries = week?.entries.filter((e) => e.workDate === todayIso) ?? [];

  return (
    <>
      <PageHead title="Time"
        subtitle={<><span className="desk-only">Week of {shortDay(weekStart)}.</span><span className="phone-only">Today, {shortDay(todayIso)}</span></>}
        actions={(
          <>
            {go && <button className="secondary" onClick={() => go("time-report")}><Icon name="chart" size={16} />Report</button>}
            {go && approver && <button className="secondary" onClick={() => go("timesheets")}><Icon name="check" size={16} />Approvals</button>}
            {!locked && week && <button className="primary" onClick={() => setView({ mode: "entry", entry: null, day: newDay, start: blank })}><Icon name="plus" size={16} />Add a row</button>}
          </>
        )} />
      {error && <p className="error" role="alert">{error}</p>}

      {weekStart === thisWeek && (
        <div className="phone-only">
          <TimerCard phone timer={timer} rows={rows} choices={choices} busy={busy} run={run} onError={setError} todayIso={todayIso} todayEntries={todayEntries} />
        </div>
      )}
      {weekStart === thisWeek && <Suggestions screen="time" />}

      {week && w && (
        <div className="stat-grid">
          <StatCard label="Logged this week" value={`${hoursFigure(week.minutes)} h`} spark={{ values: daySeries, label: "Hours per day" }}
            note={left > 0 ? `${hoursFigure(left)} h left to log` : week.minutes > weekly * 60 ? `${hoursFigure(week.minutes - weekly * 60)} h over ${weekly}` : `All ${weekly} h logged`}
            noteTone={left > 0 ? "amber" : week.minutes > weekly * 60 ? "red" : "green"} />
          <StatCard label="On product work" value={`${pctOf(w.product, w.total)}%`} spark={{ values: shareSeries, label: "Product share", colour: "#16A34A" }}
            note={`${hoursFigure(w.product)} of ${hoursFigure(w.total)} h`} noteTone="green" />
          <StatCard label="Cost of this week" value={wholeMoney(week.costMinor)} note={`${hoursFigure(week.minutes)} h at ${rateText(costRate)} loaded`} />
          {approver && missing && (
            <StatCard label="Missing timesheets" value={String(missing.length)}
              note={missing.length === 0 ? "None, last week" : `${missing.map((m) => m.userName).join(", ")}, last week`} noteTone={missing.length === 0 ? "green" : "red"} />
          )}
        </div>
      )}

      {week?.status === "rejected" && <p className="error">Sent back{week.decidedByName ? ` by ${week.decidedByName}` : ""}: {week.decisionNote}. Fix it and submit again.</p>}

      {week && w && (
        <div className="split-main time-split">
          <div className="main-stack">
            <section className="kit-card grid-card" aria-labelledby="week-h">
              <div className="kit-card-head">
                <div><h3 id="week-h">Week of {shortDay(weekStart)}</h3><p className="kit-sub">Hours by task. Click a cell to edit it.</p></div>
                <div className="kit-actions week-nav">
                  <span className="muted small">{me.user.name}</span>
                  <button className="icon-btn prev" aria-label="Previous week" onClick={() => setWeekStart(addDays(weekStart, -7))}><Icon name="chevronRight" size={16} /></button>
                  <button className="icon-btn next" aria-label="Next week" disabled={weekStart >= thisWeek} onClick={() => setWeekStart(addDays(weekStart, 7))}><Icon name="chevronRight" size={16} /></button>
                  <Pill tone={STATUS[week.status].tone}>{STATUS[week.status].label}</Pill>
                </div>
              </div>
              <div className="table-scroll">
                <table className="time-grid">
                  <thead><tr><th scope="col">Task</th>{days.map((d) => <th key={d} scope="col" className="num">{colDay(d)}</th>)}<th scope="col" className="num">Total</th></tr></thead>
                  <tbody>
                    {rows.length === 0 && <tr><td colSpan={9} className="muted">No time this week yet. Add a row, or start the timer.</td></tr>}
                    {rows.map((r) => (
                      <tr key={r.key}>
                        <th scope="row" className="task">
                          <span className="task-name">{r.label}</span>
                          <span className="task-key">{r.keyLine} <Pill tone={r.tag === "Product" ? "indigo" : "gray"} dot={false}>{r.tag}</Pill></span>
                        </th>
                        {days.map((d, i) => {
                          const m = r.days[i]!;
                          const future = d > todayIso;
                          const disabled = future || (locked && m === 0);
                          return (
                            <td key={d} className="num">
                              <button className={m > 0 ? "cell filled" : "cell"} disabled={disabled} onClick={() => openCell(r, i)}
                                aria-label={`${r.label}, ${dayLabel(d)}: ${m > 0 ? `${hoursFigure(m)} hours` : "no time"}`}>
                                {m > 0 ? hoursFigure(m) : "–"}
                              </button>
                            </td>
                          );
                        })}
                        <td className="num total">{hoursFigure(r.minutes)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot><tr><th scope="row">Total</th>{week.days.map((m, i) => <td key={i} className="num">{hoursFigure(m)}</td>)}<td className="num total">{hoursFigure(week.minutes)}</td></tr></tfoot>
                </table>
              </div>
            </section>
            {view.mode === "cell" && (
              <Card title={`${view.row.label}, ${dayLabel(days[view.day]!)}`} subtitle="This cell holds more than one entry. Open one to change it."
                actions={<button className="ghost" onClick={() => setView({ mode: "week" })}>Close</button>}>
                <dl className="facts lined">
                  {view.row.cells[view.day]!.map((e) => (
                    <FactRow key={e.id} label={e.description ?? shortTarget(e)} value={<button className="link" onClick={() => setView({ mode: "entry", entry: e, day: e.workDate, start: blank })}>{hoursFigure(e.minutes)} h</button>} />
                  ))}
                </dl>
                {!locked && <div><button className="secondary" onClick={() => setView({ mode: "entry", entry: null, day: days[view.day]!, start: targetOf(view.row.target) })}><Icon name="plus" size={16} />Add time here</button></div>}
              </Card>
            )}
          </div>

          <div className="side-stack">
            {weekStart === thisWeek && <div className="desk-only"><TimerCard timer={timer} rows={rows} choices={choices} busy={busy} run={run} onError={setError} todayIso={todayIso} todayEntries={todayEntries} /></div>}
            <Card title="Submit this week">
              <dl className="facts lined">
                <FactRow label="Logged" value={`${hoursFigure(week.minutes)} of ${weekly} hours`} strong />
                <FactRow label="Product work" value={`${hoursFigure(w.product)} hours`} />
                <FactRow label="Support" value={`${hoursFigure(w.support)} hours`} />
                {w.client > 0 && <FactRow label="Other client work" value={`${hoursFigure(w.client)} hours`} />}
                <FactRow label="Meetings and admin" value={`${hoursFigure(w.meetings + w.admin)} hours`} />
                {w.other > 0 && <FactRow label="Other internal" value={`${hoursFigure(w.other)} hours`} />}
              </dl>
              <p className="kit-sub">A partner approves timesheets. Nobody approves their own.</p>
              {week.status === "open" || week.status === "rejected" ? (
                <div><button className="primary" disabled={busy || week.minutes === 0} onClick={() => void run(() => time.submit(weekStart))}>Submit for approval</button></div>
              ) : week.status === "submitted" ? (
                <p className="done-note" role="status"><b>Submitted.</b> Waiting on a partner or owner, who approves your hours. The week is locked until then.</p>
              ) : (
                <p className="done-note" role="status"><b>Approved{week.decidedByName ? ` by ${week.decidedByName}` : ""}.</b> The week is locked.</p>
              )}
            </Card>
            <Card title="Where the hours went">
              <div className="bars">
                {([["Product work", w.product, "indigo"], ["Support", w.support, "green"], ["Client work", w.client, "amber"], ["Meetings", w.meetings, "gray"], ["Admin", w.admin, "gray"], ["Other", w.other, "gray"]] as const)
                  .filter(([, m], i) => i < 2 || m > 0)
                  .map(([label, m, tone]) => (
                    <div key={label} className="bar-row">
                      <div className="bar-head"><span>{label}</span><span className="muted">{hoursFigure(m)} h</span></div>
                      <ProgressBar value={m} whole={Math.max(1, w.total)} tone={tone} label={`${label}: ${hoursFigure(m)} of ${hoursFigure(w.total)} hours`} />
                    </div>
                  ))}
              </div>
            </Card>
          </div>
        </div>
      )}
      <p className="rules-note">{RULES}</p>
    </>
  );
}

// ---- Timesheet approvals ---------------------------------------------------------------

export function TimesheetsScreen({ me, go }: { me: Me; go?: Go }) {
  void go;
  const [weekStart, setWeekStart] = useState<string | undefined>(undefined);
  const [data, setData] = useState<Approvals | null>(null);
  const [open, setOpen] = useState<Week | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const today = companyDay();

  const reload = useCallback(() => { time.approvals(weekStart).then((d) => { setData(d); setError(""); }).catch((e) => setError(message(e))); }, [weekStart]);
  useEffect(() => { reload(); }, [reload]);

  async function look(userId: string, ws: string) {
    try { setOpen(await time.week(ws, userId)); setNote(""); setError(""); } catch (e) { setError(message(e)); }
  }
  async function decide(decision: "approve" | "reject") {
    if (!open) return;
    setBusy(true);
    try { await time.decide(open.userId, open.weekStart, decision, note); setOpen(null); reload(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }
  // Clean: submitted, someone else's, and no more than their weekly hours.
  const clean = data?.rows.filter((r) => r.status === "submitted" && !r.mine && r.minutes <= r.weeklyHours * 60) ?? [];
  async function approveClean() {
    if (!data) return;
    setBusy(true); setError(""); setNotice("");
    let done = 0;
    try {
      for (const r of clean) { await time.decide(r.userId, data.weekStart, "approve"); done++; }
      setNotice(`Approved ${done} timesheet${done === 1 ? "" : "s"}.`);
    } catch (e) { setError(`${done ? `Approved ${done}, then: ` : ""}${message(e)}`); } finally { setBusy(false); reload(); }
  }
  const ws = data?.weekStart;
  const note2 = (r: Approvals["rows"][number]) => {
    if (r.status === "open" && r.minutes === 0) return "Not submitted";
    const over = r.minutes - r.weeklyHours * 60;
    const split = `${hoursFigure(r.productMinutes)} product, ${hoursFigure(r.minutes - r.productMinutes)} other`;
    return over > 0 ? `${hoursFigure(over)} h over ${r.weeklyHours}, ${split}` : split;
  };

  return (
    <>
      <PageHead title="Timesheet approvals"
        subtitle={ws ? `Week of ${shortDay(ws)}. You cannot approve your own hours.` : "You cannot approve your own hours."}
        actions={<button className="primary" disabled={busy || clean.length === 0} onClick={() => void approveClean()}><Icon name="check" size={16} />Approve all clean ones</button>} />
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {ws && <Suggestions screen="timesheets" q={{ week: ws }} onOpen={(id) => void look(id, ws)} />}
      {ws && (
        <div className="toolbar week-nav">
          <button className="icon-btn prev" aria-label="Previous week" onClick={() => { setWeekStart(addDays(ws, -7)); setOpen(null); }}><Icon name="chevronRight" size={16} /></button>
          <strong>Week of {shortDay(ws)}</strong>
          <button className="icon-btn next" aria-label="Next week" disabled={ws >= mondayOf(today)} onClick={() => { setWeekStart(addDays(ws, 7)); setOpen(null); }}><Icon name="chevronRight" size={16} /></button>
        </div>
      )}
      {data && (
        <section className="kit-card flush">
          <div className="table-scroll"><table>
            <thead><tr><th>Person</th><th className="num">Hours</th><th>Note</th><th>Status</th><th /></tr></thead>
            <tbody>
              {data.rows.length === 0 && <tr><td colSpan={5} className="muted">Nobody logs time yet.</td></tr>}
              {data.rows.map((r) => (
                <tr key={r.userId}>
                  <td><span className="person"><Avatar name={r.userName} seed={r.userId} />{r.userName}{r.mine ? " (you)" : ""}</span></td>
                  <td className="num">{hoursFigure(r.minutes)} h</td>
                  <td>{note2(r)}</td>
                  <td><Pill tone={STATUS[r.status].tone}>{r.status === "open" ? "Not submitted" : STATUS[r.status].label}</Pill></td>
                  <td className="num">{r.status === "submitted" && !r.mine && <button className="secondary" onClick={() => void look(r.userId, data.weekStart)}>Review</button>}
                    {(r.status === "approved" || (r.status === "submitted" && r.mine)) && r.minutes > 0 && <button className="link" onClick={() => void look(r.userId, data.weekStart)}>Open</button>}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </section>
      )}
      {data && data.otherWeeks.length > 0 && <OtherWeeks sheets={data.otherWeeks} onPick={(s) => { setWeekStart(s.weekStart); void look(s.userId, s.weekStart); }} />}
      {open && (
        <Card title={`${open.userName} · week of ${shortDay(open.weekStart)}`} className="review-card">
          <dl className="facts lined">{open.entries.map((x) => (
            <FactRow key={x.id} label={`${dayLabel(x.workDate)} · ${shortTarget(x)}`} value={`${hoursFigure(x.minutes)} h`} />
          ))}<FactRow label="Total" value={`${hoursFigure(open.minutes)} h · ${money(open.costMinor, open.currency)}`} strong /></dl>
          {open.status === "submitted" && (open.userId === me.user.id ? <p className="muted">This is your own timesheet. Another partner or the owner approves it.</p> : (
            <label>Reason (needed to send it back)
              <input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
            </label>
          ))}
          <div className="row">
            {open.status === "submitted" && open.userId !== me.user.id && <button className="primary" disabled={busy} onClick={() => void decide("approve")}>Approve</button>}
            {open.status === "submitted" && open.userId !== me.user.id && <button className="secondary" disabled={busy || !note.trim()} onClick={() => void decide("reject")}>Send back</button>}
            <button className="link" onClick={() => setOpen(null)}>Close</button>
          </div>
        </Card>
      )}
    </>
  );
}

function OtherWeeks({ sheets, onPick }: { sheets: PendingSheet[]; onPick: (s: PendingSheet) => void }) {
  return (
    <Card title="Also waiting" subtitle="Timesheets submitted for other weeks">
      <dl className="facts lined">{sheets.map((s) => (
        <FactRow key={`${s.userId}${s.weekStart}`} label={`${s.userName}, week of ${shortDay(s.weekStart)}`} value={<button className="link" onClick={() => onPick(s)}>{hoursFigure(s.minutes)} h, review</button>} />
      ))}</dl>
    </Card>
  );
}

// ---- Time report ---------------------------------------------------------------------

const GROUPS = [{ id: "customer", label: "By customer" }, { id: "project", label: "By project" }, { id: "person", label: "By person" }, { id: "work_item", label: "By work item" }] as const;
type Group = (typeof GROUPS)[number]["id"];

export function TimeReportScreen({ me, go }: { me?: Me; go?: Go }) {
  const today = companyDay();
  const [from, setFrom] = useState(() => addDays(today, -29));
  const [to, setTo] = useState(today);
  const [groupBy, setGroupBy] = useState<Group>("customer");
  const [report, setReport] = useState<TimeReport | null>(null);
  const [cards, setCards] = useState<ProjectHoursCard[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    // The person tab reads the report's people; the rows can stay grouped by customer.
    time.reportWithCards({ from, to, groupBy: groupBy === "person" ? "person" : groupBy })
      .then((r) => { setReport(r.report); setCards(r.cards); setError(""); }).catch((e) => setError(message(e)));
  }, [from, to, groupBy]);

  const r = report;
  const change = r && r.previousMinutes > 0 ? Math.round(((r.minutes - r.previousMinutes) / r.previousMinutes) * 100) : null;
  // The sparklines go week by week across the range.
  const weekly = (values: number[]) => { const out: number[] = []; for (let i = 0; i < values.length; i += 7) out.push(values.slice(i, i + 7).reduce((a, b) => a + b, 0)); return out; };
  const weekAll = r ? weekly(r.daily.map((d) => d.minutes)) : [];
  const weekProduct = r ? weekly(r.daily.map((d) => d.productMinutes)) : [];

  function exportCsv() {
    if (!r) return;
    const head = groupBy === "person" ? ["Person", "Logged (h)", "Product (h)", "Other (h)", "Over weekly hours (h)", "Weeks not submitted"] : [GROUPS.find((g) => g.id === groupBy)!.label.replace("By ", "").replace(/^./, (c) => c.toUpperCase()), "Logged (h)", "Approved (h)", "Cost", "Entries"];
    const rows = groupBy === "person"
      ? r.people.map((p) => [p.name, hoursFigure(p.minutes), hoursFigure(p.productMinutes), hoursFigure(p.otherMinutes), hoursFigure(p.overMinutes), p.missingWeeks])
      : r.rows.map((x) => [x.label, hoursFigure(x.minutes), hoursFigure(x.approvedMinutes), (x.costMinor / 100).toFixed(2), x.entries]);
    download(`time-report-${from}-to-${to}.csv`, [head, ...rows]);
  }

  return (
    <>
      <PageHead title="Time report" subtitle="From and to dates, grouped by customer, project or person."
        crumb={go ? <button className="link" onClick={() => go("time")}>Time</button> : undefined}
        actions={<>
          <button className="secondary" disabled={!r} onClick={exportCsv}><Icon name="table" size={16} />Export</button>
          {go && <button className="secondary" onClick={() => go("time")}><Icon name="clock" size={16} />Time</button>}
        </>} />
      <div className="toolbar">
        <label>From <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>To <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {r && !r.everyone && <p className="muted">Showing your own time.</p>}
      {r && (
        <div className="stat-grid">
          <StatCard label="Hours logged" value={hoursFigure(r.minutes)} spark={{ values: weekAll.map((m) => m / 60), label: "Hours" }}
            note={change == null ? "Nothing to compare with" : `${change >= 0 ? "Up" : "Down"} ${Math.abs(change)}% on the days before`} noteTone={change == null ? "gray" : change >= 0 ? "green" : "amber"} />
          <StatCard label="On product work" value={`${pctOf(r.productMinutes, r.minutes)}%`} spark={{ values: weekProduct.map((p, i) => pctOf(p, weekAll[i]!)), label: "Product share", colour: "#16A34A" }}
            note={`${hoursFigure(r.productMinutes)} of ${hoursFigure(r.minutes)} h`} noteTone="green" />
          <StatCard label="Cost of hours" value={wholeMoney(r.costMinor)} note={`${rateText(r.clientHours.costRateCents)} an hour, loaded`} />
          <StatCard label="Capacity used" value={`${pctOf(r.minutes, r.capacityMinutes)}%`} note={`${hoursFigure(r.minutes)} of ${hoursFigure(r.capacityMinutes)} hours`}
            noteTone={r.capacityMinutes > 0 && r.minutes > r.capacityMinutes ? "red" : "gray"} />
        </div>
      )}
      {cards.map((c) => (
        <SuggestionCard key={c.key} card={c} onDismissed={() => setCards((l) => l.filter((x) => x.key !== c.key))}
          title={`${c.projectName} has used ${c.usedPct}% of its hours`}
          body={c.projectedHours == null
            ? `None of its work is done yet, and ${hoursFigure(Math.round((c.budgetHours - c.hoursUsed) * 60))} of its ${c.budgetHours} hours are left.`
            : c.projectedHours > c.budgetHours
              ? `At this pace it needs about ${c.projectedHours} hours, ${c.projectedHours - c.budgetHours} more than its ${c.budgetHours} hour budget.`
              : `At this pace it finishes close to its ${c.budgetHours} hour budget.`}
          because={`${c.hoursUsed} of ${c.budgetHours} hours used with ${c.progress}% of the tasks done.`}
          actions={go && <>
            <button className="primary small-btn" onClick={() => go("projects", c.projectId)}>See the project</button>
            {me?.can.includes("plan:edit") && <button className="secondary small-btn" onClick={() => go("projects", c.projectId, true)}>Raise the budget</button>}
          </>} />
      ))}
      <div className="tabs" role="tablist" aria-label="Group the report">
        {GROUPS.map((g) => <button key={g.id} role="tab" aria-selected={groupBy === g.id} className={groupBy === g.id ? "tab on" : "tab"} onClick={() => setGroupBy(g.id)}>{g.label}</button>)}
      </div>
      {r && (
        <section className="kit-card flush"><div className="table-scroll"><table className="report-table">
          <thead><tr><th>{groupBy === "work_item" ? "Work item" : groupBy === "project" ? "Project" : groupBy === "person" ? "Person" : "Customer"}</th><th className="num">Time</th><th className="num">Approved</th><th className="num">Cost</th><th className="num">Entries</th></tr></thead>
          <tbody>
            {r.rows.length === 0 && <tr><td colSpan={5} className="muted">No time in this range.</td></tr>}
            {r.rows.map((x) => <tr key={x.key || x.label}><td>{x.label}</td><td className="num">{hm(x.minutes)}</td><td className="num">{hm(x.approvedMinutes)}</td><td className="num">{wholeMoney(x.costMinor)}</td><td className="num">{x.entries}</td></tr>)}
          </tbody>
          <tfoot><tr><td><strong>Total</strong></td><td className="num">{hm(r.minutes)}</td><td className="num">{hm(r.approvedMinutes)}</td><td className="num">{wholeMoney(r.costMinor)}</td><td /></tr></tfoot>
        </table></div></section>
      )}
      {r && (
        <div className="split-main report-split">
        <section className="kit-card flush" aria-label="People"><div className="table-scroll"><table className="people-table">
          <thead><tr><th>Person</th><th className="num">Logged</th><th className="num">Product</th><th className="num">Other</th><th>On product work</th><th>Flag</th></tr></thead>
          <tbody>
            {r.people.length === 0 && <tr><td colSpan={6} className="muted">No time in this range.</td></tr>}
            {r.people.map((p) => (
              <tr key={p.userId}>
                <td><span className="person"><Avatar name={p.name} seed={p.userId} /><span>{p.name}<span className="muted small block">{roleLabel(p.role)}</span></span></span></td>
                <td className="num">{hoursFigure(p.minutes)} h</td><td className="num">{hoursFigure(p.productMinutes)} h</td><td className="num">{hoursFigure(p.otherMinutes)} h</td>
                <td className="share-cell"><ProgressBar value={p.productMinutes} whole={Math.max(1, p.minutes)} tone="green" label={`${p.name}: ${pctOf(p.productMinutes, p.minutes)}% on product work`} /></td>
                <td className="flags">
                  {p.overMinutes > 0 && <Pill tone="amber">{hoursFigure(p.overMinutes)} h over weekly hours</Pill>}
                  {p.missingWeeks > 0 && <Pill tone="red">{p.missingWeeks === 1 ? "Timesheet missing" : `${p.missingWeeks} timesheets missing`}</Pill>}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div></section>
        <ClientHoursCard report={r} />
        </div>
      )}
    </>
  );
}

const rangeText = (rates: number[]) => (rates.length <= 1 ? rateText(rates[0] ?? 0) : `${rateText(rates[0]!)} to ${rateText(rates.at(-1)!)}`);

/** B1: client hours in the range valued at each customer's rate, against what they cost. */
function ClientHoursCard({ report }: { report: TimeReport }) {
  const ch = report.clientHours;
  const hours = Number((ch.minutes / 60).toFixed(2)).toLocaleString();
  return (
    <section className="kit-card client-hours" aria-labelledby="client-hours-h">
      <div><h3 id="client-hours-h">Client hours at their rates</h3>
        <p className="kit-sub">{hours} hours, {dayLabel(report.from)} to {dayLabel(report.to)}{report.everyone ? "" : ", your own time"}</p></div>
      {ch.rows.length === 0 ? <p className="muted">No client time in this range.</p> : (
        <>
          <div className="table-scroll"><table className="plain-table">
            <tbody>{ch.rows.map((x) => (
              <tr key={x.key}><td>{x.label}</td><td>{hoursText(x.minutes)} at {rangeText(x.rates)}</td><td className="num">{wholeMoney(x.valueMinor)}</td></tr>
            ))}</tbody>
            <tfoot><tr><td><strong>Value</strong></td><td>{hoursText(ch.minutes)}</td><td className="num"><strong>{wholeMoney(ch.valueMinor)}</strong></td></tr></tfoot>
          </table></div>
          <p className="small" style={{ margin: 0 }}>
            Our cost for those hours is {wholeMoney(ch.costMinor)} {costRatesText(ch.costRates, ch.costRateCents)}, so they are worth {wholeMoney(Math.abs(ch.aboveCostMinor))} {ch.aboveCostMinor >= 0 ? "above" : "below"} cost.
          </p>
        </>
      )}
    </section>
  );
}
