// Reports (B4 slice 13) as the canvas draws them: Delivery with the sprint
// burndown and Taper's forecast (the Board's plain pace, no percent sure),
// points per sprint with the running sprint's forecast, three number cards
// with sparklines, the review-slow card, and Support targets met. Support and
// Money keep their own tabs (decision 25); Money is for partners and owners.

import { useEffect, useState } from "react";
import { ApiError, reports, type Reports } from "./api";
import { day, dollars } from "./InvoicesScreen";
import { download } from "./csv";
import { Icon } from "./icons";
import { BarChart, Card, PageHead, Pill, StatCard } from "./kit";
import { PopMenu } from "./PopMenu";
import { axisTicks, countNote, fromNote, metShare, perWeek, speedNote, targetText } from "./reports-math";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const short = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
const daysText = (d: number | null) => (d === null ? "–" : `${d} ${d === 1 ? "day" : "days"}`);
function versus(now: number | null, before: number | null, unit = "") {
  if (now === null || before === null) return before === null ? "Nothing to compare with" : `${before}${unit} before`;
  if (now === before) return "Same as before";
  return `${now > before ? "Up" : "Down"} from ${before}${unit}`;
}
type Tab = "delivery" | "support" | "money";


/** Points left each day, the even pace to zero (grey, dashed), today, and Taper's forecast to the last day (orange, dashed). */
export function Burndown({ b, today }: { b: NonNullable<Reports["delivery"]["burndown"]>; today: string }) {
  const W = 560, H = 230, left = 40, right = 14, top = 14, bottom = 26;
  const span = Math.max(1, Math.round((Date.parse(b.endsOn) - Date.parse(b.startsOn)) / 86_400_000));
  const ticks = axisTicks(b.totalPoints);
  const yTop = ticks[ticks.length - 1]!;
  const x = (i: number) => left + (i / span) * (W - left - right);
  const y = (v: number) => H - bottom - (v / yTop) * (H - top - bottom);
  const line = b.days.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d.left).toFixed(1)}`).join(" ");
  const lastI = b.days.length - 1;
  const todayI = Math.round((Date.parse(today) - Date.parse(b.startsOn)) / 86_400_000);
  const showToday = todayI >= 0 && todayI <= span;
  const last = b.days[lastI];
  const forecastLeft = b.expected === null ? null : Math.max(0, b.totalPoints - b.expected);
  return (
    <svg className="burndown" viewBox={`0 0 ${W} ${H}`} width="100%" role="img"
      aria-label={`${b.sprintName} burndown: ${last ? `${last.left} of ${b.totalPoints} points left` : `${b.totalPoints} points`}${forecastLeft === null ? "" : `, ${forecastLeft} left on the last day at this pace`}`}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={left} x2={W - right} y1={y(t)} y2={y(t)} stroke="#E5E7EB" />
          <text x={left - 8} y={y(t) + 4} fontSize="11" fill="#5B6576" textAnchor="end">{t}</text>
        </g>
      ))}
      <line x1={x(0)} y1={y(b.totalPoints)} x2={x(span)} y2={y(0)} stroke="#94A3B8" strokeDasharray="5 4" />
      <path d={line} fill="none" stroke="#4F46E5" strokeWidth={2.5} strokeLinejoin="round" />
      {b.days.map((d, i) => <circle key={d.date} cx={x(i)} cy={y(d.left)} r={2.5} fill="#4F46E5"><title>{`${short(d.date)}: ${d.left} points left (even pace: ${d.ideal})`}</title></circle>)}
      {forecastLeft !== null && last && lastI < span && (
        <line x1={x(lastI)} y1={y(last.left)} x2={x(span)} y2={y(forecastLeft)} stroke="#D97706" strokeWidth={2.5} strokeDasharray="6 5"><title>{`Taper expects ${b.expected} of ${b.totalPoints} points done by ${short(b.endsOn)}`}</title></line>
      )}
      {showToday && <>
        <line x1={x(todayI)} x2={x(todayI)} y1={top} y2={H - bottom} stroke="#0F172A" strokeDasharray="3 3" />
        <text x={x(todayI) + 5} y={top + 10} fontSize="11" fontWeight="600" fill="#0F172A">Today</text>
      </>}
      <text x={x(0)} y={H - 6} fontSize="11" fill="#5B6576">{short(b.startsOn)}</text>
      {showToday && todayI > span * 0.15 && todayI < span * 0.85 && <text x={x(todayI)} y={H - 6} fontSize="11" fill="#5B6576" textAnchor="middle">{short(today)}</text>}
      <text x={x(span)} y={H - 6} fontSize="11" fill="#5B6576" textAnchor="end">{short(b.endsOn)}</text>
    </svg>
  );
}

/** "Support targets met": each priority's reply and fix targets with a met bar. */
function TargetsMet({ s, days }: { s: Reports["support"]; days: number }) {
  const cell = (met: number, counted: number) => {
    const m = metShare(met, counted);
    return m ? (
      <span className="met-cell" title={`${met} of ${counted}`}>
        <span className="met-track" role="progressbar" aria-label={`${m.pct}% met`} aria-valuenow={m.pct} aria-valuemin={0} aria-valuemax={100}><span className={`met-fill fill-${m.tone}`} style={{ width: `${m.pct}%` }} /></span>
        <b>{m.pct}%</b>
      </span>
    ) : <span className="muted">–</span>;
  };
  return (
    <section className="targets-met" aria-labelledby="targets-met-h">
      <h2 id="targets-met-h">Support targets met</h2>
      <p className="muted small">By priority, last {days} days</p>
      <div className="kit-card flush"><div className="table-scroll"><table className="met-table">
        <thead><tr><th>Priority</th><th className="num">Tickets</th><th className="num">Reply target</th><th>Reply met</th><th className="num">Fix target</th><th>Fix met</th></tr></thead>
        <tbody>{s.targets.map((x) => (
          <tr key={x.priority}>
            <td style={{ textTransform: "capitalize" }}>{x.priority}</td><td className="num">{x.tickets}</td>
            <td className="num">{targetText(x.replyHours)}</td><td>{cell(x.replyMet, x.replyCounted)}</td>
            <td className="num">{targetText(x.fixHours)}</td><td>{cell(x.fixMet, x.fixCounted)}</td>
          </tr>
        ))}</tbody>
      </table></div></div>
      <p className="muted small">Tickets opened in the window. One still waiting counts as missed once its target passes, and isn't counted before that. Targets count business hours, 8 to 5 on weekdays.</p>
    </section>
  );
}


/** The tab in view as a CSV. Money columns are cents, written as dollars; other numbers are passed as text. */
function exportTab(r: Reports, tab: Tab) {
  const w = `${r.window.from}-to-${r.window.to}`;
  const n = (v: number | null) => (v === null ? "" : String(v));
  if (tab === "delivery") {
    const d = r.delivery;
    download(`delivery-${w}.csv`, [
      ["Measure", "This window", "Window before"],
      ["Items finished", n(d.itemsDone), n(d.priorItemsDone)], ["Points finished", n(d.pointsDone), n(d.priorPointsDone)],
      ["Median cycle time (days)", n(d.cycleDays), n(d.priorCycleDays)], ["Median wait in review (days)", n(d.reviewDays), n(d.priorReviewDays)],
      [], ["Sprint", "Status", "Points finished", "Items finished"], ...d.sprints.map((x) => [x.name, x.status, n(x.points), n(x.items)]),
      ...(d.burndown ? [[], [`${d.burndown.sprintName} day`, "Points left", "Even pace"], ...d.burndown.days.map((x) => [x.date, n(x.left), n(x.ideal)])] : []),
    ]);
  } else if (tab === "support") {
    const s = r.support;
    download(`support-${w}.csv`, [
      ["Measure", "This window", "Window before"], ["Tickets opened", n(s.opened), n(s.priorOpened)], ["Tickets solved", n(s.solved), n(s.priorSolved)],
      [], ["Priority", "Tickets", "Reply target (hours)", "Replies met", "Replies counted", "Fix target (hours)", "Fixes met", "Fixes counted"],
      ...s.targets.map((x) => [x.priority, n(x.tickets), n(x.replyHours), n(x.replyMet), n(x.replyCounted), n(x.fixHours), n(x.fixMet), n(x.fixCounted)]),
    ]);
  } else if (r.money) {
    download(`money-${w}.csv`, [
      ["Customer", "Revenue", "Hours", "Time cost", "Revenue less time"],
      ...r.money.rows.map((x) => [x.customerName, x.revenueCents, String(Math.round(x.minutes / 6) / 10), x.timeCostCents, x.marginCents]),
      ["Total", r.money.revenueCents, String(Math.round(r.money.minutes / 6) / 10), r.money.timeCostCents, r.money.marginCents],
    ]);
  }
}

const WINDOW_LABEL: Record<number, string> = { 7: "Last 7 days", 30: "Last 30 days", 90: "Last 90 days" };
const values = (xs: (number | null)[]) => xs.map((v) => v ?? 0);

export function ReportsScreen() {
  const [days, setDays] = useState(30);
  const [tab, setTab] = useState<Tab>("delivery");
  const [r, setR] = useState<Reports | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { setError(""); reports.get(days).then(setR, (e) => setError(message(e))); }, [days]);
  const tabs: [Tab, string][] = [["delivery", "Delivery"], ["support", "Support"], ...(r?.money ? [["money", "Money"] as [Tab, string]] : [])];
  const d = r?.delivery, s = r?.support, m = r?.money;
  const active = d?.sprints.find((x) => x.status === "active");
  const forecast = d?.burndown && active ? d.burndown.expected : null;
  const cycle = d ? speedNote(d.cycleDays, d.priorCycleDays) : null;
  const review = d ? fromNote(d.reviewDays, d.priorReviewDays) : null;
  const solvedNow = r && s ? perWeek(s.solved, r.window.days) : 0, solvedBefore = r && s ? perWeek(s.priorSolved, r.window.days) : 0;

  return (
    <>
      <PageHead title="Reports" subtitle="Last 7, 30 or 90 days, compared with the days before. Money is for partners and owners."
        actions={<>
          <PopMenu label={`Window: ${WINDOW_LABEL[days]}`} className="range-menu" align="down" button={<span className="range-button"><Icon name="calendar" size={16} />{WINDOW_LABEL[days]}</span>}>
            {(close) => [7, 30, 90].map((n) => <button key={n} type="button" role="menuitem" aria-current={n === days} onClick={() => { close(); setDays(n); }}>{WINDOW_LABEL[n]}</button>)}
          </PopMenu>
          {r && <button className="secondary" onClick={() => exportTab(r, tab)}><Icon name="download" size={16} />Export</button>}
        </>} />
      <div className="tabs" role="tablist">{tabs.map(([id, label]) => <button key={id} role="tab" aria-selected={tab === id} className={`tab${tab === id ? " on" : ""}`} onClick={() => setTab(id)}>{label}</button>)}</div>
      {error && <p role="alert" className="error">{error}</p>}

      {tab === "delivery" && d && r && s && (
        <>
          <div className="report-charts">
            <Card title={d.burndown ? `${d.burndown.sprintName} burndown` : "Sprint burndown"}
              subtitle={d.burndown ? (d.burndown.expected === null ? "Points left each day. Taper's forecast shows from day 3." : "Points left each day, with Taper's forecast") : undefined}>
              {d.burndown
                // On a phone the chart keeps a readable size and scrolls sideways inside its card, as the Books cash chart does (QA round 6, R6-16).
                ? <div className="burndown-scroll" role="group" aria-label="Burndown chart, scrolls sideways" tabIndex={0}><Burndown b={d.burndown} today={r.today} /></div>
                : <p className="muted">No sprint is running.</p>}
            </Card>
            <Card title="Points finished per sprint" subtitle={active && forecast !== null ? `${active.name} is the forecast` : "Points finished in each sprint"}>
              {d.sprints.length ? (
                <BarChart values height={210} label={`Points finished per sprint: ${d.sprints.map((x) => `${x.name} ${x.status === "active" && forecast !== null ? forecast : x.points}`).join(", ")}`}
                  bars={d.sprints.map((x) => (x.status === "active" && forecast !== null ? { label: x.name, value: forecast, colour: "#D97706" } : { label: x.name, value: x.points }))} />
              ) : <p className="muted">No sprints have run yet.</p>}
            </Card>
          </div>
          <div className="stat-grid report-stats">
            <StatCard label="Median cycle time" value={daysText(d.cycleDays)} spark={{ values: values(d.weekly.map((w) => w.cycleDays)), label: "Median cycle time, last 8 weeks", colour: "#D97706" }}
              {...(cycle ? { note: cycle.text, noteTone: cycle.tone } : { note: "Nothing to compare with" })} />
            <StatCard label="Cards waiting in review" value={daysText(d.reviewDays)} spark={{ values: values(d.weekly.map((w) => w.reviewDays)), label: "Median wait in review, last 8 weeks", colour: "#D97706" }}
              {...(review ? { note: review.text, noteTone: review.tone } : { note: "Nothing to compare with" })} />
            <StatCard label="Tickets solved per week" value={String(solvedNow)} spark={{ values: s.solvedWeekly.map((w) => w.solved), label: "Tickets solved each week, last 8 weeks", colour: "#16A34A" }}
              note={countNote(solvedNow, solvedBefore).text} noteTone={countNote(solvedNow, solvedBefore).tone} />
          </div>
          <Suggestions screen="reports" q={{ days: String(days) }} />
          <TargetsMet s={s} days={r.window.days} />
          <p className="muted small report-foot">
            {day(r.window.from)} to {day(r.window.to)}, compared with the {r.window.days} days before; worked out when you open it.
            {" "}Work finished: {d.itemsDone} {d.itemsDone === 1 ? "item" : "items"}, {d.pointsDone} {d.pointsDone === 1 ? "point" : "points"} ({versus(d.pointsDone, d.priorPointsDone, " points").toLowerCase()}).
            {" "}Cycle time runs from first moving to In progress (or from being made, if it never did) to Done. Sparklines show the last eight weeks.
          </p>
        </>
      )}
      {tab === "support" && s && r && (
        <>
          <div className="stat-grid">
            <StatCard label="Tickets opened" value={String(s.opened)} note={versus(s.opened, s.priorOpened)} />
            <StatCard label="Tickets solved" value={String(s.solved)} spark={{ values: s.solvedWeekly.map((w) => w.solved), label: "Tickets solved each week, last 8 weeks", colour: "#16A34A" }} note={versus(s.solved, s.priorSolved)} />
          </div>
          <Card title="Solved each week" subtitle={`Last ${r.window.days} days`} className="report-card">
            <BarChart values height={180} label="Tickets solved each week" bars={s.perWeek.map((w) => ({ label: short(w.weekOf), value: w.solved }))} />
          </Card>
          <TargetsMet s={s} days={r.window.days} />
        </>
      )}

      {tab === "money" && m && (
        <>
          <div className="stat-grid">
            <StatCard label="Revenue" value={dollars(m.revenueCents)} note="From invoices in the ledger" />
            <StatCard label="Time cost" value={dollars(m.timeCostCents)} note={`${Math.round(m.minutes / 6) / 10} hours at the loaded rate`} />
            <StatCard label="Revenue less time cost" value={dollars(m.marginCents)} note="Before bills and expenses" />
          </div>
          {m.rows.length === 0 ? <p className="muted">No revenue or time in this window.</p> : (
            <div className="kit-card flush"><div className="table-scroll"><table>
              <thead><tr><th>Customer</th><th style={{ textAlign: "right" }}>Revenue</th><th style={{ textAlign: "right" }}>Hours</th><th style={{ textAlign: "right" }}>Time cost</th><th style={{ textAlign: "right" }}>Revenue less time</th></tr></thead>
              <tbody>{m.rows.map((x) => (
                <tr key={x.customerId ?? "none"}>
                  <td>{x.customerName}</td><td style={{ textAlign: "right" }}>{dollars(x.revenueCents)}</td><td style={{ textAlign: "right" }}>{Math.round(x.minutes / 6) / 10}</td>
                  <td style={{ textAlign: "right" }}>{dollars(x.timeCostCents)}</td>
                  <td style={{ textAlign: "right", color: x.marginCents < 0 ? "#b91c1c" : undefined }}>{dollars(x.marginCents)}</td>
                </tr>
              ))}</tbody>
            </table></div></div>
          )}
          <p className="muted small">Only partners and owners see this tab, because it adds up everyone's time. Time is costed at the loaded rate, not billed.</p>
        </>
      )}
    </>
  );
}
