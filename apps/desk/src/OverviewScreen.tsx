// Overview, the home page, as the canvas draws it (B4 slice 6): the day, a
// Create menu, four number cards with sparklines, "Today, in the order I would
// do it" beside the suggestion cards. Everything is worked out on read from the
// other screens (decision 26). The build's "Worth a look" stays below
// (decision 46).

import { useEffect, useState } from "react";
import { ApiError, overview, type Overview } from "./api";
import { wholeMoney } from "./clientRate";
import { day } from "./InvoicesScreen";
import { Icon } from "./icons";
import { Card, PageHead, Pill, StatCard, type Tone } from "./kit";
import type { NewItem } from "./nav";
import { PopMenu } from "./PopMenu";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const short = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const longDay = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });

function forecastNote(f: NonNullable<Overview["forecast"]>): { text: string; tone: Tone } {
  if (f.targetOn === null) return { text: "No target date", tone: "gray" };
  if (f.daysLate === null || f.daysLate <= 0) return { text: `On time for the ${short(f.targetOn)} target`, tone: "green" };
  return { text: `${f.daysLate} ${f.daysLate === 1 ? "day" : "days"} after the ${short(f.targetOn)} target`, tone: "amber" };
}

export function OverviewScreen({ go, newItems = [], startNew }: { go: (page: string) => boolean; newItems?: NewItem[]; startNew?: (page: string) => void }) {
  const [o, setO] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { overview.get().then(setO, (e) => setError(message(e))); }, []);
  const link = (page: string) => () => { go(page); };
  const fc = o?.forecast ? forecastNote(o.forecast) : null;

  return (
    <>
      <PageHead title="Here is where things stand" subtitle={o ? longDay(o.today) : " "}
        actions={newItems.length > 0 && startNew && (
          <PopMenu label="Create" className="create-menu" align="down" button={<span className="create-button"><Icon name="plus" size={16} />Create</span>}>
            {(close) => newItems.map((n) => (
              <button key={n.page} type="button" role="menuitem" onClick={() => { close(false); startNew(n.page); }}><Icon name="plus" size={16} />{n.label}</button>
            ))}
          </PopMenu>
        )} />
      {error && <p role="alert" className="error">{error}</p>}
      {o && (
        <>
          <div className="stat-grid">
            {o.cash && <StatCard label="Cash in the books" value={wholeMoney(o.cash.cents)} onClick={link("books")}
              note={o.cash.changeCents === 0 ? "No change this week" : `${o.cash.changeCents > 0 ? "Up" : "Down"} ${wholeMoney(Math.abs(o.cash.changeCents))} this week`}
              noteTone={o.cash.changeCents < 0 ? "amber" : o.cash.changeCents > 0 ? "green" : "gray"}
              spark={{ values: o.cash.weekly, label: "Cash at the end of each of the last eight weeks" }} />}
            {o.tickets && <StatCard label="Open tickets" value={o.tickets.open} onClick={link("tickets")} plainNote
              note={o.tickets.firstRepliesOnTimePct === null ? "No replies due in 30 days" : `First replies on time: ${o.tickets.firstRepliesOnTimePct}%`}
              spark={{ values: o.tickets.perDay, label: "Tickets opened on each of the last 7 days", colour: "#16A34A" }} />}
            {o.sprint
              ? <StatCard label={`${o.sprint.name} points done`} value={`${o.sprint.donePoints} of ${o.sprint.points}`} onClick={link("board")}
                  note={o.sprint.aheadBy === 0 ? "On pace" : `${Math.abs(o.sprint.aheadBy)} ${Math.abs(o.sprint.aheadBy) === 1 ? "point" : "points"} ${o.sprint.aheadBy > 0 ? "ahead of" : "behind"} pace`}
                  noteTone={o.sprint.aheadBy < 0 ? "amber" : "green"}
                  {...(o.sprint.doneByDay.length > 1 ? { spark: { values: o.sprint.doneByDay, label: `Points done by the end of each day of ${o.sprint.name}`, colour: "#16A34A" } } : {})} />
              : <StatCard label="Sprint" value="None running" note="Start one from the backlog" onClick={link("backlog")} />}
            {o.forecast && fc && <StatCard label={`${o.forecast.projectName} forecast`} value={short(o.forecast.forecastOn)} onClick={link("roadmap")}
              note={fc.text} noteTone={fc.tone}
              spark={{ values: o.forecast.weeklyHours, label: `Hours logged on ${o.forecast.projectName} in each of the last six weeks`, colour: "#D97706" }} />}
          </div>
          <div className="overview-split">
            <Card title="Today, in the order I would do it" subtitle="Ranked by deadline, money at stake and who is waiting" className="today-card">
              {o.todayList.length === 0 ? <p className="muted today-empty">Nothing is waiting on you.</p> : (
                <ol className="today-list">
                  {o.todayList.map((t, i) => (
                    <li key={i}>
                      <span className={i === 0 ? "today-n first" : "today-n"} aria-hidden="true">{i + 1}</span>
                      <div className="today-text">
                        <div className="today-title">{t.title}{t.late && <> <Pill tone="red">Late</Pill></>}</div>
                        <div className="today-detail">{t.detail}</div>
                      </div>
                      <button className="secondary" aria-label={`Open: ${t.title}`} onClick={link(t.page)}>Open</button>
                    </li>
                  ))}
                </ol>
              )}
            </Card>
            <Suggestions screen="overview" />
          </div>

          {(o.slipping.length > 0 || o.overloaded.length > 0) && <h2 className="below-mock">Worth a look</h2>}
          {o.slipping.length > 0 && (
            <div className="panel" style={{ margin: ".5rem 0" }}>
              <strong>{o.slipping.length === 1 ? "One project is forecast to finish late" : `${o.slipping.length} projects are forecast to finish late`}</strong>
              <ul style={{ margin: ".4rem 0" }}>{o.slipping.map((p) => <li key={p.name}><strong>{p.name}</strong> is forecast for {day(p.forecastOn)}, {p.daysLate} days after its {day(p.targetOn)} target. <span className="muted">{p.because}</span></li>)}</ul>
              <button className="link" onClick={link("schedule")}>Open the schedule</button>
            </div>
          )}
          {o.overloaded.length > 0 && (
            <div className="panel" style={{ margin: ".5rem 0" }}>
              <strong>{o.overloaded.length === 1 ? `${o.overloaded[0]!.name} is over capacity` : `${o.overloaded.length} people are over capacity`}</strong>
              <ul style={{ margin: ".4rem 0" }}>{o.overloaded.map((p) => (
                <li key={p.name}>{p.name}, week of {short(p.weekStart)}: {p.assignedHours} hours of work against {p.capacityHours} available.
                  {p.items.length > 0 && <span className="muted"> Mostly {p.items.map((x) => `TD-${x.number} ${x.title} (${x.hours} h)`).join(", ")}.</span>}</li>
              ))}</ul>
              <button className="link" onClick={link("workload")}>See the workload</button>
            </div>
          )}
        </>
      )}
    </>
  );
}
