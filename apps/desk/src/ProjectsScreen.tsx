// Projects and a project's page (B4 slice 5), from the canvas artboards
// "Projects", "Project tasks" and "Projects on a phone". Progress, hours and
// health are worked out on read (decision 12); forecasts come from the
// Schedule (decision 13), and the ring shows progress, never a percent sure.
// The build's own Details and Edit stay below the canvas's content (decision 46).

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ApiError, milestones as milestonesApi, projects, roadmap, schedule, work,
  type Me, type Milestone, type Project, type ProjectDetail, type ProjectHealth, type ProjectInput, type ProjectSchedule, type ProjectTask, type RoadmapProject,
} from "./api";
import { wholeMoney } from "./clientRate";
import { useGo } from "./go";
import { Icon } from "./icons";
import { Avatar, Card, PageHead, Pill, ProgressBar, Ring, Sparkline, type Tone } from "./kit";
import { MilestonesPanel } from "./Milestones";
import { ProjectGantt } from "./ProjectGantt";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
export const HEALTH: Record<ProjectHealth, { label: string; tone: Tone }> = {
  on_track: { label: "On track", tone: "green" }, at_risk: { label: "At risk", tone: "amber" }, late: { label: "Late", tone: "red" },
  planned: { label: "Planned", tone: "gray" }, done: { label: "Done", tone: "indigo" },
};
const day = (iso: string | null) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }) : "–");
/** "Feb 2". */
const short = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const TABS = [{ id: "active", label: "Active" }, { id: "planned", label: "Planned" }, { id: "done", label: "Done" }] as const;
type ListTab = (typeof TABS)[number]["id"];
const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
/** "Four active, one planned": the canvas's subtitle. */
export function countWords(active: number, planned: number): string {
  const w = (n: number, first: boolean) => { const x = WORDS[n] ?? String(n); return first ? x : x.toLowerCase(); };
  const parts = [`${w(active, true)} active`];
  if (planned) parts.push(`${w(planned, false)} planned`);
  return parts.join(", ");
}
const plural = (n: number, w: string) => `${n} ${n === 1 ? w : `${w}s`}`;
const BAR: Record<ProjectHealth, Tone> = { on_track: "green", at_risk: "amber", late: "red", planned: "gray", done: "indigo" };

/** The forecast and how it stands against the target, for a list row. */
function forecastOf(p: Project, f: RoadmapProject | undefined): { date: string | null; note: string | null; tone: Tone } {
  if (p.status === "done") return { date: null, note: "Done", tone: "indigo" };
  const on = f?.forecastOn ?? null;
  if (!on) return { date: null, note: p.status === "planned" ? "Not started" : "Nothing open", tone: "gray" };
  if (!p.targetOn) return { date: on, note: "No target", tone: "gray" };
  const late = f?.daysLate ?? 0;
  if (late > 0) return { date: on, note: `${plural(late, "day")} late`, tone: late > 7 ? "red" : "amber" };
  return { date: on, note: "On time", tone: "green" };
}

