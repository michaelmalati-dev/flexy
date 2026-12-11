import { useEffect, useState } from "react";
import { ApiError, reports, type Reports } from "./api";
import { day, dollars } from "./InvoicesScreen";
import { download } from "./csv";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const short = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
const pct = (met: number, counted: number) => (counted ? `${Math.round((met / counted) * 100)}%` : "–");
const hours = (h: number) => `${h} business ${h === 1 ? "hour" : "hours"}`;
const daysText = (d: number | null) => (d === null ? "–" : `${d} ${d === 1 ? "day" : "days"}`);
function versus(now: number | null, before: number | null, unit = "") {
  if (now === null || before === null) return before === null ? "Nothing to compare with" : `${before}${unit} before`;
  if (now === before) return "Same as before";
  return `${now > before ? "Up" : "Down"} from ${before}${unit}`;
}
type Tab = "delivery" | "support" | "money";

function Tile({ label, value, note }: { label: string; value: string; note: string }) {
  return <div className="panel"><div className="muted small">{label}</div><strong>{value}</strong><div className="muted small">{note}</div></div>;
}

/** Points left each day against the straight line to zero. */
function Burndown({ b }: { b: NonNullable<Reports["delivery"]["burndown"]> }) {
  const W = 600, H = 180, pad = 24;
  const span = Math.max(1, Math.round((Date.parse(b.endsOn) - Date.parse(b.startsOn)) / 86_400_000));
  const x = (i: number) => pad + (i / span) * (W - 2 * pad);
  const y = (v: number) => H - pad - (b.totalPoints ? (v / b.totalPoints) * (H - 2 * pad) : 0);
  const line = b.days.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d.left).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", maxHeight: 220 }} role="img" aria-label={`Burndown for ${b.sprintName}`}>
      <line x1={pad} y1={H - pad} x2={W - pad} y2={H - pad} stroke="#e5e7eb" />
      <line x1={x(0)} y1={y(b.totalPoints)} x2={x(span)} y2={y(0)} stroke="#9ca3af" strokeDasharray="4 4" />
      <path d={line} fill="none" stroke="var(--indigo)" strokeWidth={2.5} />
      {b.days.map((d, i) => <circle key={d.date} cx={x(i)} cy={y(d.left)} r={3} fill="var(--indigo)"><title>{`${short(d.date)}: ${d.left} points left (the line says ${d.ideal})`}</title></circle>)}
      <text x={pad} y={14} fontSize={11} fill="#6b7280">{b.totalPoints} points</text>
      <text x={pad} y={H - 6} fontSize={11} fill="#6b7280">{short(b.startsOn)}</text>
      <text x={W - pad} y={H - 6} fontSize={11} fill="#6b7280" textAnchor="end">{short(b.endsOn)}</text>
    </svg>
  );
}

