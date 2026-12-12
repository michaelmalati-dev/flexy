// Targets (B4 slice 10): the canvas's "Support targets" - last 30 days as four
// number cards, the priority table with replies and fixes on time, and
// "Replies on time by week". Everything is worked out on read from the tickets
// (decision 34's business-hours targets). Left out, with no dead buttons:
// "Edit targets" (targets are fixed, decision 40), Satisfaction (no data) and
// the "Target 100%" notes (there is no target percentage). The open and
// overdue table the build had stays below the mock's content (decision 46).

import { useEffect, useState } from "react";
import { ApiError, ticketsApi, type TargetRow, type TargetsSummary } from "./api";
import { download } from "./csv";
import { Icon } from "./icons";
import { BarChart, Card, PageHead, ProgressBar, StatCard } from "./kit";
import { Suggestions } from "./Suggestions";
import { fillGaps, minutesChange, minutesText, onTimeTone, pct, targetsCsv } from "./targets-math";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const hours = (h: number) => `${h} h`;

export function TargetsScreen() {
  const [sum, setSum] = useState<TargetsSummary | null>(null);
  const [open, setOpen] = useState<TargetRow[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    ticketsApi.targetsSummary().then(setSum, (e) => setError(message(e)));
    ticketsApi.targets().then(setOpen, (e) => setError(message(e)));
  }, []);

  const late = open ? open.reduce((t, r) => t + r.replyOverdue + r.fixOverdue, 0) : null;
  const change = sum ? minutesChange(sum.avgFirstReplyMinutes, sum.priorAvgFirstReplyMinutes) : null;
  const spark = (values: (number | null)[], label: string, tone: "green" | "amber" | "red" | "gray") => {
    const v = fillGaps(values);
    return v.length >= 2 ? { values: v, label, colour: tone === "green" ? "#16A34A" : tone === "red" ? "#DC2626" : tone === "amber" ? "#D97706" : "#4F46E5" } : undefined;
  };
  const replyTone = sum ? onTimeTone(sum.replyOnTime) : "gray";
  const fixTone = sum ? onTimeTone(sum.fixOnTime) : "gray";
  const hours30 = sum ? `Last ${sum.windowDays} days.` : "";

  return (
    <>
      <PageHead title="Support targets" subtitle={`${hours30} Business hours, 8 am to 5 pm Monday to Friday, skipping company holidays.`.trim()}
        actions={sum && <button type="button" className="secondary" onClick={() => download("support-targets.csv", targetsCsv(sum.byPriority))}><Icon name="download" size={16} /> Export</button>} />
      {error && <p role="alert" className="error">{error}</p>}
      {!sum && !error && <p className="muted">Loading…</p>}
      {sum && (
        <>
          <div className="stat-grid">
            <StatCard label="First replies on time" value={pct(sum.replyOnTime)} note={`Last ${sum.windowDays} days`} noteTone={replyTone}
              {...(spark(sum.replyByWeek, "First replies on time, last six weeks", replyTone) ? { spark: spark(sum.replyByWeek, "First replies on time, last six weeks", replyTone)! } : {})} />
            <StatCard label="Fixes on time" value={pct(sum.fixOnTime)} note={`Last ${sum.windowDays} days`} noteTone={fixTone}
              {...(spark(sum.fixByWeek, "Fixes on time, last six weeks", fixTone) ? { spark: spark(sum.fixByWeek, "Fixes on time, last six weeks", fixTone)! } : {})} />
            <StatCard label="Average first reply" value={minutesText(sum.avgFirstReplyMinutes)} note={change ? change.text : `Last ${sum.windowDays} days`} noteTone={change ? (change.good ? "green" : "amber") : "gray"}
              {...(spark(sum.avgReplyByWeek, "Average first reply, last six weeks", change?.good === false ? "amber" : "green") ? { spark: spark(sum.avgReplyByWeek, "Average first reply, last six weeks", change?.good === false ? "amber" : "green")! } : {})} />
            <StatCard label="Late right now" value={late === null ? "–" : String(late)} note={late === 0 ? "Nothing overdue" : "Replies and fixes past their time"} noteTone={late ? "red" : "green"} />
          </div>

          <Suggestions screen="targets" />

          <div className="split-side">
            <div className="split-side-main">
              <div className="kit-card flush">
                <div className="table-scroll"><table className="targets-table">
                  <thead><tr><th>Priority</th><th>First reply</th><th>Fix</th><th>Replies on time</th><th>Fixes on time</th><th>Tickets, {sum.windowDays} days</th></tr></thead>
                  <tbody>
                    {sum.byPriority.map((r) => (
                      <tr key={r.priority}>
                        <td><strong>{cap(r.priority)}</strong></td>
                        <td>{hours(r.replyHours)}</td><td>{hours(r.fixHours)}</td>
                        <td>{r.replyOnTime === null ? <span className="muted">–</span> : (
                          <span className="meter"><ProgressBar value={r.replyOnTime} whole={100} tone={onTimeTone(r.replyOnTime) === "gray" ? "indigo" : (onTimeTone(r.replyOnTime) as "green" | "amber" | "red")} label={`${cap(r.priority)} replies on time`} /><b>{r.replyOnTime}%</b></span>
                        )}</td>
                        <td>{pct(r.fixOnTime)}</td>
                        <td>{r.tickets}</td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              </div>
              <p className="muted small">A reply or fix counts as on time when it came by its due time; one still waiting past its due time counts as missed. Targets are fixed per priority, in business hours. A week with no replies counted is left out of the chart.</p>
            </div>
            <div className="split-side-aside">
              <Card title="Replies on time by week">
                {sum.weeks.some((w) => w.replyOnTime !== null)
                  ? <BarChart bars={sum.weeks.filter((w) => w.replyOnTime !== null).map((w, _i, all) => ({ label: w.label, value: w.replyOnTime!, colour: w === all[all.length - 1] ? "#4F46E5" : "#C7D2FE" }))} label="Replies on time by week, percent" values />
                  : <p className="muted small">No replies counted in the last four weeks.</p>}
              </Card>
            </div>
          </div>
        </>
      )}

      {open && (
        <section className="kit-card flush" aria-label="Open tickets against the targets" style={{ marginTop: 20 }}>
          <div className="kit-card-head" style={{ padding: "16px 16px 0" }}>
            <div><h3>Open now, against the targets</h3><p className="kit-sub">What is open at this moment and how much of it is past its time.</p></div>
          </div>
          <div className="table-scroll"><table>
            <thead><tr><th>Priority</th><th>First reply within</th><th>Fix within</th><th>Open</th><th>Awaiting first reply</th><th>Reply overdue</th><th>Fix overdue</th></tr></thead>
            <tbody>
              {open.map((r) => (
                <tr key={r.priority}>
                  <td><span className={`prio ${r.priority}`}>{cap(r.priority)}</span></td>
                  <td>{r.replyHours} business hour{r.replyHours === 1 ? "" : "s"}</td><td>{r.fixHours} business hours</td>
                  <td>{r.open}</td><td>{r.awaitingReply}</td>
                  <td className={r.replyOverdue ? "late" : ""}>{r.replyOverdue}</td>
                  <td className={r.fixOverdue ? "late" : ""}>{r.fixOverdue}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </section>
      )}
    </>
  );
}
