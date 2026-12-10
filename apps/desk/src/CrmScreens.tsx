import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, deals, type Deal, type DealEvent, type DealStage, type Me, type Pipeline } from "./api";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const money = (cents: number) => `$${(cents / 100).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
const day = (iso: string) => new Date(iso.length === 10 ? `${iso}T12:00:00` : iso).toLocaleDateString([], { month: "short", day: "numeric" });
const STAGES: { id: DealStage; label: string }[] = [
  { id: "lead", label: "Lead" }, { id: "demo", label: "Demo" }, { id: "trial", label: "Trial" }, { id: "proposal", label: "Proposal" }, { id: "won", label: "Won" },
];
const LABEL: Record<DealStage, string> = { lead: "Lead", demo: "Demo", trial: "Trial", proposal: "Proposal", won: "Won", lost: "Lost" };

function DealForm({ existing, onCancel, onSaved }: { existing: Deal | null; onCancel: () => void; onSaved: (d: Deal) => void }) {
  const [id] = useState(() => existing?.id ?? crypto.randomUUID());
  const [f, setF] = useState({
    company: existing?.company ?? "", contactName: existing?.contactName ?? "", contactEmail: existing?.contactEmail ?? "", source: existing?.source ?? "",
    industry: existing?.industry ?? "", users: existing?.users ? String(existing.users) : "", plan: existing?.plan ?? "",
    monthly: existing ? String(existing.monthlyCents / 100) : "", score: existing?.score != null ? String(existing.score) : "", scoreNote: existing?.scoreNote ?? "",
  });
  const [error, setError] = useState("");
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    const dollars = f.monthly.trim() === "" ? 0 : Number(f.monthly);
    if (!Number.isFinite(dollars) || dollars < 0) { setError("The monthly price must be a number of dollars."); return; }
    const body = {
      company: f.company, contactName: f.contactName.trim() || null, contactEmail: f.contactEmail.trim() || null, source: f.source.trim() || null, industry: f.industry.trim() || null,
      users: f.users.trim() ? Number(f.users) : null, plan: f.plan.trim() || null, monthlyCents: Math.round(dollars * 100),
      score: f.score.trim() ? Number(f.score) : null, scoreNote: f.scoreNote.trim() || null, ownerId: existing?.ownerId ?? null,
    };
    try { onSaved(existing ? await deals.update(id, { ...body, expectedVersion: existing.version }) : await deals.create({ id, ...body })); } catch (err) { setError(message(err)); }
  }
  return (
    <form className="panel" onSubmit={submit} style={{ display: "grid", gap: ".6rem" }}>
      <h2 style={{ margin: 0 }}>{existing ? "Edit deal" : "Add a lead"}</h2>
      <label>Company<input required maxLength={200} value={f.company} onChange={set("company")} /></label>
      <div className="row"><label>Contact<input value={f.contactName} onChange={set("contactName")} /></label><label>Email<input type="email" value={f.contactEmail} onChange={set("contactEmail")} /></label></div>
      <div className="row"><label>Source<input value={f.source} placeholder="Referral, web form…" onChange={set("source")} /></label><label>Industry<input value={f.industry} onChange={set("industry")} /></label></div>
      <div className="row">
        <label>Plan<input value={f.plan} placeholder="Starter" onChange={set("plan")} /></label>
        <label>Users<input type="number" min="1" value={f.users} onChange={set("users")} style={{ width: "5rem" }} /></label>
        <label>Monthly price ($)<input type="number" min="0" step="1" value={f.monthly} onChange={set("monthly")} style={{ width: "7rem" }} /></label>
      </div>
      <div className="row"><label>Score (0-100)<input type="number" min="0" max="100" value={f.score} onChange={set("score")} style={{ width: "5rem" }} /></label>
        <label className="grow">Why this score<input maxLength={300} value={f.scoreNote} onChange={set("scoreNote")} /></label></div>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary">{existing ? "Save" : "Add lead"}</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function Detail({ id: dealId, me, onChanged, onEdit }: { id: string; me: Me; onChanged: () => void; onEdit: (d: Deal) => void }) {
  const [data, setData] = useState<{ deal: Deal; events: DealEvent[] } | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => { try { setData(await deals.get(dealId)); } catch (e) { setError(message(e)); } }, [dealId]);
  useEffect(() => { void load(); }, [load]);
  if (!data) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  const { deal: d, events } = data;
  const open = d.stage !== "won" && d.stage !== "lost";
  const canEdit = me.can.includes("plan:edit") && open;
  async function run(f: () => Promise<unknown>) { setError(""); try { await f(); setNote(""); await load(); onChanged(); } catch (e) { setError(message(e)); } }
  return (
    <div className="panel">
      <div className="row"><h2 style={{ margin: 0 }}>{d.company}</h2><span className="grow" /><span className="status">{LABEL[d.stage]}</span></div>
      <p className="muted small">{[d.contactName, d.contactEmail, d.source, d.industry].filter(Boolean).join(" · ") || "No contact details yet."}</p>
      <p>{[d.plan, d.users ? `${d.users} users` : null, d.monthlyCents ? `${money(d.monthlyCents)}/mo` : null, d.odds !== null ? `${d.odds}% likely (estimate)` : null].filter(Boolean).join(" · ")}</p>
      {d.score !== null && <p>Score <strong>{d.score}</strong>{d.scoreNote ? <span className="muted"> · {d.scoreNote}</span> : null}</p>}
      <p className="muted small">Last contact {d.lastContactOn ? day(d.lastContactOn) : "never"}{d.quietDays !== null ? ` · quiet for ${d.quietDays} days` : ""}{d.ownerName ? ` · owner ${d.ownerName}` : ""}</p>
      {d.lostReason && <p>Lost: {d.lostReason}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {canEdit && (
        <div className="why">
          <label>Note (needed to mark lost)<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
          <div className="row">
            <button className="secondary" onClick={() => run(() => deals.contact(d.id, note))}>Log contact</button>
            {STAGES.filter((s) => s.id !== d.stage).map((s) => <button key={s.id} className="secondary" onClick={() => run(() => deals.move(d.id, s.id, note))}>Move to {s.label.toLowerCase()}</button>)}
            <button className="secondary" onClick={() => run(() => deals.move(d.id, "lost", note))}>Mark lost</button>
            <button className="link" onClick={() => onEdit(d)}>Edit</button>
          </div>
          <p className="muted small">Won and lost deals are final.</p>
        </div>
      )}
      <h3>History</h3>
      <ul>{[...events].reverse().map((e, i) => (
        <li key={i}>{day(e.createdAt)} · {e.kind === "created" ? "Added as a lead" : e.kind === "contact" ? "In touch" : `${LABEL[e.fromStage!]} to ${LABEL[e.toStage!].toLowerCase()}`} <span className="muted">by {e.actorName}{e.note ? `: ${e.note}` : ""}</span></li>
      ))}</ul>
    </div>
  );
}

function useDeals() {
  const [p, setP] = useState<Pipeline | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => { try { setP(await deals.pipeline()); } catch (e) { setError(message(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  return { p, error, load };
}

function Shell({ me, title, intro, children, p, error, load, open, setOpen }: {
  me: Me; title: string; intro: string; children: React.ReactNode; p: Pipeline | null; error: string; load: () => Promise<void>; open: string | null; setOpen: (id: string | null) => void;
}) {
  const [form, setForm] = useState<{ existing: Deal | null } | null>(null);
  return (
    <>
      <div className="row"><h1 style={{ margin: 0 }}>{title}</h1><span className="grow" />
        {me.can.includes("plan:edit") && <button className="primary" onClick={() => setForm({ existing: null })}>Add lead</button>}</div>
      <p className="muted">{intro}</p>
      {error && <p role="alert" className="error">{error}</p>}
      {form && <DealForm existing={form.existing} onCancel={() => setForm(null)} onSaved={(d) => { setForm(null); setOpen(d.id); void load(); }} />}
      {p === null ? <p className="muted">Loading…</p> : children}
      {open && !form && <Detail key={open} id={open} me={me} onChanged={() => void load()} onEdit={(d) => setForm({ existing: d })} />}
    </>
  );
}

export function PipelineScreen({ me }: { me: Me }) {
  const { p, error, load } = useDeals();
  const [open, setOpen] = useState<string | null>(null);
  const f = p?.forecast;
  return (
    <Shell me={me} title="Pipeline" intro="New customers for Taper. Odds are fixed estimates for each stage, not promises." p={p} error={error} load={load} open={open} setOpen={setOpen}>
      {p && f && (
        <>
          <div className="row" style={{ gap: "1rem", flexWrap: "wrap" }}>
            <div className="panel"><div className="muted small">Open deals</div><strong>{f.openDeals}</strong><div className="muted small">{money(f.monthlyCents)} a month</div></div>
            <div className="panel"><div className="muted small">Expected new revenue</div><strong>{money(f.weightedCents)}</strong><div className="muted small">Weighted by odds, per month</div></div>
            <div className="panel"><div className="muted small">Win rate</div><strong>{f.winRatePct === null ? "–" : `${f.winRatePct}%`}</strong><div className="muted small">{f.closedLast90} closed in the last 90 days</div></div>
            <div className="panel"><div className="muted small">Average time to close</div><strong>{f.avgDaysToClose === null ? "–" : `${f.avgDaysToClose} days`}</strong><div className="muted small">Won in the last 90 days</div></div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(5, minmax(10rem, 1fr))", gap: ".75rem", overflowX: "auto" }}>
            {STAGES.map((s) => {
              const col = p.deals.filter((d) => d.stage === s.id);
              return (
                <div key={s.id} className="panel" style={{ minWidth: "10rem" }}>
                  <h3 style={{ marginTop: 0 }}>{s.label} <span className="muted small">{col.length} · {money(col.reduce((t, d) => t + d.monthlyCents, 0))}</span></h3>
                  {col.length === 0 && <p className="muted small">Nothing here yet</p>}
                  {col.map((d) => (
                    <div key={d.id} style={{ marginBottom: ".6rem" }}>
                      <button className="link left" onClick={() => setOpen(d.id)}><strong>{d.company}</strong></button>
                      <div className="small">{d.monthlyCents ? `${money(d.monthlyCents)}/mo` : "No price"}{d.odds !== null ? ` · ${d.odds}% likely` : ""}</div>
                      <div className="muted small">{[d.plan, d.users ? `${d.users} users` : null, d.source].filter(Boolean).join(" · ")}</div>
                      <div className="muted small">{d.lastContactOn ? `Last contact ${day(d.lastContactOn)}` : "No contact yet"}{d.quietDays !== null && <span className="badge note"> Quiet {d.quietDays} days</span>}</div>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
          {p.deals.some((d) => d.stage === "lost") && <p className="muted small">{p.deals.filter((d) => d.stage === "lost").length} lost deals are not shown.</p>}
        </>
      )}
    </Shell>
  );
}

const FILTERS = [{ id: "all", label: "All" }, { id: "new", label: "New" }, { id: "hot", label: "Hot" }, { id: "unanswered", label: "Unanswered" }] as const;
type Filter = (typeof FILTERS)[number]["id"];

export function LeadsScreen({ me }: { me: Me }) {
  const { p, error, load } = useDeals();
  const [open, setOpen] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const prospects = (p?.deals ?? []).filter((d) => d.stage !== "won" && d.stage !== "lost");
  const weekAgo = p ? new Date(Date.parse(p.today) - 7 * 86_400_000).toISOString() : "";
  const test: Record<Filter, (d: Deal) => boolean> = {
    all: () => true, new: (d) => d.createdAt >= weekAgo, hot: (d) => (d.score ?? 0) >= 70, unanswered: (d) => d.lastContactOn === null || d.quietDays !== null,
  };
  const shown = prospects.filter(test[filter]).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  return (
    <Shell me={me} title="Leads" intro="Prospects not yet won or lost. Scores are typed in by the team; hot is 70 or more, unanswered is no contact for a week." p={p} error={error} load={load} open={open} setOpen={setOpen}>
      <div className="tabs" role="tablist">
        {FILTERS.map((x) => <button key={x.id} role="tab" aria-selected={filter === x.id} className={filter === x.id ? "tab on" : "tab"} onClick={() => setFilter(x.id)}>{x.label} {prospects.filter(test[x.id]).length}</button>)}
      </div>
      {shown.length === 0 ? <p className="muted">No leads here.</p> : (
        <table>
          <thead><tr><th>Company</th><th>Contact</th><th>Source</th><th>Industry</th><th>Score</th><th>Last activity</th><th>Why this score</th></tr></thead>
          <tbody>{shown.map((d) => (
            <tr key={d.id}>
              <td><button className="link left" onClick={() => setOpen(d.id)}>{d.company}</button><div className="muted small">{LABEL[d.stage]}{d.users ? ` · ${d.users} users` : ""}</div></td>
              <td>{d.contactName ?? "–"}</td><td>{d.source ?? "–"}</td><td>{d.industry ?? "–"}</td>
              <td><strong>{d.score ?? "–"}</strong></td><td>{d.lastContactOn ? day(d.lastContactOn) : "None"}</td><td className="muted small">{d.scoreNote ?? ""}</td>
            </tr>))}</tbody>
        </table>
      )}
    </Shell>
  );
}