function Bars({ items }: { items: { label: string; value: number; note: string }[] }) {
  const top = Math.max(1, ...items.map((i) => i.value));
  return (
    <div style={{ display: "flex", gap: ".4rem", alignItems: "flex-end", marginTop: ".5rem" }}>
      {items.map((i) => (
        <div key={i.label} title={i.note} style={{ flex: "1 1 0", minWidth: 0, maxWidth: "6rem", display: "flex", flexDirection: "column" }}>
          <div className="muted" style={{ fontSize: ".7rem", textAlign: "center" }}>{i.value}</div>
          <div style={{ height: `${Math.max(2, Math.round((i.value / top) * 90))}px`, background: "var(--indigo)", borderRadius: "4px 4px 0 0", opacity: 0.85 }} />
          <div className="muted" style={{ fontSize: ".65rem", textAlign: "center", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{i.label}</div>
        </div>
      ))}
    </div>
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

export function ReportsScreen() {
  const [days, setDays] = useState(30);
  const [tab, setTab] = useState<Tab>("delivery");
  const [r, setR] = useState<Reports | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { setError(""); reports.get(days).then(setR, (e) => setError(message(e))); }, [days]);
  const tabs: [Tab, string][] = [["delivery", "Delivery"], ["support", "Support"], ...(r?.money ? [["money", "Money"] as [Tab, string]] : [])];
  const d = r?.delivery, s = r?.support, m = r?.money;

  return (
    <>
      <div className="row" style={{ flexWrap: "wrap" }}><h1 style={{ margin: 0 }}>Reports</h1><span className="grow" />
        {r && <button className="secondary" onClick={() => exportTab(r, tab)}>Export</button>}
        <label className="small">Window{" "}
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option>
          </select>
        </label>
      </div>
      <p className="muted">{r ? `${day(r.window.from)} to ${day(r.window.to)}, compared with the ${r.window.days} days before. Worked out when you open it.` : " "}</p>
      <div className="tabs" role="tablist">{tabs.map(([id, label]) => <button key={id} role="tab" className={`tab${tab === id ? " on" : ""}`} onClick={() => setTab(id)}>{label}</button>)}</div>
      {error && <p role="alert" className="error">{error}</p>}
      <Suggestions screen="reports" q={{ days: String(days) }} />

      {tab === "delivery" && d && (
        <>
          <div className="grid4" style={{ margin: "1rem 0" }}>
            <Tile label="Work finished" value={`${d.itemsDone} ${d.itemsDone === 1 ? "item" : "items"}, ${d.pointsDone} ${d.pointsDone === 1 ? "point" : "points"}`} note={versus(d.pointsDone, d.priorPointsDone, " points")} />
            <Tile label="Median cycle time" value={daysText(d.cycleDays)} note={versus(d.cycleDays, d.priorCycleDays, " days")} />
            <Tile label="Median wait in review" value={daysText(d.reviewDays)} note={versus(d.reviewDays, d.priorReviewDays, " days")} />
          </div>
          <div className="panel" style={{ margin: "1rem 0" }}>
            <strong>{d.burndown ? `${d.burndown.sprintName} burndown` : "Sprint burndown"}</strong>
            <p className="muted small" style={{ margin: ".2rem 0" }}>Points not yet done at the end of each day, for the items in the sprint now. The dashed line runs straight to zero on the last day.</p>
            {d.burndown ? <Burndown b={d.burndown} /> : <p className="muted">No sprint is running.</p>}
          </div>
          <div className="panel" style={{ margin: "1rem 0" }}>
            <strong>Points finished per sprint</strong>
            {d.sprints.length ? <Bars items={d.sprints.map((x) => ({ label: x.name, value: x.points, note: `${x.name}: ${x.points} points in ${x.items} items${x.status === "active" ? " so far" : ""}` }))} />
              : <p className="muted">No sprints have run yet.</p>}
          </div>
          <p className="muted small">Cycle time runs from first moving to In progress (or from being made, if it never did) to Done.</p>
        </>
      )}

      {tab === "support" && s && (
        <>
          <div className="grid4" style={{ margin: "1rem 0" }}>
            <Tile label="Tickets opened" value={String(s.opened)} note={versus(s.opened, s.priorOpened)} />
            <Tile label="Tickets solved" value={String(s.solved)} note={versus(s.solved, s.priorSolved)} />
          </div>
          <div className="panel" style={{ margin: "1rem 0" }}>
            <strong>Solved each week</strong>
            <Bars items={s.perWeek.map((w) => ({ label: short(w.weekOf), value: w.solved, note: `Week of ${short(w.weekOf)}: ${w.opened} opened, ${w.solved} solved` }))} />
          </div>
          <h2>Support targets met</h2>
          <p className="muted small">Tickets opened in the window. One still waiting counts as missed once its target passes, and isn't counted before that.</p>
          <div className="table-scroll"><table>
            <thead><tr><th>Priority</th><th style={{ textAlign: "right" }}>Tickets</th><th>Reply target</th><th style={{ textAlign: "right" }}>Reply met</th><th>Fix target</th><th style={{ textAlign: "right" }}>Fix met</th></tr></thead>
            <tbody>{s.targets.map((x) => (
              <tr key={x.priority}>
                <td style={{ textTransform: "capitalize" }}>{x.priority}</td><td style={{ textAlign: "right" }}>{x.tickets}</td>
                <td>{hours(x.replyHours)}</td><td style={{ textAlign: "right" }} title={`${x.replyMet} of ${x.replyCounted}`}>{pct(x.replyMet, x.replyCounted)}</td>
                <td>{hours(x.fixHours)}</td><td style={{ textAlign: "right" }} title={`${x.fixMet} of ${x.fixCounted}`}>{pct(x.fixMet, x.fixCounted)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </>
      )}

      {tab === "money" && m && (
        <>
          <div className="grid4" style={{ margin: "1rem 0" }}>
            <Tile label="Revenue" value={dollars(m.revenueCents)} note="From invoices in the ledger" />
            <Tile label="Time cost" value={dollars(m.timeCostCents)} note={`${Math.round(m.minutes / 6) / 10} hours at the loaded rate`} />
            <Tile label="Revenue less time cost" value={dollars(m.marginCents)} note="Before bills and expenses" />
          </div>
          {m.rows.length === 0 ? <p className="muted">No revenue or time in this window.</p> : (
            <div className="table-scroll"><table>
              <thead><tr><th>Customer</th><th style={{ textAlign: "right" }}>Revenue</th><th style={{ textAlign: "right" }}>Hours</th><th style={{ textAlign: "right" }}>Time cost</th><th style={{ textAlign: "right" }}>Revenue less time</th></tr></thead>
              <tbody>{m.rows.map((x) => (
                <tr key={x.customerId ?? "none"}>
                  <td>{x.customerName}</td><td style={{ textAlign: "right" }}>{dollars(x.revenueCents)}</td><td style={{ textAlign: "right" }}>{Math.round(x.minutes / 6) / 10}</td>
                  <td style={{ textAlign: "right" }}>{dollars(x.timeCostCents)}</td>
                  <td style={{ textAlign: "right", color: x.marginCents < 0 ? "#b91c1c" : undefined }}>{dollars(x.marginCents)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
          <p className="muted small">Only partners and owners see this tab, because it adds up everyone's time. Time is costed at the loaded rate, not billed.</p>
        </>
      )}
    </>
  );
}
