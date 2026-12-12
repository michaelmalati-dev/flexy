// Weekly update (B4 slice 12) as the canvas draws it: this week's update in a
// card on the left, drafted from live data until someone saves it (decision
// 15), with "Send this update" and the week's numbers on the right. Sending
// publishes it: it becomes final and the team gets one email through the
// outbox (decision 35). No scheduled send, tone or undo (decisions 15 and 40).

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiError, updates, type Me, type UpdateContent, type UpdateDraft, type UpdateHealth, type UpdateStats, type WeeklyUpdate } from "./api";
import { useGo } from "./go";
import { Icon } from "./icons";
import { Card, PageHead, Pill, type Tone } from "./kit";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const HEALTH: Record<UpdateHealth, string> = { on_track: "On track", at_risk: "At risk", late: "Late" };
const TONE: Record<UpdateHealth, Tone> = { on_track: "green", at_risk: "amber", late: "red" };
const day = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
const when = (iso: string) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the main card shows: a saved update, or this week's draft from live data that nobody has saved yet. */
type Shown = { kind: "saved"; u: WeeklyUpdate } | { kind: "fresh"; d: UpdateDraft };
const contentOf = (s: Shown): UpdateContent => (s.kind === "saved" ? s.u : s.d.content);
const weekOf = (s: Shown) => (s.kind === "saved" ? s.u.weekStart : s.d.weekStart);

function Section({ title, items, after }: { title: string; items: string[]; after?: (i: number) => ReactNode }) {
  if (items.length === 0) return null;
  return (
    <section className="upd-section">
      <h3>{title}</h3>
      <ul className="chev-list">{items.map((x, i) => <li key={i}><Icon name="chevronRight" size={14} /><span>{x}{after?.(i)}</span></li>)}</ul>
    </section>
  );
}

function Body({ c }: { c: UpdateContent }) {
  const go = useGo();
  return (
    <>
      <p className="upd-summary">{c.summary}</p>
      <Section title="Done this week" items={c.done} />
      <Section title="Next week" items={c.next} />
      <Section title="Risks" items={c.risks} after={(i) => (i === 0 && go ? <> <button type="button" className="link inline" onClick={() => go("workload")}>Fix on Workload</button>.</> : null)} />
      <Section title="Decisions we need" items={c.decisions} after={() => (go ? <> <button type="button" className="link inline" onClick={() => go("ideas")}>Decide</button>.</> : null)} />
    </>
  );
}

const toText = (a: string[]) => a.join("\n");
const toLines = (t: string) => t.split("\n").map((x) => x.trim()).filter(Boolean);

function Editor({ start, onChange }: { start: UpdateContent; onChange: (c: UpdateContent) => void }) {
  const [health, setHealth] = useState<UpdateHealth>(start.health);
  const [summary, setSummary] = useState(start.summary);
  const [done, setDone] = useState(toText(start.done));
  const [next, setNext] = useState(toText(start.next));
  const [risks, setRisks] = useState(toText(start.risks));
  const [decisions, setDecisions] = useState(toText(start.decisions));
  useEffect(() => {
    onChange({ health, summary, done: toLines(done), next: toLines(next), risks: toLines(risks), decisions: toLines(decisions) });
  }, [health, summary, done, next, risks, decisions, onChange]);
  return (
    <div className="upd-editor">
      <label>Overall
        <select value={health} onChange={(e) => setHealth(e.target.value as UpdateHealth)}>
          {(Object.keys(HEALTH) as UpdateHealth[]).map((h) => <option key={h} value={h}>{HEALTH[h]}</option>)}
        </select>
      </label>
      <label>Summary<textarea required rows={3} maxLength={2000} value={summary} onChange={(e) => setSummary(e.target.value)} /></label>
      <label>Done this week (one per line)<textarea rows={4} value={done} onChange={(e) => setDone(e.target.value)} /></label>
      <label>Next week<textarea rows={3} value={next} onChange={(e) => setNext(e.target.value)} /></label>
      <label>Risks<textarea rows={3} value={risks} onChange={(e) => setRisks(e.target.value)} /></label>
      <label>Decisions we need<textarea rows={2} value={decisions} onChange={(e) => setDecisions(e.target.value)} /></label>
    </div>
  );
}

