// Workload (B4 slice 12): the canvas's grid of coloured percent cells per
// person and week, the person's skills under their name (decision 41), and
// "Ways to fix" (B3 card 11) in a side column. The load is worked out on read
// (decision 14); "Move it" sends the board's own reassignment under the
// person's login, and Undo sends it back.

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, cardsApi, work, workload, type LoadCell, type Me, type ScreenCard, type Workload, type WorkloadPerson } from "./api";
import { Icon } from "./icons";
import { Avatar, Card, PageHead } from "./kit";
import { roleLabel } from "./kit-math";
import { PopMenu } from "./PopMenu";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
const monthLabel = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short" });
const shift = (iso: string, days: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const BAND: Record<string, string> = { off: "Off", under: "Under 70%", ok: "70 to 89%", full: "90 to 100%", over: "Over capacity" };
const free = (c: LoadCell) => Math.max(0, Math.round((c.capacityHours - c.assignedHours) * 10) / 10);
const hours = (n: number) => `${Math.round(n * 10) / 10}`;

/** "Dec to Jan": the months the four weeks shown run across. */
export function rangeLabel(weeks: readonly string[]): string {
  if (weeks.length === 0) return "";
  const first = monthLabel(weeks[0]!), last = monthLabel(shift(weeks[weeks.length - 1]!, 4));
  return first === last ? first : `${first} to ${last}`;
}

/** The line under a person's name: their skills, or their role when none are set (as the canvas's "Owner"). */
export function personLine(p: Pick<WorkloadPerson, "skills" | "role">): string {
  return p.skills.length ? p.skills.join(", ") : roleLabel(p.role);
}

function TimeOffForm({ w, me, canManage, onDone }: { w: Workload; me: Me; canManage: boolean; onDone: () => void }) {
  const [id] = useState(() => crypto.randomUUID());
  const [userId, setUserId] = useState(me.user.id);
  const [startsOn, setStartsOn] = useState("");
  const [endsOn, setEndsOn] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    try { await workload.addTimeOff({ id, userId, startsOn, endsOn: endsOn || startsOn, ...(note ? { note } : {}) }); onDone(); } catch (err) { setError(message(err)); }
  }
  return (
    <form className="inline-form" onSubmit={submit}>
      {canManage && (
        <label>Who
          <select value={userId} onChange={(e) => setUserId(e.target.value)}>{w.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
        </label>
      )}
      <label>First day<input type="date" required value={startsOn} onChange={(e) => setStartsOn(e.target.value)} /></label>
      <label>Last day<input type="date" min={startsOn} value={endsOn} onChange={(e) => setEndsOn(e.target.value)} /></label>
      <label>Note<input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row" style={{ gridColumn: "1 / -1" }}><button className="primary">Add time off</button><button type="button" className="link" onClick={onDone}>Cancel</button></div>
    </form>
  );
}

/** Build-only (decision 46): weekly hours and skills, set by partners and owners, below the mock's content. */
function PeopleCard({ w, canManage, onSaved }: { w: Workload; canManage: boolean; onSaved: () => void }) {
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  async function run(fn: () => Promise<unknown>, done: string) {
    setError(""); setSaved("");
    try { await fn(); setSaved(done); onSaved(); } catch (e) { setError(message(e)); }
  }
  return (
    <Card title="Hours and skills" subtitle={canManage ? "Partners and owners set each person's weekly hours and skills. Skills show under the name and help Ways to fix pick who could take work." : "Each person's weekly hours and skills. Partners and owners change them."}>
      {error && <p role="alert" className="error">{error}</p>}
      {saved && <p role="status" className="notice">{saved}</p>}
      <div className="table-scroll"><table className="people-hours">
        <thead><tr><th>Person</th><th>Hours a week</th><th>Skills</th></tr></thead>
        <tbody>
          {w.people.map((p) => (
            <tr key={p.id}>
              <td><b>{p.name}</b><div className="muted small">{roleLabel(p.role)}</div></td>
              <td>{canManage
                ? <input type="number" min={1} max={80} aria-label={`Hours a week, ${p.name}`} defaultValue={p.weeklyHours} style={{ width: "4.5rem" }}
                    onBlur={(e) => { const v = Number(e.target.value); if (v && v !== p.weeklyHours) void run(() => workload.setHours(p.id, v), `${p.name} works ${v} hours a week.`); }} />
                : `${p.weeklyHours} hours`}</td>
              <td>{canManage
                ? <input aria-label={`Skills, ${p.name}`} maxLength={200} placeholder="Billing, ledger" defaultValue={p.skills.join(", ")} style={{ width: "100%", minWidth: "10rem" }}
                    onBlur={(e) => {
                      const next = e.target.value.split(",").map((x) => x.trim()).filter(Boolean);
                      if (next.join(", ") !== p.skills.join(", ")) void run(() => workload.setSkills(p.id, next), next.length ? `Skills saved for ${p.name}.` : `Skills taken away for ${p.name}.`);
                    }} />
                : p.skills.length ? p.skills.join(", ") : <span className="muted">None set</span>}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </Card>
  );
}

interface Moved { itemId: string; itemNumber: number; fromId: string; fromName: string; toId: string; toName: string; week: string }

/** B3 card 11 as the canvas draws it: "Ways to fix <week>", one option to move the work, one to look at. */
function WaysToFix({ card, canMove, onMove, onDetails, onDismissed }: {
  card: ScreenCard; canMove: boolean; onMove: (m: Moved) => Promise<void>; onDetails: () => void; onDismissed: () => void;
}) {
  const fix = card.fix!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function move(to: { toId: string; toName: string }) {
    setBusy(true); setError("");
    try { await onMove({ itemId: fix.itemId, itemNumber: fix.itemNumber, fromId: fix.personId, fromName: fix.personName, toId: to.toId, toName: to.toName, week: fix.week }); }
    catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  async function dismiss() {
    setError("");
    try { await cardsApi.dismiss(card.key, card.fingerprint); onDismissed(); } catch (e) { setError(message(e)); }
  }
  return (
    <Card title={`Ways to fix ${fix.weekLabel}`} className="ways-to-fix">
      <div className="fix-options">
        {fix.options.map((o, i) => (
          <div key={o.toId} className={i === 0 ? "fix-option first" : "fix-option"}>
            <b>{o.title}</b>
            <span>{o.body}</span>
            {o.kind === "move"
              ? canMove && <div><button type="button" className="primary small-btn" disabled={busy} onClick={() => void move(o)}>{busy ? "Moving…" : "Move it"}</button></div>
              : <button type="button" className="secondary small-btn wide" onClick={onDetails}>See details</button>}
          </div>
        ))}
      </div>
      <p className="suggestion-because"><b>Because</b> {card.because}</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div><button type="button" className="ghost" onClick={() => void dismiss()}>Dismiss</button></div>
    </Card>
  );
}

export function WorkloadScreen({ me }: { me: Me }) {
  const canManage = me.can.includes("time:approve");
  const canMove = me.can.includes("work:edit");
  const [from, setFrom] = useState<string | undefined>(undefined);
  const [w, setW] = useState<Workload | null>(null);
  const [cards, setCards] = useState<ScreenCard[]>([]);
  const [error, setError] = useState("");
  const [pick, setPick] = useState<{ person: string; week: number } | null>(null);
  const [adding, setAdding] = useState(false);
  const [moved, setMoved] = useState<Moved | null>(null);
  const [undoing, setUndoing] = useState(false);

  const load = useCallback(async () => {
    try {
      const [data, c] = await Promise.all([workload.get(from), cardsApi.forScreen("workload").then((r) => r.cards, () => [] as ScreenCard[])]);
      setW(data); setCards(c); setError("");
    } catch (e) { setError(message(e)); }
  }, [from]);
  useEffect(() => { void load(); }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setError("");
    try { await fn(); await load(); } catch (e) { setError(message(e)); }
  }

  if (!w) return <>{error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>}</>;
  const chosen = pick ? w.people.find((p) => p.id === pick.person) : undefined;
  const cell = chosen && pick ? chosen.cells[pick.week] : undefined;
  const fixCard = cards.find((c) => c.kind === "overloaded" && c.fix);
  const weekIndex = (week: string) => w.weeks.indexOf(week);
  const pctOf = (personId: string, week: string) => {
    const i = weekIndex(week), c = i >= 0 ? w.people.find((p) => p.id === personId)?.cells[i] : undefined;
    return c?.percent ?? null;
  };

  async function move(m: Moved) {
    await work.update(m.itemId, { assigneeId: m.toId });
    setMoved(m);
    await load();
  }
  async function undo() {
    if (!moved) return;
    setUndoing(true); setError("");
    try { await work.update(moved.itemId, { assigneeId: moved.fromId }); setMoved(null); await load(); }
    catch (e) { setError(message(e)); }
    finally { setUndoing(false); }
  }
  const details = () => {
    if (!fixCard?.fix) return;
    const i = weekIndex(fixCard.fix.week);
    if (i >= 0) setPick({ person: fixCard.fix.personId, week: i });
    else { setFrom(fixCard.fix.week); }
    setTimeout(() => document.getElementById("load-details")?.scrollIntoView({ block: "nearest" }), 50);
  };
  const aside = (fixCard && !moved) || moved;

  return (
    <>
      <PageHead title="Workload" subtitle="Hours of assigned work against hours available, by week"
        actions={<>
          <PopMenu label={`Weeks shown: ${rangeLabel(w.weeks)}`} className="range-menu" align="down"
            button={<span className="range-button"><Icon name="calendar" size={16} />{rangeLabel(w.weeks)}</span>}>
            {(close) => <>
              <button type="button" role="menuitem" onClick={() => { close(); setFrom(shift(w.weeks[0]!, -28)); }}>Four weeks earlier</button>
              <button type="button" role="menuitem" onClick={() => { close(); setFrom(undefined); }}>From this week</button>
              <button type="button" role="menuitem" onClick={() => { close(); setFrom(shift(w.weeks[0]!, 28)); }}>Four weeks later</button>
            </>}
          </PopMenu>
          <button className="secondary icon-text" onClick={() => setAdding(true)}><Icon name="plus" size={16} />Add time off</button>
        </>} />
      {error && <p role="alert" className="error">{error}</p>}
      {adding && <TimeOffForm w={w} me={me} canManage={canManage} onDone={() => { setAdding(false); void load(); }} />}
      <div className={aside ? "workload-split" : "workload-split solo"}>
        <div className="main-stack">
          <Card className="load-card">
            <div className="load-legend">{(["under", "ok", "full", "over"] as const).map((b) => <span key={b}><span className={`swatch ${b}`} aria-hidden="true" />{BAND[b]}</span>)}</div>
            <div className="table-scroll load-scroll">
              <div className="load-grid" role="table" aria-label="Workload by person and week">
                <div role="row" className="load-row head">
                  <span role="columnheader"><span className="sr-only">Person</span></span>
                  {w.weeks.map((d) => <b key={d} role="columnheader">Week of {dayLabel(d)}</b>)}
                </div>
                {w.people.map((p) => (
                  <div role="row" key={p.id} className="load-row">
                    <div role="rowheader" className="load-person">
                      <Avatar name={p.name} seed={p.id} size={30} />
                      <div>
                        <div className="load-name">{p.name}</div>
                        <div className="load-line">{personLine(p)}</div>
                        {p.unscheduledItems > 0 && <div className="load-line">{p.unscheduledItems} undated item{p.unscheduledItems === 1 ? "" : "s"} ({hours(p.unscheduledHours)}h) not counted</div>}
                      </div>
                    </div>
                    {p.cells.map((c, i) => (
                      <span role="cell" key={c.weekStart}>
                        <button className={`load-cell ${c.band}${pick?.person === p.id && pick.week === i ? " picked" : ""}`}
                          aria-label={`${p.name}, week of ${dayLabel(c.weekStart)}: ${c.percent === null ? "off" : `${c.percent}%, ${hours(c.assignedHours)} of ${hours(c.capacityHours)} hours`}`}
                          onClick={() => setPick({ person: p.id, week: i })}>
                          {c.percent === null ? "Off" : <><b>{c.percent}%</b><small>{hours(c.assignedHours)} of {hours(c.capacityHours)}h</small></>}
                        </button>
                      </span>
                    ))}
                  </div>
                ))}
              </div>
            </div>
            <p className="phone-only muted small rm-hint">Swipe sideways to see all four weeks.</p>
            <p className="load-foot">Holiday time off is already taken out of capacity.</p>
          </Card>
          {chosen && cell && pick && (
            <div id="load-details">
              <Card title={`${chosen.name}, week of ${dayLabel(cell.weekStart)}`} actions={<button className="link" onClick={() => setPick(null)}>Close</button>}>
                {cell.items.length === 0 ? <p className="muted">No dated work this week.</p> : (
                  <div className="table-scroll"><table>
                    <thead><tr><th>Work</th><th>Hours this week</th>{canMove && <th>Give to</th>}</tr></thead>
                    <tbody>
                      {cell.items.map((i) => (
                        <tr key={i.id}>
                          <td><span className="muted">TD-{i.number}</span> {i.title}{i.project && <div className="muted small">{i.project}</div>}</td><td>{hours(i.hours)}</td>
                          {canMove && (
                            <td>
                              <select aria-label={`Give TD-${i.number} to`} value="" onChange={(e) => { if (e.target.value) void run(() => work.update(i.id, { assigneeId: e.target.value })); }}>
                                <option value="">Choose…</option>
                                {w.people.filter((o) => o.id !== chosen.id).map((o) => <option key={o.id} value={o.id}>{o.name} ({hours(free(o.cells[pick.week]!))}h free{o.skills.length ? `; ${o.skills.join(", ")}` : ""})</option>)}
                              </select>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table></div>
                )}
                {chosen.timeOff.length > 0 && (
                  <>
                    <h3>Time off</h3>
                    <ul className="plain">
                      {chosen.timeOff.map((t) => (
                        <li key={t.id}>{dayLabel(t.startsOn)}{t.endsOn !== t.startsOn ? ` to ${dayLabel(t.endsOn)}` : ""}{t.note ? ` · ${t.note}` : ""}
                          {(canManage || chosen.id === me.user.id) && <button className="link" style={{ marginLeft: ".5rem" }} onClick={() => run(() => workload.removeTimeOff(t.id))}>Remove</button>}</li>
                      ))}
                    </ul>
                  </>
                )}
              </Card>
            </div>
          )}
          <PeopleCard w={w} canManage={canManage} onSaved={() => void load()} />
        </div>
        {aside && (
          <div className="side-stack">
            {moved ? (
              <Card title={`Ways to fix ${dayLabel(moved.week)}`} className="ways-to-fix">
                <p className="moved-note" role="status">
                  Moved. TD-{moved.itemNumber} is with {moved.toName} now.
                  {(() => {
                    const a = pctOf(moved.toId, moved.week), b = pctOf(moved.fromId, moved.week);
                    return a !== null && b !== null ? ` ${moved.toName} is at ${a}% and ${moved.fromName} at ${b}% for the week of ${dayLabel(moved.week)}.` : "";
                  })()}
                </p>
                <div><button type="button" className="secondary small-btn icon-text" disabled={undoing} onClick={() => void undo()}><Icon name="undo" size={15} />Undo</button></div>
              </Card>
            ) : fixCard && (
              <WaysToFix key={fixCard.key} card={fixCard} canMove={canMove} onMove={move} onDetails={details}
                onDismissed={() => setCards((l) => l.filter((x) => x.key !== fixCard.key))} />
            )}
          </div>
        )}
      </div>
    </>
  );
}
