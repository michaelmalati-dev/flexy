import { useEffect, useState } from "react";
import { ApiError, overview, type Overview } from "./api";
import { day, dollars } from "./InvoicesScreen";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const short = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
const longDay = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });

function Tile({ label, value, note, onClick }: { label: string; value: string; note: string; onClick?: (() => void) | undefined }) {
  const body = <><div className="muted small">{label}</div><strong>{value}</strong><div className="muted small">{note}</div></>;
  return onClick
    ? <button className="panel" style={{ textAlign: "left", font: "inherit", cursor: "pointer" }} onClick={onClick}>{body}</button>
    : <div className="panel">{body}</div>;
}

export function OverviewScreen({ go }: { go: (page: string) => boolean }) {
  const [o, setO] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { overview.get().then(setO, (e) => setError(message(e))); }, []);
  const link = (page: string) => () => { go(page); };

  return (
    <>
      <h1>Here is where things stand</h1>
      <p className="muted">{o ? `${longDay(o.today)}. Worked out from Desk and the books when you open this page.` : " "}</p>
      {error && <p role="alert" className="error">{error}</p>}
      {o && (
        <>
          <div className="grid4" style={{ margin: "1rem 0" }}>
            {o.cash && <Tile label="Cash in the books" value={dollars(o.cash.cents)} note={o.cash.changeCents === 0 ? "No change this week" : `${o.cash.changeCents > 0 ? "Up" : "Down"} ${dollars(Math.abs(o.cash.changeCents))} this week`} onClick={link("books")} />}
            {o.tickets && <Tile label="Open tickets" value={String(o.tickets.open)} note={o.tickets.firstRepliesOnTimePct === null ? "No replies due in 30 days" : `First replies on time: ${o.tickets.firstRepliesOnTimePct}% (30 days)`} onClick={link("tickets")} />}
            {o.sprint ? <Tile label={`${o.sprint.name} points done`} value={`${o.sprint.donePoints} of ${o.sprint.points}`} note={o.sprint.aheadBy === 0 ? "On pace" : `${Math.abs(o.sprint.aheadBy)} ${Math.abs(o.sprint.aheadBy) === 1 ? "point" : "points"} ${o.sprint.aheadBy > 0 ? "ahead of" : "behind"} pace`} onClick={link("board")} />
              : <Tile label="Sprint" value="None running" note="Start one from the backlog" onClick={link("backlog")} />}
            {o.forecast && <Tile label={`${o.forecast.projectName} forecast`} value={short(o.forecast.forecastOn)}
              note={o.forecast.targetOn === null ? "No target date" : o.forecast.daysLate === null || o.forecast.daysLate <= 0 ? `On time for ${short(o.forecast.targetOn)}` : `${o.forecast.daysLate} days after the ${short(o.forecast.targetOn)} target`} onClick={link("roadmap")} />}
          </div>
          <div className="overview-split">
          <div>
          <h2>Today, in order</h2>
          <p className="muted small" style={{ marginTop: 0 }}>What you can do now: anything past its target first, then what falls due soonest, then money waiting on you, then decisions, then your own work.</p>
          {o.todayList.length === 0 ? <p className="muted">Nothing is waiting on you.</p> : (
            <ol style={{ display: "grid", gap: ".5rem", padding: 0, listStyle: "none" }}>
              {o.todayList.map((t, i) => (
                <li key={i} className="panel row" style={{ flexWrap: "wrap", gap: ".75rem", borderLeft: t.late ? "4px solid #dc2626" : undefined }}>
                  <strong style={{ color: "var(--indigo)", minWidth: "1.5rem" }}>{i + 1}</strong>
                  <div style={{ flex: "1 1 16rem", minWidth: 0 }}><div><strong>{t.title}</strong>{t.late && <span className="badge" style={{ marginLeft: ".4rem", background: "#fee2e2", color: "#991b1b" }}>Late</span>}</div><div className="muted small">{t.detail}</div></div>
                  <button className="secondary" onClick={link(t.page)}>Open</button>
                </li>
              ))}
            </ol>
          )}
          </div>
          <Suggestions screen="overview" />
          </div>

          {(o.slipping.length > 0 || o.overloaded.length > 0) && <h2>Worth a look</h2>}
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
