import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, projects, schedule, type Me, type Project, type ProjectDetail, type ProjectHealth, type ProjectInput, type ProjectSchedule } from "./api";
import { MilestonesPanel } from "./Milestones";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const HEALTH: Record<ProjectHealth, string> = { on_track: "On track", at_risk: "At risk", late: "Late", planned: "Planned", done: "Done" };
const day = (iso: string | null) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }) : "–");
const TABS = [{ id: "active", label: "Active" }, { id: "planned", label: "Planned" }, { id: "done", label: "Done" }] as const;

function Bar({ pct }: { pct: number }) {
  return <span className="pbar" role="img" aria-label={`${pct}% done`}><span style={{ width: `${Math.min(100, pct)}%` }} /></span>;
}

function Health({ h }: { h: ProjectHealth }) {
  return <span className={`health ${h}`}>{HEALTH[h]}</span>;
}

function ProjectForm({ detail, onSaved, onCancel }: { detail?: ProjectDetail; onSaved: (p: Project) => void; onCancel: () => void }) {
  const cur = detail?.project;
  const [id] = useState(() => crypto.randomUUID());
  const [team, setTeam] = useState(detail?.team ?? []);
  const [customers, setCustomers] = useState(detail?.customers ?? []);
  const [name, setName] = useState(cur?.name ?? "");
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
      name, description: description || null, ownerId: ownerId || null, partyId: partyId || null,
      startsOn: startsOn || null, targetOn: targetOn || null, budgetHours: budget ? Number(budget) : null, status,
    };
    try {
      onSaved(cur ? await projects.update(cur.id, { ...body, expectedVersion: cur.version }) : await projects.create({ id, ...body, name }));
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }

  return (
    <form className="inline-form" onSubmit={submit}>
      <label>Name<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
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

function ProjectPage({ id, canEdit, onBack, startEditing = false }: { id: string; canEdit: boolean; onBack: () => void; startEditing?: boolean }) {
  const [d, setD] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(startEditing && canEdit);
  const [add, setAdd] = useState("");

  const [forecast, setForecast] = useState<ProjectSchedule | null>(null);
  const load = useCallback(() => {
    // The finish date comes from the Schedule; a project page still loads if the schedule can't.
    schedule.get(id).then(setForecast, () => setForecast(null));
    return projects.get(id).then(setD, (e) => setError(message(e)));
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setError("");
    try { await fn(); await load(); } catch (e) { setError(message(e)); }
  }

  if (!d) return <>{error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>}<button className="link" onClick={onBack}>Back to projects</button></>;
  const p = d.project;
  return (
    <>
      <button className="link" onClick={onBack}>← Projects</button>
      <div className="row" style={{ marginTop: ".5rem" }}>
        <h1 style={{ margin: 0 }}>{p.name}</h1><Health h={p.health} />
        <span className="grow" />
        {canEdit && !editing && <button className="secondary" onClick={() => setEditing(true)}>Edit</button>}
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {editing ? <ProjectForm detail={d} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); void load(); }} /> : (
        <div className="panel">
          {p.description && <p>{p.description}</p>}
          <dl className="targets">
            <dt>Owner</dt><dd>{p.ownerName ?? "–"}</dd>
            <dt>Customer</dt><dd>{p.companyName ?? "Internal"}</dd>
            <dt>Dates</dt><dd>{day(p.startsOn)} to {day(p.targetOn)}</dd>
            <dt>Forecast</dt><dd>{forecast?.releaseOn ? <>{day(forecast.releaseOn)}{p.targetOn && forecast.releaseOn > p.targetOn ? <span className="error" style={{ marginLeft: ".4rem" }}>after the target</span> : null} <span className="muted small">· {forecast.because}</span></> : <span className="muted">No open work to schedule</span>}</dd>
            <dt>Progress</dt><dd><Bar pct={p.progress} /> {p.progress}% · {p.doneItems} of {p.items} items</dd>
            <dt>Hours</dt><dd>{p.hoursUsed}{p.budgetHours ? ` of ${p.budgetHours}` : ""}</dd>
          </dl>
        </div>
      )}
      <h2>Work</h2>
      {canEdit && (
        <div className="toolbar">
          <label>Add work
            <select value={add} onChange={(e) => setAdd(e.target.value)}>
              <option value="">Choose an item…</option>
              {d.available.map((i) => <option key={i.id} value={i.id}>TD-{i.number} {i.title}</option>)}
            </select>
          </label>
          <button className="secondary" disabled={!add} onClick={() => run(async () => { await projects.addItem(id, add); setAdd(""); })}>Add to project</button>
        </div>
      )}
      {d.items.length === 0 ? <p className="muted">No work in this project yet.</p> : (
        <div className="table-scroll"><table>
          <thead><tr><th>Item</th><th>Status</th><th>Assignee</th><th>Points</th>{canEdit && <th />}</tr></thead>
          <tbody>
            {d.items.map((i) => (
              <tr key={i.id}>
                <td><span className="muted">TD-{i.number}</span> {i.title}</td>
                <td><span className={`wstatus ${i.status}`}>{i.status.replace("_", " ")}</span></td>
                <td>{i.assigneeName ?? "–"}</td><td>{i.points ?? "–"}</td>
                {canEdit && <td><button className="link" onClick={() => run(() => projects.removeItem(id, i.id))}>Remove</button></td>}
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      <MilestonesPanel key={`${id}-${d.items.length}`} projectId={id} items={d.items} canEdit={canEdit} />
    </>
  );
}

/** openFirst opens one project, and editFirst its edit form (a suggestion card's buttons, B4 slice 1). */
export function ProjectsScreen({ me, startNew = false, openFirst = null, editFirst = false }: { me: Me; startNew?: boolean; openFirst?: string | null; editFirst?: boolean }) {
  const canEdit = me.can.includes("plan:edit");
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("active");
  const [rows, setRows] = useState<Project[] | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(openFirst);
  const [creating, setCreating] = useState(startNew && me.can.includes("plan:edit"));

  const load = useCallback(() => {
    setRows(null);
    projects.list(tab).then(setRows, (e) => { setError(message(e)); setRows([]); });
  }, [tab]);
  useEffect(() => { load(); }, [load]);

  if (open) return <ProjectPage id={open} canEdit={canEdit} startEditing={editFirst && open === openFirst} onBack={() => { setOpen(null); load(); }} />;
  return (
    <>
      <div className="row"><h1 style={{ margin: 0 }}>Projects</h1><span className="grow" />
        {canEdit && <button className="primary" onClick={() => setCreating(true)}>New project</button>}
      </div>
      {creating && <ProjectForm onCancel={() => setCreating(false)} onSaved={(p) => { setCreating(false); setTab(p.status === "done" ? "done" : p.status === "planned" ? "planned" : "active"); setOpen(p.id); }} />}
      <div className="tabs" role="tablist">
        {TABS.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "tab on" : "tab"} onClick={() => setTab(t.id)}>{t.label}</button>)}
      </div>
      <Suggestions screen="projects" />
      {error && <p role="alert" className="error">{error}</p>}
      {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 ? <p className="muted">No {tab} projects.</p> : (
        <div className="table-scroll"><table>
          <thead><tr><th>Project</th><th>Owner</th><th>Health</th><th>Progress</th><th>Target</th><th>Hours</th></tr></thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id}>
                <td><button className="link left" onClick={() => setOpen(p.id)}>{p.name}</button>{p.companyName && <div className="muted small">{p.companyName}</div>}</td>
                <td>{p.ownerName ?? "–"}</td><td><Health h={p.health} /></td>
                <td><Bar pct={p.progress} /> {p.progress}%</td><td>{day(p.targetOn)}</td>
                <td>{p.hoursUsed}{p.budgetHours ? ` of ${p.budgetHours}` : ""}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </>
  );
}