function ProjectForm({ detail, onSaved, onCancel }: { detail?: ProjectDetail; onSaved: (p: Project) => void; onCancel: () => void }) {
  const cur = detail?.project;
  const [id] = useState(() => crypto.randomUUID());
  const [team, setTeam] = useState(detail?.team ?? []);
  const [customers, setCustomers] = useState(detail?.customers ?? []);
  const [name, setName] = useState(cur?.name ?? "");
  const [code, setCode] = useState(cur?.code ?? "");
  const [description, setDescription] = useState(cur?.description ?? "");
  const [ownerId, setOwnerId] = useState(cur?.ownerId ?? "");
  const [partyId, setPartyId] = useState(cur?.partyId ?? "");
  const [startsOn, setStartsOn] = useState(cur?.startsOn ?? "");
  const [targetOn, setTargetOn] = useState(cur?.targetOn ?? "");
  const [budget, setBudget] = useState(cur?.budgetHours ? String(cur.budgetHours) : "");
  const [status, setStatus] = useState(cur?.status ?? "planned");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // A new project has no detail to borrow the team and customer lists from.
  useEffect(() => {
    if (detail) return;
    projects.list().then(async (all) => {
      if (!all[0]) return;
      const d = await projects.get(all[0].id);
      setTeam(d.team); setCustomers(d.customers);
    }).catch(() => undefined);
  }, [detail]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    const body: ProjectInput = {
      name, code: code.trim() || null, description: description || null, ownerId: ownerId || null, partyId: partyId || null,
      startsOn: startsOn || null, targetOn: targetOn || null, budgetHours: budget ? Number(budget) : null, status,
    };
    try {
      onSaved(cur ? await projects.update(cur.id, { ...body, expectedVersion: cur.version }) : await projects.create({ id, ...body, name }));
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }

  return (
    <form className="inline-form" onSubmit={submit}>
      <label>Name<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label>Code<input maxLength={12} value={code} placeholder="M2" onChange={(e) => setCode(e.target.value)} /></label>
      <label>Owner
        <select value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
          <option value="">No owner</option>
          {team.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
      <label>Customer
        <select value={partyId} onChange={(e) => setPartyId(e.target.value)}>
          <option value="">Internal</option>
          {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      <label>Status
        <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="planned">Planned</option><option value="active">Active</option><option value="done">Done</option>
        </select>
      </label>
      <label>Starts<input type="date" value={startsOn} onChange={(e) => setStartsOn(e.target.value)} /></label>
      <label>Target date<input type="date" value={targetOn} onChange={(e) => setTargetOn(e.target.value)} /></label>
      <label>Budget (hours)<input type="number" min={1} step={1} value={budget} onChange={(e) => setBudget(e.target.value)} /></label>
      <label style={{ gridColumn: "1 / -1" }}>Description<textarea rows={2} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      {error && <p role="alert" className="error" style={{ gridColumn: "1 / -1" }}>{error}</p>}
      <div className="row" style={{ gridColumn: "1 / -1" }}>
        <button className="primary" disabled={busy}>{cur ? "Save project" : "Create project"}</button>
        <button type="button" className="link" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

type PageTab = "tasks" | "schedule" | "money" | "activity";
const PAGE_TABS: { id: PageTab; label: string }[] = [{ id: "tasks", label: "Tasks" }, { id: "schedule", label: "Schedule" }, { id: "money", label: "Money" }, { id: "activity", label: "Activity" }];

/** The tabs the canvas draws over a project's page and its Schedule. */
export function ProjectTabs({ current, onPick }: { current: PageTab; onPick: (t: PageTab) => void }) {
  return (
    <div className="tabs" role="tablist">
      {PAGE_TABS.map((t) => <button key={t.id} role="tab" aria-selected={current === t.id} className={current === t.id ? "tab on" : "tab"} onClick={() => onPick(t.id)}>{t.label}</button>)}
    </div>
  );
}

function ProjectPage({ id, me, canEdit, onBack, startTab = "tasks", startEditing = false }: { id: string; me: Me; canEdit: boolean; onBack: () => void; startTab?: PageTab; startEditing?: boolean }) {
  const [d, setD] = useState<ProjectDetail | null>(null);
  const [ms, setMs] = useState<Milestone[]>([]);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(startEditing && canEdit);
  const [tab, setTab] = useState<PageTab>(startTab);
  const [add, setAdd] = useState("");
  const [adding, setAdding] = useState(false);
  const go = useGo();
  const canWork = me.can.includes("work:edit");

  const [forecast, setForecast] = useState<ProjectSchedule | null>(null);
  const load = useCallback(() => {
    // The finish date comes from the Schedule; a project page still loads if the schedule can't.
    schedule.get(id).then(setForecast, () => setForecast(null));
    milestonesApi.list(id).then(setMs, () => setMs([]));
    return projects.get(id).then(setD, (e) => setError(message(e)));
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setError("");
    try { await fn(); await load(); } catch (e) { setError(message(e)); }
  }

  const crumb = <button className="link" onClick={onBack}>Projects</button>;
  if (!d) return <><div className="crumb">{crumb}</div>{error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>}</>;
  const p = d.project;
  const h = HEALTH[p.health];
  return (
    <>
      <PageHead crumb={crumb} title={p.name}
        subtitle={<>{p.code ? `${p.code}, ` : ""}{p.ownerName ? `owned by ${p.ownerName}` : "No owner"}. <b>{p.doneItems} of {plural(p.items, "task")} done ({p.progress}%)</b></>}
        actions={<>
          <Pill tone={h.tone}>{h.label}</Pill>
          <button className="secondary" onClick={() => go?.("updates")}><Icon name="mail" size={16} />Share update</button>
        </>} />
      <ProjectTabs current={tab} onPick={setTab} />
      {error && <p role="alert" className="error">{error}</p>}
      {tab === "tasks" && (
        <>
          <div className="split-main">
            <TasksCard d={d} ms={ms} s={forecast} canWork={canWork} canEdit={canEdit} run={run}
              adder={canEdit ? (adding
                ? <div className="toolbar task-adder">
                    <label>Add work
                      <select value={add} onChange={(e) => setAdd(e.target.value)}>
                        <option value="">Choose an item…</option>
                        {d.available.map((i) => <option key={i.id} value={i.id}>TD-{i.number} {i.title}</option>)}
                      </select>
                    </label>
                    <button className="secondary" disabled={!add} onClick={() => run(async () => { await projects.addItem(id, add); setAdd(""); setAdding(false); })}>Add to project</button>
                    <button className="link" onClick={() => setAdding(false)}>Cancel</button>
                  </div>
                : <button className="secondary add-task" onClick={() => setAdding(true)}><Icon name="plus" size={16} />Add task</button>) : null} />
            <div className="side-stack">
              <ForecastCard p={p} s={forecast} />
              <RisksCard s={forecast} ms={ms} go={go} />
              <HoursCard p={p} />
            </div>
          </div>
          <MilestonesPanel key={`${id}-${d.items.length}`} projectId={id} items={d.items} canEdit={canEdit} onChanged={() => void load()} />
        </>
      )}
      {tab === "schedule" && (
        <Card title={`Schedule for ${p.name}`} subtitle="Orange tasks decide the finish date"
          actions={<button className="secondary" onClick={() => go?.("schedule", id)}>Open in Schedule</button>}>
          {forecast ? <ProjectGantt s={forecast} /> : <p className="muted">Loading…</p>}
        </Card>
      )}
      {tab === "money" && <MoneyCard d={d} />}
      {tab === "activity" && (
        <Card title="Activity" subtitle="Changes to this project's work, newest first">
          {d.activity.length === 0 ? <p className="muted">Nothing has changed on this project's work yet.</p> : (
            <ol className="activity">
              {d.activity.map((a, i) => (
                <li key={i}>
                  <Avatar name={a.actorName} size={26} />
                  <span><b>{a.actorName}</b> {activityText(a)} <span className="muted">TD-{a.itemNumber} {a.itemTitle}</span>
                    <span className="muted small"> · {new Date(a.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span></span>
                </li>
              ))}
            </ol>
          )}
        </Card>
      )}

      <section className="build-only stack" aria-labelledby="pdetails-h">
        <div className="kit-card-head"><h2 id="pdetails-h">Details</h2>
          {canEdit && !editing && <button className="secondary" onClick={() => setEditing(true)}>Edit</button>}
        </div>
        {editing ? <ProjectForm detail={d} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); void load(); }} /> : (
          <div className="kit-card">
            {p.description && <p style={{ margin: 0 }}>{p.description}</p>}
            <dl className="facts lined">
              <dt>Code</dt><dd>{p.code ?? "–"}</dd>
              <dt>Owner</dt><dd>{p.ownerName ?? "–"}</dd>
              <dt>Customer</dt><dd>{p.companyName ?? "Internal"}</dd>
              <dt>Dates</dt><dd>{day(p.startsOn)} to {day(p.targetOn)}</dd>
              <dt>Forecast</dt><dd>{forecast?.releaseOn ? <>{day(forecast.releaseOn)}{p.targetOn && forecast.releaseOn > p.targetOn ? <span className="error" style={{ marginLeft: ".4rem" }}>after the target</span> : null} <span className="muted small">· {forecast.because}</span></> : <span className="muted">No open work to schedule</span>}</dd>
              <dt>Budget</dt><dd>{p.budgetHours ? `${p.budgetHours} hours` : "–"}</dd>
            </dl>
          </div>
        )}
      </section>
    </>
  );
}

const STATUS_WORDS: Record<string, string> = { todo: "To do", in_progress: "In progress", review: "Review", done: "Done" };
function activityText(a: { kind: string; from: string | null; to: string | null }): string {
  if (a.kind === "status") return `moved it to ${STATUS_WORDS[a.to ?? ""] ?? a.to}:`;
  if (a.kind === "assignee") return a.to ? "reassigned" : "unassigned";
  if (a.kind === "priority") return `set priority ${a.to ?? ""} on`;
  if (a.kind === "sprint") return a.to ? "put in a sprint:" : "took out of the sprint:";
  if (a.kind === "ticket") return a.to ? `linked ${a.to} to` : `unlinked ${a.from ?? "a ticket"} from`;
  return "changed";
}

/** The canvas's Tasks card: work grouped by milestone, with hours, who has it and when it finishes. */
function TasksCard({ d, ms, s, canWork, canEdit, run, adder }: {
  d: ProjectDetail; ms: Milestone[]; s: ProjectSchedule | null; canWork: boolean; canEdit: boolean; run: (fn: () => Promise<unknown>) => Promise<void>; adder: React.ReactNode;
}) {
  const when = useMemo(() => new Map((s?.tasks ?? []).map((t) => [t.id, t])), [s]);
  const groups: { key: string; name: string; due: string | null; items: ProjectTask[] }[] = [
    ...ms.map((m) => ({ key: m.id, name: m.name, due: m.dueOn, items: d.items.filter((i) => i.milestoneId === m.id) })),
    { key: "none", name: ms.length ? "Other work" : "All work", due: null, items: d.items.filter((i) => !i.milestoneId || !ms.some((m) => m.id === i.milestoneId)) },
  ].filter((g) => g.items.length > 0); // a milestone with no work shows in Milestones below, not here
  return (
    <section className="kit-card tasks-card" aria-labelledby="tasks-h">
      <div className="kit-card-head"><h3 id="tasks-h">Tasks</h3><span className="muted small">{d.project.doneItems} of {d.project.items} done</span></div>
      {d.items.length === 0 && <p className="muted">No work in this project yet.</p>}
      {groups.map((g) => (
        <div key={g.key} className="task-group">
          <div className="task-group-head"><b>{g.name}</b>{g.due && <span className="muted small">Due {short(g.due)}</span>}</div>
          <ul className="task-list">
            {g.items.map((i) => {
              const done = i.status === "done";
              const t = when.get(i.id);
              const finish = done ? i.doneOn : t?.finishesOn ?? null;
              return (
                <li key={i.id} className={done ? "done" : ""}>
                  {canWork
                    // A 40 px tap area around the 18 px box (QA round 6, R6-15).
                    ? <label className="tap task-check"><input type="checkbox" checked={done} aria-label={`${done ? "Reopen" : "Mark done"}: TD-${i.number} ${i.title}`}
                        onChange={() => void run(() => work.update(i.id, { status: done ? "todo" : "done" }))} /></label>
                    : <span className={done ? "task-tick on" : "task-tick"} aria-hidden="true">{done ? "✓" : ""}</span>}
                  <span className="task-title"><span className="muted small">TD-{i.number}</span> {i.title}</span>
                  <span className="muted small task-hours">{i.estimateHours ? `${i.estimateHours}h` : "–"}</span>
                  {i.assigneeName ? <Avatar name={i.assigneeName} size={26} /> : <span className="task-nobody" title="Nobody" />}
                  <span className="task-date">{finish ? short(finish) : "–"}</span>
                  {canEdit && <button className="link task-remove" aria-label={`Remove TD-${i.number} from the project`} onClick={() => void run(() => projects.removeItem(d.project.id, i.id))}>Remove</button>}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {adder}
    </section>
  );
}

/** The forecast ring: progress done (decision 41's ring, never a percent sure) beside the Schedule's finish and the target. */
function ForecastCard({ p, s }: { p: Project; s: ProjectSchedule | null }) {
  const on = s?.releaseOn ?? null;
  const late = on && p.targetOn ? Math.round((Date.parse(`${on}T00:00:00Z`) - Date.parse(`${p.targetOn}T00:00:00Z`)) / 86_400_000) : null;
  return (
    <Card title="Forecast">
      <div className="forecast-row">
        <Ring value={p.progress} whole={100} label={`${p.progress}% done`} tone={BAR[p.health] === "indigo" ? "indigo" : BAR[p.health]} />
        <div>
          <b>{on ? `Forecast ${short(on)}` : p.status === "done" ? "Done" : "Nothing open to forecast"}</b>
          <div className="muted">{p.targetOn ? `Target ${short(p.targetOn)}${late !== null ? late > 0 ? `, ${plural(late, "day")} after` : late < 0 ? `, ${plural(-late, "day")} before` : ", on the day" : ""}` : "No target date"}</div>
          <div className="muted small">{p.progress}% of the work is done.</div>
        </div>
      </div>
    </Card>
  );
}

/** What could move the finish, from the Schedule and the milestones. */
function RisksCard({ s, ms, go }: { s: ProjectSchedule | null; ms: Milestone[]; go: ((p: string, id?: string) => void) | null }) {
  const open = (s?.tasks ?? []).filter((t) => !t.done);
  const critical = open.filter((t) => t.critical);
  const lead = critical[0];
  const behind = ms.filter((m) => m.state === "late" || m.state === "missed");
  const unestimated = open.filter((t) => !t.estimated);
  const none = !lead && behind.length === 0 && unestimated.length === 0;
  return (
    <Card title="Risks">
      {none && <p className="muted" style={{ margin: 0 }}>Nothing at risk right now.</p>}
      {lead && (
        <div className="risk">
          <Pill tone="amber">No slack</Pill>
          <p>{lead.title} is on the critical path{lead.assigneeName ? ` and sits with ${lead.assigneeName}` : " and has nobody on it"}.{critical.length > 1 ? ` ${plural(critical.length - 1, "more task")} ${critical.length === 2 ? "is" : "are"} on it too; each starts the day the one before ends.` : ""}</p>
          <button className="link" onClick={() => go?.("workload")}>Open workload</button>
        </div>
      )}
      {(behind.length > 0 || unestimated.length > 0) && (
        <div className="risk">
          <Pill tone="gray">Watch</Pill>
          {behind.map((m) => <p key={m.id}>{m.name} {m.state === "missed" ? "was missed" : `is forecast ${m.daysLate ? plural(m.daysLate, "day") : ""} late`.replace("  ", " ")}.</p>)}
          {unestimated.length > 0 && <p>{plural(unestimated.length, "task")} {unestimated.length === 1 ? "has" : "have"} no estimate, so the Schedule counts a day for each.</p>}
        </div>
      )}
    </Card>
  );
}

/** Hours used against the budget, and what the pace so far says (decision 12: worked out on read). */
function HoursCard({ p }: { p: Project }) {
  const b = p.budgetHours;
  let pace: string;
  if (!b) pace = "No hours budget is set for this project.";
  else if (p.progress === 0) pace = p.hoursUsed > 0 ? "No work is done yet, so there is no pace to go by." : "No hours logged yet.";
  else {
    const total = (p.hoursUsed / p.progress) * 100;
    const spare = Math.round(b - total);
    pace = spare >= 0 ? `At this pace the project finishes with about ${plural(spare, "hour")} spare.` : `At this pace it needs about ${plural(-spare, "hour")} more than the budget.`;
  }
  return (
    <Card title="Hours">
      <p className="hours-big"><b>{p.hoursUsed}</b> {b ? `of ${b} hours used` : "hours used"}</p>
      {b && <ProgressBar value={p.hoursUsed} whole={b} tone={p.hoursUsed > b ? "red" : "indigo"} label={`${p.hoursUsed} of ${b} hours used`} />}
      <p className="muted small" style={{ margin: 0 }}>{pace}</p>
    </Card>
  );
}

/** The Money tab: the project's hours at cost and at the client's rate (B1), for partners and owners (decision 9). */
function MoneyCard({ d }: { d: ProjectDetail }) {
  const m = d.money;
  if (!m) return <Card title="Money"><p className="muted" style={{ margin: 0 }}>Partners and owners see what this project's hours cost, since only they see everyone's time.</p></Card>;
  const hours = Math.round((m.minutes / 60) * 10) / 10;
  return (
    <Card title="Money" subtitle="Hours logged on this project's work, valued when they were logged">
      <dl className="facts lined">
        <dt>Hours logged</dt><dd>{hours} h</dd>
        <dt>Cost of those hours</dt><dd>{wholeMoney(m.costCents)}</dd>
        <dt>Value at the client's rate</dt><dd>{m.valueCents === null ? "Internal project" : wholeMoney(m.valueCents)}</dd>
        {m.valueCents !== null && <><dt>Above cost</dt><dd>{wholeMoney(m.valueCents - m.costCents)}</dd></>}
        <dt>Budget at today's cost</dt><dd>{m.budgetCostCents === null ? "No budget" : `${wholeMoney(m.budgetCostCents)} (${wholeMoney(m.costPerHourCents)} an hour)`}</dd>
      </dl>
      <p className="muted small" style={{ margin: 0 }}>Time is valued, never posted or billed. Invoices are made in Books.</p>
    </Card>
  );
}

/** openFirst opens one project ("<id>" or "<id>:money" for a tab), and editFirst its edit form (a suggestion card's buttons, B4 slice 1). */
export function ProjectsScreen({ me, startNew = false, openFirst = null, editFirst = false }: { me: Me; startNew?: boolean; openFirst?: string | null; editFirst?: boolean }) {
  const canEdit = me.can.includes("plan:edit");
  const [tab, setTab] = useState<ListTab>("active");
  const [all, setAll] = useState<Project[] | null>(null);
  const [forecasts, setForecasts] = useState<Map<string, RoadmapProject>>(new Map());
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(openFirst);
  const [creating, setCreating] = useState(startNew && canEdit);

  const load = useCallback(() => {
    projects.list().then(setAll, (e) => { setError(message(e)); setAll([]); });
    // Forecasts are the Schedule's, as the Roadmap reads them (decision 17).
    roadmap.get().then((r) => setForecasts(new Map(r.projects.map((p) => [p.id, p]))), () => setForecasts(new Map()));
  }, []);
  useEffect(() => { load(); }, [load]);

  if (open) {
    const [pid, startTab] = open.split(":");
    return <ProjectPage id={pid!} me={me} canEdit={canEdit} startTab={(startTab as PageTab) || "tasks"} startEditing={editFirst && open === openFirst} onBack={() => { setOpen(null); load(); }} />;
  }
  const count = (t: ListTab) => (all ?? []).filter((p) => p.status === t).length;
  const rows = (all ?? []).filter((p) => p.status === tab);
  return (
    <>
      <PageHead title="Projects" subtitle={all ? countWords(count("active"), count("planned")) : undefined}
        actions={canEdit ? <button className="primary" onClick={() => setCreating(true)}><Icon name="plus" size={16} />New project</button> : undefined} />
      {creating && <ProjectForm onCancel={() => setCreating(false)} onSaved={(p) => { setCreating(false); load(); setOpen(p.id); }} />}
      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "tab on" : "tab"} onClick={() => setTab(t.id)}>
            {t.label}{all && <span className="tab-count"> {count(t.id)}</span>}
          </button>
        ))}
      </div>
      <Suggestions screen="projects" />
      {error && <p role="alert" className="error">{error}</p>}
      {all === null ? <p className="muted">Loading…</p> : rows.length === 0 ? <p className="muted">No {tab} projects.</p> : (
        <>
          <div className="kit-card flush desk-only"><div className="table-scroll"><table className="proj-table">
            <thead><tr><th>Project</th><th>Owner</th><th>Health</th><th>Progress</th><th>Forecast</th><th>Hours used</th><th>Trend</th><th>Team</th></tr></thead>
            <tbody>
              {rows.map((p) => {
                const h = HEALTH[p.health];
                const f = forecastOf(p, forecasts.get(p.id));
                return (
                  <tr key={p.id}>
                    <td className="proj-name"><button className="link strong" onClick={() => setOpen(p.id)}>{p.name}</button>
                      {(p.code || p.companyName) && <span className="muted small">{[p.code, p.companyName].filter(Boolean).join(" · ")}</span>}</td>
                    <td>{p.ownerName ? <Avatar name={p.ownerName} size={28} /> : <span className="muted">–</span>}</td>
                    <td><Pill tone={h.tone}>{h.label}</Pill></td>
                    <td><span className="proj-progress"><ProgressBar value={p.progress} whole={100} tone={BAR[p.health]} label={`${p.progress}% done`} /><b>{p.progress}%</b></span></td>
                    <td className="nowrap">{f.date && <b>{short(f.date)} </b>}{f.note && <Pill tone={f.tone} dot={false}>{f.note}</Pill>}</td>
                    <td className="proj-hours">{p.budgetHours
                      ? <><ProgressBar value={p.hoursUsed} whole={p.budgetHours} tone="gray" label={`${p.hoursUsed} of ${p.budgetHours} hours`} /><span className="muted small">{p.hoursUsed} of {p.budgetHours} hours</span></>
                      : <span className="muted small">{p.hoursUsed} hours, no budget</span>}</td>
                    <td><Sparkline values={p.weeklyHours} label={`Hours logged each week for six weeks: ${p.weeklyHours.join(", ")}`} colour={p.health === "late" ? "#DC2626" : p.health === "at_risk" ? "#D97706" : p.health === "planned" ? "#94A3B8" : "#16A34A"} width={80} height={26} /></td>
                    <td><span className="avatar-stack">{p.team.length ? p.team.slice(0, 4).map((m) => <Avatar key={m.id} name={m.name} size={26} />) : <span className="muted">–</span>}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table></div></div>
          <ul className="proj-cards phone-only" aria-label="Projects">
            {rows.map((p) => {
              const h = HEALTH[p.health];
              const fc = forecasts.get(p.id);
              const line = p.health === "late"
                ? `${p.overdueItems ? `${plural(p.overdueItems, "task")} overdue` : `Target ${short(p.targetOn ?? "")} passed`}, owner ${p.ownerName ?? "nobody"}`
                : p.status === "done" ? `Done, ${p.doneItems} of ${p.items} tasks`
                : fc?.forecastOn ? `Forecast ${short(fc.forecastOn)}${(fc.daysLate ?? 0) > 0 && p.targetOn ? `, target ${short(p.targetOn)}` : ""}` : "Nothing open to forecast";
              return (
                <li key={p.id}>
                  <button className="proj-card" aria-label={p.name} aria-describedby={`pc-${p.id}`} onClick={() => setOpen(p.id)}>
                    <span className="proj-card-top"><strong>{p.name}</strong><Pill tone={h.tone}>{h.label}</Pill></span>
                    <ProgressBar value={p.progress} whole={100} tone={BAR[p.health]} label={`${p.progress}% done`} />
                    <span className="muted" id={`pc-${p.id}`}><span className="sr">{h.label}, {p.progress}% done. </span>{line}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="muted small phone-only">Dates are forecasts from the Schedule's estimates.</p>
        </>
      )}
    </>
  );
}
