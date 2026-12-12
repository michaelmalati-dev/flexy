import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { leadsFromCsv, type LeadRow } from "./csv";
import { STAGE_ODDS } from "./crm-odds";
import { ApiError, customers as customerApi, deals, type Customer, type Deal, type DealEvent, type DealStage, type Me, type Pipeline } from "./api";
import { Suggestions } from "./Suggestions";
import { Avatar, Card, PageHead, Pill, StatCard } from "./kit";
import { Icon } from "./icons";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const money = (cents: number) => `$${(cents / 100).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
const day = (iso: string) => new Date(iso.length === 10 ? `${iso}T12:00:00` : iso).toLocaleDateString([], { month: "short", day: "numeric" });
const STAGES: { id: DealStage; label: string }[] = [
  { id: "lead", label: "Lead" }, { id: "demo", label: "Demo" }, { id: "trial", label: "Trial" }, { id: "proposal", label: "Proposal" }, { id: "won", label: "Won" },
];
const LABEL: Record<DealStage, string> = { lead: "Lead", demo: "Demo", trial: "Trial", proposal: "Proposal", won: "Won", lost: "Lost" };

function DealForm({ existing, team, onCancel, onSaved }: { existing: Deal | null; team: { id: string; name: string }[]; onCancel: () => void; onSaved: (d: Deal) => void }) {
  const [id] = useState(() => existing?.id ?? crypto.randomUUID());
  const [f, setF] = useState({
    company: existing?.company ?? "", contactName: existing?.contactName ?? "", contactEmail: existing?.contactEmail ?? "", source: existing?.source ?? "",
    industry: existing?.industry ?? "", users: existing?.users ? String(existing.users) : "", plan: existing?.plan ?? "",
    monthly: existing ? String(existing.monthlyCents / 100) : "", score: existing?.score != null ? String(existing.score) : "", scoreNote: existing?.scoreNote ?? "",
    ownerId: existing?.ownerId ?? "",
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
      score: f.score.trim() ? Number(f.score) : null, scoreNote: f.scoreNote.trim() || null, ownerId: f.ownerId || null,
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
      <label>Owner<select value={f.ownerId} onChange={set("ownerId")}>
        <option value="">Nobody yet</option>
        {team.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        {f.ownerId && !team.some((t) => t.id === f.ownerId) && <option value={f.ownerId}>{existing?.ownerName ?? "Someone no longer on the team"}</option>}
      </select></label>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary">{existing ? "Save" : "Add lead"}</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

const RADIO = { display: "flex", gap: ".5rem", alignItems: "center", justifyContent: "flex-start" } as const;

/** Winning a deal: link the customer it became, add it as a new customer, or neither. */
function WinPanel({ deal, me, note, onCancel, onWon }: { deal: Deal; me: Me; note: string; onCancel: () => void; onWon: () => void }) {
  const canAdd = me.can.includes("customers:edit");
  const [choice, setChoice] = useState<"new" | "existing" | "none">(canAdd ? "new" : "existing");
  const [list, setList] = useState<Customer[] | null>(null);
  const [pick, setPick] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { customerApi.list().then((c) => { setList(c); const same = c.find((x) => x.name.toLowerCase() === deal.company.toLowerCase()); if (same) { setChoice("existing"); setPick(same.id); } }, (e) => setError(message(e))); }, [deal.company]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    if (choice === "existing" && !pick) { setError("Pick the customer."); return; }
    try {
      await deals.move(deal.id, "won", note, choice === "new" ? { newCustomer: true } : choice === "existing" ? { customerId: pick } : {});
      onWon();
    } catch (err) { setError(message(err)); }
  }
  return (
    <form className="why" onSubmit={submit} style={{ display: "grid", gap: ".5rem" }}>
      <strong>Mark {deal.company} won</strong>
      {canAdd && <label style={RADIO}><input type="radio" style={{ width: "auto", margin: 0 }} checked={choice === "new"} onChange={() => setChoice("new")} /> Add {deal.company} as a new customer{deal.contactName ? `, with ${deal.contactName} as the contact` : ""}</label>}
      <label style={RADIO}><input type="radio" style={{ width: "auto", margin: 0 }} checked={choice === "existing"} onChange={() => setChoice("existing")} /> It's a customer we already have</label>
      {choice === "existing" && (
        <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Customer">
          <option value="">{list ? "Pick the customer" : "Loading…"}</option>
          {(list ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      )}
      <label style={RADIO}><input type="radio" style={{ width: "auto", margin: 0 }} checked={choice === "none"} onChange={() => setChoice("none")} /> Don't link a customer</label>
      {!canAdd && <p className="muted small">Only partners and owners add new customers.</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary">Mark won</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
      <p className="muted small">A won deal is final.</p>
    </form>
  );
}

function Detail({ id: dealId, me, onChanged, onEdit, onShown }: { id: string; me: Me; onChanged: () => void; onEdit: (d: Deal) => void; onShown?: () => void }) {
  const [data, setData] = useState<{ deal: Deal; events: DealEvent[] } | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [winning, setWinning] = useState(false);
  const load = useCallback(async () => { try { setData(await deals.get(dealId)); } catch (e) { setError(message(e)); } }, [dealId]);
  useEffect(() => { void load(); }, [load]);
  // Once, when the deal first shows: the screen brings it into view (R6-07).
  const shown = data !== null;
  useEffect(() => { if (shown) onShown?.(); }, [shown]);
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
      {d.stage === "won" && <p>{d.customerName ? <>Became the customer <strong>{d.customerName}</strong>.</> : <span className="muted">Won without a customer linked.</span>}</p>}
      {winning && <WinPanel deal={d} me={me} note={note} onCancel={() => setWinning(false)} onWon={() => { setWinning(false); void run(async () => undefined); }} />}
      {error && <p role="alert" className="error">{error}</p>}
      {canEdit && !winning && (
        <div className="why">
          <label>Note (needed to mark lost)<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
          <div className="row">
            <button className="secondary" onClick={() => run(() => deals.contact(d.id, note))}>Log contact</button>
            {STAGES.filter((s) => s.id !== d.stage && s.id !== "won").map((s) => <button key={s.id} className="secondary" onClick={() => run(() => deals.move(d.id, s.id, note))}>Move to {s.label.toLowerCase()}</button>)}
            <button className="secondary" onClick={() => setWinning(true)}>Mark won</button>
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

function Shell({ me, title, intro, children, p, error, load, open, setOpen, startNew = false, addLabel = "Add lead", extra }: {
  me: Me; title: string; intro: string; children: React.ReactNode; p: Pipeline | null; error: string; load: () => Promise<void>; open: string | null; setOpen: (id: string | null) => void; startNew?: boolean;
  /** The button that adds a deal: "Add deal" on Pipeline, "Add lead" on Leads (B4 slice 9). */
  addLabel?: string;
  /** Buttons beside it (Forecast, Import). */
  extra?: React.ReactNode;
}) {
  const [form, setForm] = useState<{ existing: Deal | null } | null>(startNew && me.can.includes("plan:edit") ? { existing: null } : null);
  // The panel opens under the board or the table: when its top is off screen (always so on a phone), it
  // scrolls into view, as Supplier edit and the invoice page do (QA round 6, R6-07).
  const detail = useRef<HTMLDivElement>(null);
  const bringIntoView = useCallback(() => {
    const el = detail.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    if (top >= 0 && top < window.innerHeight - 120) return;
    // Scrolled once the deal has loaded: a smooth scroll begun on "Loading…" stopped when the panel replaced it.
    const still = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "start" });
  }, []);
  return (
    <>
      <PageHead title={title} subtitle={intro} actions={<>
        {extra}
        {me.can.includes("plan:edit") && <button className="primary" onClick={() => setForm({ existing: null })}><Icon name="plus" size={16} />{addLabel}</button>}
      </>} />
      {error && <p role="alert" className="error">{error}</p>}
      {form && <DealForm existing={form.existing} team={p?.team ?? []} onCancel={() => setForm(null)} onSaved={(d) => { setForm(null); setOpen(d.id); void load(); }} />}
      {p === null ? <p className="muted">Loading…</p> : children}
      {open && !form && <div ref={detail} className="deal-detail"><Detail key={open} id={open} me={me} onChanged={() => void load()} onEdit={(d) => setForm({ existing: d })} onShown={bringIntoView} /></div>}
    </>
  );
}

const STAGE_DOT: Record<string, string> = { lead: "#94a3b8", demo: "#4f46e5", trial: "#7c3aed", proposal: "#d97706", won: "#16a34a" };

function DealCard({ d, onOpen }: { d: Deal; onOpen: (id: string) => void }) {
  return (
    <div className="deal-card">
      <div className="deal-top">
        <button className="link left deal-title" onClick={() => onOpen(d.id)}>{d.company}</button>
        <span className="deal-amount">{d.monthlyCents ? `${money(d.monthlyCents)}/mo` : "No price"}</span>
      </div>
      <div className="muted small">{[d.plan ? `${d.plan} plan` : null, d.users ? `${d.users} users` : null, d.source].filter(Boolean).join(" · ")}</div>
      <div className="deal-foot">
        <span className="muted small">{d.lastContactOn ? `Last contact ${day(d.lastContactOn)}` : "No contact yet"}</span>
        <span className="deal-pills">
          {d.odds !== null && <Pill tone="indigo" dot={false}>{d.odds}% likely</Pill>}
          {d.quietDays !== null && <Pill tone="amber" dot={false}>Quiet {d.quietDays} days</Pill>}
          {d.ownerName && <Avatar name={d.ownerName} size={20} />}
        </span>
      </div>
    </div>
  );
}

/** The Forecast button's card: each open stage's deals, monthly value, fixed odds (decision 18) and what they add up to. */
function ForecastCard({ p }: { p: Pipeline }) {
  const rows = STAGES.filter((s) => s.id !== "won").map((s) => {
    const col = p.deals.filter((d) => d.stage === s.id);
    const cents = col.reduce((t, d) => t + d.monthlyCents, 0);
    return { ...s, n: col.length, cents, odds: STAGE_ODDS[s.id as keyof typeof STAGE_ODDS], expected: (cents * STAGE_ODDS[s.id as keyof typeof STAGE_ODDS]) / 100 };
  });
  return (
    <Card title="Forecast" subtitle="Open deals by stage. Odds are fixed estimates for each stage, not promises.">
      <div className="table-scroll"><table>
        <thead><tr><th>Stage</th><th className="num">Deals</th><th className="num">Monthly</th><th className="num">Odds</th><th className="num">Expected</th></tr></thead>
        <tbody>
          {rows.map((r) => <tr key={r.id}><td>{r.label}</td><td className="num">{r.n}</td><td className="num">{money(r.cents)}</td><td className="num">{r.odds}%</td><td className="num">{money(Math.round(r.expected))}</td></tr>)}
          <tr><th>All open deals</th><th className="num">{p.forecast.openDeals}</th><th className="num">{money(p.forecast.monthlyCents)}</th><th className="num"></th><th className="num">{money(p.forecast.weightedCents)}</th></tr>
        </tbody>
      </table></div>
    </Card>
  );
}

export function PipelineScreen({ me, openFirst = null }: { me: Me; openFirst?: string | null }) {
  const { p, error, load } = useDeals();
  const [open, setOpen] = useState<string | null>(openFirst);
  const [showForecast, setShowForecast] = useState(false);
  const f = p?.forecast;
  const delta = f && f.avgDaysToClose !== null && f.avgDaysToClosePrev !== null ? f.avgDaysToClose - f.avgDaysToClosePrev : null;
  return (
    <Shell me={me} title="Pipeline" intro="New customers for Taper." p={p} error={error} load={load} open={open} setOpen={setOpen} addLabel="Add deal"
      extra={<button className="secondary" aria-pressed={showForecast} onClick={() => setShowForecast(!showForecast)}><Icon name="chart" size={16} /> Forecast</button>}>
      {p && f && (
        <>
          <div className="stat-grid">
            <StatCard label="Open deals" value={f.openDeals} spark={{ values: f.history.openDeals, label: "Open deals, last eight weeks" }} note={`${money(f.monthlyCents)} a month`} />
            <StatCard label="Expected new revenue" value={money(f.weightedCents)} spark={{ values: f.history.weightedCents, label: "Expected revenue, last eight weeks", colour: "#16A34A" }} note="Weighted by odds, per month" noteTone="indigo" />
            <StatCard label="Win rate" value={f.winRatePct === null ? "–" : `${f.winRatePct}%`} note={f.closedLast90 ? `Last 90 days, ${f.closedLast90} closed` : "Last 90 days"} />
            <StatCard label="Average time to close" value={f.avgDaysToClose === null ? "–" : `${f.avgDaysToClose} days`}
              note={delta === null ? "Won in the last 90 days" : delta === 0 ? "Same as the 90 days before" : `${delta < 0 ? "Down" : "Up"} ${Math.abs(delta)} ${Math.abs(delta) === 1 ? "day" : "days"}`}
              noteTone={delta === null || delta === 0 ? "gray" : delta < 0 ? "green" : "amber"} />
          </div>
          {showForecast && <ForecastCard p={p} />}
          <Suggestions screen="pipeline" onOpen={setOpen} />
          <div className="pipe-board">
            {STAGES.map((s) => {
              const col = p.deals.filter((d) => d.stage === s.id);
              return (
                <section key={s.id} className="pipe-col" aria-label={s.label}>
                  <h2><span className="pipe-dot" style={{ background: STAGE_DOT[s.id] }} aria-hidden="true" />{s.label}<span className="muted small pipe-count">{col.length} · {money(col.reduce((t, d) => t + d.monthlyCents, 0))}</span></h2>
                  {col.length === 0 && <p className="pipe-empty muted">Nothing here yet</p>}
                  {col.map((d) => <DealCard key={d.id} d={d} onOpen={setOpen} />)}
                </section>
              );
            })}
          </div>
          <p className="muted small">Odds are fixed estimates for each stage, not promises. A deal with no contact for 7 days shows as quiet.</p>
          <Closed deals={p.deals} onOpen={setOpen} />
        </>
      )}
    </Shell>
  );
}

/** Won and lost deals, newest first, with what became of each. */
function Closed({ deals: all, onOpen }: { deals: Deal[]; onOpen: (id: string) => void }) {
  const [show, setShow] = useState(false);
  const closed = all.filter((d) => d.stage === "won" || d.stage === "lost").sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  if (!closed.length) return null;
  const lost = closed.filter((d) => d.stage === "lost").length;
  return (
    <div style={{ marginTop: "1rem" }}>
      <button className="link" onClick={() => setShow(!show)}>{show ? "Hide" : "Show"} closed deals ({closed.length - lost} won, {lost} lost)</button>
      {show && (
        <div className="table-scroll"><table>
          <thead><tr><th>Company</th><th>Result</th><th>Closed</th><th style={{ textAlign: "right" }}>Monthly</th><th>Why or what</th></tr></thead>
          <tbody>{closed.map((d) => (
            <tr key={d.id} style={{ cursor: "pointer" }} onClick={() => onOpen(d.id)}>
              <td>{d.company}</td><td>{LABEL[d.stage]}</td><td>{d.closedAt ? day(d.closedAt) : ""}</td>
              <td style={{ textAlign: "right" }}>{money(d.monthlyCents)}</td>
              <td className="muted">{d.stage === "lost" ? d.lostReason : d.customerName ? `Customer: ${d.customerName}` : "No customer linked"}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

const FILTERS = [{ id: "all", label: "All" }, { id: "new", label: "New" }, { id: "hot", label: "Hot" }, { id: "unanswered", label: "Unanswered" }] as const;
type Filter = (typeof FILTERS)[number]["id"];

/** Reads a CSV of leads, shows what it found, and adds them in one go. */
function ImportLeads({ onDone, onCancel }: { onDone: (msg: string) => void; onCancel: () => void }) {
  const [importId] = useState(() => crypto.randomUUID());
  const [read, setRead] = useState<{ leads: LeadRow[]; used: string[]; problems: string[] } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const take = (text: string) => { setError(""); setRead(leadsFromCsv(text)); };
  async function go() {
    if (!read) return;
    setBusy(true); setError("");
    try {
      const r = await deals.importLeads(importId, read.leads);
      onDone(`Added ${r.added} ${r.added === 1 ? "lead" : "leads"}.${r.skipped.length ? ` Skipped ${r.skipped.length} already in the pipeline: ${r.skipped.slice(0, 5).map((x) => x.company).join(", ")}${r.skipped.length > 5 ? "…" : ""}.` : ""}`);
    } catch (e) { setError(message(e)); setBusy(false); }
  }
  return (
    <div className="panel" style={{ display: "grid", gap: ".6rem", margin: "1rem 0" }}>
      <h2 style={{ margin: 0 }}>Import leads</h2>
      <p className="muted small" style={{ margin: 0 }}>A CSV with a header row. Desk reads Company (needed), Contact, Email, Source, Industry, Users, Plan, Monthly price, Score, Why and Last contact. A company already in the pipeline is skipped. If any row is wrong, nothing is added.</p>
      <label>CSV file<input type="file" accept=".csv,text/csv" onChange={(e) => { const f = e.target.files?.[0]; if (f) f.text().then(take, () => setError("Couldn't read that file.")); }} /></label>
      <details><summary className="small">Or paste the rows</summary><textarea rows={5} placeholder={"Company,Contact,Email,Monthly price\nPrairie Bakery,Dana Whitt,dana@prairie.example,300"} onChange={(e) => take(e.target.value)} /></details>
      {read && (
        <>
          {read.problems.length > 0 && <p role="alert" className="error">{read.problems.slice(0, 5).join(" ")}</p>}
          {read.leads.length > 0 && <p className="small">Found <strong>{read.leads.length}</strong> {read.leads.length === 1 ? "lead" : "leads"}, reading {read.used.join(", ")}. First: {read.leads.slice(0, 3).map((l) => l.company || "(no company)").join(", ")}{read.leads.length > 3 ? "…" : ""}.</p>}
        </>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary" disabled={busy || !read || read.leads.length === 0 || read.problems.length > 0} onClick={() => void go()}>Import {read?.leads.length ?? ""} leads</button><button className="link" onClick={onCancel}>Cancel</button></div>
    </div>
  );
}

const scoreTone = (n: number | null) => (n === null ? "#cbd5e1" : n >= 70 ? "#16a34a" : n >= 40 ? "#d97706" : "#94a3b8");

export function LeadsScreen({ me, startNew = false }: { me: Me; startNew?: boolean }) {
  const { p, error, load } = useDeals();
  const [open, setOpen] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState("");
  const prospects = (p?.deals ?? []).filter((d) => d.stage !== "won" && d.stage !== "lost");
  const weekAgo = p ? new Date(Date.parse(p.today) - 7 * 86_400_000).toISOString() : "";
  const test: Record<Filter, (d: Deal) => boolean> = {
    all: () => true, new: (d) => d.createdAt >= weekAgo, hot: (d) => (d.score ?? 0) >= 70, unanswered: (d) => d.lastContactOn === null || d.quietDays !== null,
  };
  const shown = prospects.filter(test[filter]).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  const canEdit = me.can.includes("plan:edit");
  return (
    <Shell me={me} title="Leads" intro={p ? `${prospects.filter(test.new).length} new this week.` : ""} p={p} error={error} load={load} open={open} setOpen={setOpen} startNew={startNew}
      extra={canEdit && <button className="secondary" aria-pressed={importing} onClick={() => { setNotice(""); setImporting(!importing); }}><Icon name="download" size={16} /> Import</button>}>
      {importing && <ImportLeads key="import" onCancel={() => setImporting(false)} onDone={(m) => { setImporting(false); setNotice(m); void load(); }} />}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className="chips" role="tablist" aria-label="Show">
        {FILTERS.map((x) => <button key={x.id} role="tab" aria-selected={filter === x.id} className={filter === x.id ? "fchip on" : "fchip"} onClick={() => setFilter(x.id)}>{x.label} {prospects.filter(test[x.id]).length}</button>)}
      </div>
      {shown.length === 0 ? <p className="muted">No leads here.</p> : (
        <div className="table-scroll"><table className="leads-table">
          <thead><tr><th>Company</th><th>Contact</th><th>Source</th><th>Industry</th><th>Score</th><th>Last activity</th><th>Why this score</th><th aria-label="Actions"></th></tr></thead>
          <tbody>{shown.map((d) => (
            <tr key={d.id}>
              <td><button className="link left" onClick={() => setOpen(d.id)}><strong>{d.company}</strong></button><div className="muted small">{LABEL[d.stage]}{d.users ? ` · ${d.users} users` : ""}</div></td>
              <td>{d.contactName ?? "–"}</td><td>{d.source ?? "–"}</td><td>{d.industry ?? "–"}</td>
              <td>{d.score === null ? "–" : <span className="score"><span className="score-bar" aria-hidden="true"><span style={{ width: `${d.score}%`, background: scoreTone(d.score) }} /></span><strong>{d.score}</strong></span>}</td>
              <td>{d.lastContactOn ? day(d.lastContactOn) : "None"}</td><td className="muted small">{d.scoreNote ?? ""}</td>
              <td><button className="secondary" aria-label={`Contact ${d.company}`} onClick={() => setOpen(d.id)}>Contact</button></td>
            </tr>))}</tbody>
        </table></div>
      )}
      <p className="muted small">Scores are typed in by the team. Odds follow the stage: lead 20%, demo 40%, trial 50%, proposal 70%. A deal with no contact for 7 days shows as quiet.</p>
    </Shell>
  );
}