export function UpdatesScreen({ me, openFirst = null }: { me: Me; openFirst?: string | null }) {
  const canEdit = me.can.includes("plan:edit");
  const canPublish = me.can.includes("updates:publish");
  const [list, setList] = useState<WeeklyUpdate[] | null>(null);
  const [recipients, setRecipients] = useState(0);
  const [fresh, setFresh] = useState<UpdateDraft | null>(null);
  const [open, setOpen] = useState<string | null>(openFirst);
  const [stats, setStats] = useState<UpdateStats | null>(null);
  const [editing, setEditing] = useState<UpdateContent | null>(null);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    try {
      const [l, d] = await Promise.all([updates.listAll(), canEdit ? updates.draft().catch(() => null) : Promise.resolve(null)]);
      setList(l.updates); setRecipients(l.recipients);
      // This week's draft from live data shows only until someone saves this week's update.
      setFresh(d && !d.existingId ? d : null);
      setOpen((o) => (o === "fresh" && d && !d.existingId) || (o && l.updates.some((u) => u.id === o)) ? o
        : d && !d.existingId ? "fresh" : d?.existingId ?? l.updates[0]?.id ?? null);
    } catch (e) { setError(message(e)); setList([]); }
  }, [canEdit]);
  useEffect(() => { void load(); }, [load]);

  const shown: Shown | null = open === "fresh" && fresh ? { kind: "fresh", d: fresh }
    : (() => { const u = list?.find((x) => x.id === open); return u ? { kind: "saved" as const, u } : null; })();
  const week = shown ? weekOf(shown) : null;
  useEffect(() => {
    if (!week) { setStats(null); return; }
    let live = true;
    updates.stats(week).then((s) => { if (live) setStats(s); }, () => { if (live) setStats(null); });
    return () => { live = false; };
  }, [week]);

  if (list === null) return <p className="muted">Loading…</p>;
  const isDraft = shown !== null && (shown.kind === "fresh" || shown.u.status === "draft");
  const isCurrentWeek = fresh ? week === fresh.weekStart : shown?.kind === "saved" && list[0]?.id === shown.u.id && shown.u.status === "draft";

  /** Saves what is shown (the edits, or this week's draft as drafted) and returns the saved update. */
  async function save(content: UpdateContent): Promise<WeeklyUpdate> {
    if (!shown) throw new Error("Nothing to save.");
    if (shown.kind === "fresh") return updates.save({ id: crypto.randomUUID(), weekStart: shown.d.weekStart, ...content });
    return updates.save({ id: shown.u.id, weekStart: shown.u.weekStart, ...content, expectedVersion: shown.u.version });
  }
  async function saveEdits() {
    if (!editing) return;
    setBusy(true); setError(""); setNotice("");
    try { const u = await save(editing); setEditing(null); setPreview(false); setOpen(u.id); setNotice("Draft saved."); await load(); }
    catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  async function send() {
    if (!shown) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const saved = shown.kind === "fresh" || editing ? await save(editing ?? contentOf(shown)) : shown.u;
      const u = await updates.publish(saved.id);
      setEditing(null); setPreview(false); setOpen(u.id);
      setNotice(`Sent. ${recipients === 1 ? "1 person" : `${recipients} people`} on the team get one email.`);
      await load();
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  const teamWord = recipients === 1 ? "1 person" : `${recipients} people`;

  return (
    <>
      <PageHead title="Weekly update" subtitle="Written for partners from live data. Edit anything before it goes."
        actions={editing && <button type="button" className="secondary" aria-pressed={preview} onClick={() => setPreview(!preview)}>{preview ? "Back to editing" : "Preview"}</button>} />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {!shown ? <p className="muted">No updates yet.</p> : (
        <div className="split-main updates-split">
          <div className="main-stack">
            <section className="kit-card upd-card" aria-labelledby="upd-title">
              <div className="upd-head">
                <div>
                  <h2 id="upd-title">Update for the week of {day(weekOf(shown))}</h2>
                  <p className="kit-sub">
                    {shown.kind === "fresh" ? `Drafted by Taper from ${plural(shown.d.stats.tasksFinished, "task")}, ${plural(shown.d.stats.newTickets, "ticket")} and the schedule`
                      : shown.u.status === "published" ? `Published by ${shown.u.publishedByName ?? "?"} on ${when(shown.u.publishedAt!)}`
                      : `Draft by ${shown.u.createdByName}, saved ${when(shown.u.updatedAt)}`}
                  </p>
                </div>
                <div className="upd-head-right">
                  <Pill tone={TONE[(editing ?? contentOf(shown)).health]}>{HEALTH[(editing ?? contentOf(shown)).health]}</Pill>
                  {isDraft && canEdit && !editing && <button type="button" className="secondary small-btn" onClick={() => { setEditing(contentOf(shown)); setPreview(false); }}>Edit</button>}
                </div>
              </div>
              {editing && !preview ? <Editor start={editing} onChange={setEditing} /> : <Body c={editing ?? contentOf(shown)} />}
              {editing && (
                <div className="row">
                  <button type="button" className="primary" disabled={busy || editing.summary.trim() === ""} onClick={() => void saveEdits()}>Save draft</button>
                  <button type="button" className="link" onClick={() => { setEditing(null); setPreview(false); }}>Cancel</button>
                </div>
              )}
            </section>
          </div>
          <div className="side-stack">
            <Card title="Send this update">
              <dl className="facts">
                <dt>To</dt><dd>The team, {teamWord}</dd>
                <dt>When</dt><dd>{shown.kind === "saved" && shown.u.status === "published" ? when(shown.u.publishedAt!) : "Within 5 minutes of sending"}</dd>
              </dl>
              {isDraft && canPublish && (
                <div><button type="button" className="primary icon-text" disabled={busy || (editing !== null && editing.summary.trim() === "")} onClick={() => void send()}>
                  <Icon name="mail" size={16} />{busy ? "Sending…" : "Send now"}</button></div>
              )}
              <p className="muted small upd-send-note">
                {!isDraft ? `Sent to the team by ${shown.kind === "saved" ? shown.u.publishedByName ?? "?" : "?"}. A sent update is final, and replies to the email are not read.`
                  : canPublish ? "Sending publishes it: it becomes final and each person gets one email."
                  : "A partner or owner sends it. Until then it is a draft."}
              </p>
            </Card>
            {stats && (
              <Card title={isCurrentWeek ? "Since Monday" : `In the week of ${day(weekOf(shown))}`}>
                <dl className="facts lined">
                  <dt>Tasks finished</dt><dd>{stats.tasksFinished}</dd>
                  <dt>New tickets</dt><dd>{stats.newTickets}</dd>
                  {stats.forecast && <><dt>{stats.forecast.projectName} forecast</dt><dd>{day(stats.forecast.forecastOn)}</dd></>}
                  <dt>Hours logged</dt><dd>{stats.hoursLogged}</dd>
                </dl>
              </Card>
            )}
            <Card title="All updates" className="all-updates">
              <ul className="plain">
                {fresh && (
                  <li><button className={open === "fresh" ? "link left" : "link left muted"} onClick={() => { setOpen("fresh"); setEditing(null); setNotice(""); }}>
                    Week of {day(fresh.weekStart)}</button> <Pill tone="gray" dot={false}>Not saved yet</Pill></li>
                )}
                {list.map((u) => (
                  <li key={u.id}><button className={u.id === open ? "link left" : "link left muted"} onClick={() => { setOpen(u.id); setEditing(null); setNotice(""); }}>
                    Week of {day(u.weekStart)}</button> <Pill tone={TONE[u.health]}>{HEALTH[u.health]}</Pill> {u.status === "draft" && <Pill tone="gray" dot={false}>Draft</Pill>}</li>
                ))}
              </ul>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
