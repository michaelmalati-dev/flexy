// Customers and a customer's page (B4 slice 4), from the canvas artboards
// "Customers" and "Customer". Plan, health, tickets and money are worked out on
// read (packages/desk/src/customer-board.ts). What the canvas doesn't draw but
// the build needs (edit, archive, terms, contacts and addresses) stays below
// the canvas's content (decision 46).

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ApiError, customers, type CustomerBoard, type CustomerBoardRow, type CustomerDetail, type CustomerFields, type CustomerHealth, type CustomerPlan, type Me } from "./api";
import { PortalLoginsCard } from "./AccessScreen";
import { parseRate, rateText, wholeMoney } from "./clientRate";
import { download } from "./csv";
import { useGo } from "./go";
import { clockOf, helpKey, statusOf } from "./HelpTickets";
import { Icon } from "./icons";
import { Avatar, Card, PageHead, Pill, Sparkline, StatCard, type Tone } from "./kit";
import { Suggestions } from "./Suggestions";
import { NewTicket } from "./TicketsScreen";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const CONTACT_ROLES = ["primary", "billing", "purchasing", "sales", "shipping", "accounting"];

interface Draft {
  name: string; email: string; taxId: string; terms: string; planName: string; planMonthly: string;
  contacts: { id?: string; name: string; email: string; phone: string; roles: string[] }[];
  lines: [string, string]; city: string; region: string; postalCode: string; country: string;
  ship: { lines: [string, string]; city: string; region: string; postalCode: string; country: string };
}
const emptyShip = (): Draft["ship"] => ({ lines: ["", ""], city: "", region: "", postalCode: "", country: "US" });
const emptyDraft = (): Draft => ({ name: "", email: "", taxId: "", terms: "30", planName: "", planMonthly: "", contacts: [], lines: ["", ""], city: "", region: "", postalCode: "", country: "US", ship: emptyShip() });
function draftOf(c: CustomerDetail): Draft {
  const b = c.addresses.find((a) => a.kind === "billing");
  const sh = c.addresses.find((a) => a.kind === "shipping" && a.isDefault) ?? c.addresses.find((a) => a.kind === "shipping");
  return {
    ship: sh ? { lines: [sh.lines[0] ?? "", sh.lines[1] ?? ""], city: sh.city ?? "", region: sh.region ?? "", postalCode: sh.postalCode ?? "", country: sh.country } : emptyShip(),
    name: c.name, email: c.email ?? "", taxId: c.taxId ?? "", terms: String(c.termsDays),
    planName: c.plan?.name ?? "", planMonthly: c.plan ? String(c.plan.monthlyCents / 100) : "",
    contacts: c.contactList.map((p) => ({ id: p.id, name: p.name, email: p.email ?? "", phone: p.phone ?? "", roles: p.roles })),
    lines: [b?.lines[0] ?? "", b?.lines[1] ?? ""], city: b?.city ?? "", region: b?.region ?? "", postalCode: b?.postalCode ?? "", country: b?.country ?? "US",
  };
}
/** The plan as typed: a name and dollars a month, or none. A string is what's wrong with it. */
export function planOf(d: { planName: string; planMonthly: string }): { name: string | null; monthlyCents: number } | string {
  const name = d.planName.replace(/\s+/g, " ").trim();
  if (!name) return d.planMonthly.trim() ? "Give the plan a name, or leave the monthly amount empty." : { name: null, monthlyCents: 0 };
  if (name.length > 60) return "A plan's name can be at most 60 characters.";
  const t = d.planMonthly.trim().replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(t)) return "A plan costs dollars a month, like 750 or 299.99.";
  const cents = Math.round(Number(t) * 100);
  return cents <= 100_000_000 ? { name, monthlyCents: cents } : "A plan costs at most $1,000,000 a month.";
}
const samePlan = (p: CustomerPlan | null, q: { name: string | null; monthlyCents: number }) => (p?.name ?? null) === q.name && (p?.monthlyCents ?? 0) === q.monthlyCents;

function fieldsOf(d: Draft): CustomerFields | string {
  const terms = Number(d.terms);
  if (!d.name.trim()) return "A customer needs a name.";
  if (d.terms.trim() === "" || !Number.isInteger(terms) || terms < 0 || terms > 3650) return "Payment terms are a whole number of days, 0 to 3,650.";
  if (d.contacts.some((c) => !c.name.trim())) return "Every contact needs a name.";
  const lines = d.lines.map((l) => l.trim()).filter(Boolean);
  const hasAddress = lines.length > 0 || d.city.trim() !== "" || d.postalCode.trim() !== "";
  if (hasAddress && lines.length === 0) return "A billing address needs at least one street line.";
  const shipLines = d.ship.lines.map((l) => l.trim()).filter(Boolean);
  const hasShip = shipLines.length > 0 || d.ship.city.trim() !== "" || d.ship.postalCode.trim() !== "";
  if (hasShip && shipLines.length === 0) return "A shipping address needs at least one street line.";
  return {
    shippingAddress: hasShip ? { lines: shipLines, city: d.ship.city.trim() || null, region: d.ship.region.trim() || null, postalCode: d.ship.postalCode.trim() || null, country: d.ship.country.trim() || "US" } : null,
    name: d.name.trim(), email: d.email.trim() || null, taxId: d.taxId.trim() || null, termsDays: terms,
    contacts: d.contacts.map((c) => ({ ...(c.id ? { id: c.id } : {}), name: c.name.trim(), email: c.email.trim() || null, phone: c.phone.trim() || null, roles: c.roles })),
    billingAddress: hasAddress ? { lines, city: d.city.trim() || null, region: d.region.trim() || null, postalCode: d.postalCode.trim() || null, country: d.country.trim() || "US" } : null,
  };
}

/** One form for adding and editing a customer: company, terms, contacts, the billing address and a shipping address. */
function CustomerForm({ initial, submitLabel, onSubmit, onCancel }: { initial: Draft; submitLabel: string; onSubmit: (f: CustomerFields, plan: { name: string | null; monthlyCents: number }) => Promise<void>; onCancel: () => void }) {
  const [d, setD] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const setContact = (i: number, p: Partial<Draft["contacts"][number]>) => setD((x) => ({ ...x, contacts: x.contacts.map((c, j) => (j === i ? { ...c, ...p } : c)) }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    const f = fieldsOf(d);
    if (typeof f === "string") { setError(f); return; }
    const plan = planOf(d);
    if (typeof plan === "string") { setError(plan); return; }
    setBusy(true);
    try { await onSubmit(f, plan); } catch (err) { setError(message(err)); setBusy(false); }
  }

  return (
    <form className="stack panel" onSubmit={submit}>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="inline-form" style={{ border: 0, padding: 0 }}>
        <label>Company name<input value={d.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} required /></label>
        <label>Billing email<input type="email" value={d.email} onChange={(e) => set({ email: e.target.value })} /></label>
        <label>Tax ID<input value={d.taxId} maxLength={50} onChange={(e) => set({ taxId: e.target.value })} /></label>
        <label>Payment terms (days)<input inputMode="numeric" value={d.terms} onChange={(e) => set({ terms: e.target.value })} /></label>
        <label>Plan<input value={d.planName} maxLength={60} placeholder="Growth" onChange={(e) => set({ planName: e.target.value })} /></label>
        <label>Plan, a month<input inputMode="decimal" value={d.planMonthly} placeholder="750" onChange={(e) => set({ planMonthly: e.target.value })} /></label>
      </div>
      <h2>Contacts</h2>
      {d.contacts.map((c, i) => (
        <div key={c.id ?? `new-${i}`} className="inline-form" style={{ border: "1px solid var(--line)" }}>
          <label>Name<input value={c.name} onChange={(e) => setContact(i, { name: e.target.value })} /></label>
          <label>Email<input type="email" value={c.email} onChange={(e) => setContact(i, { email: e.target.value })} /></label>
          <label>Phone<input value={c.phone} onChange={(e) => setContact(i, { phone: e.target.value })} /></label>
          <fieldset className="roles"><legend className="muted">For</legend>
            {CONTACT_ROLES.map((r) => (
              <label key={r} className="check"><input type="checkbox" checked={c.roles.includes(r)}
                onChange={(e) => setContact(i, { roles: e.target.checked ? [...c.roles, r] : c.roles.filter((x) => x !== r) })} />{r}</label>
            ))}
          </fieldset>
          <button type="button" className="link" onClick={() => setD((x) => ({ ...x, contacts: x.contacts.filter((_, j) => j !== i) }))}>Remove contact</button>
        </div>
      ))}
      <p><button type="button" className="link" onClick={() => setD((x) => ({ ...x, contacts: [...x.contacts, { name: "", email: "", phone: "", roles: x.contacts.length === 0 ? ["primary", "billing"] : [] }] }))}>+ Add a contact</button></p>
      <h2>Billing address</h2>
      <div className="inline-form" style={{ border: 0, padding: 0 }}>
        <label>Street<input value={d.lines[0]} onChange={(e) => set({ lines: [e.target.value, d.lines[1]] })} /></label>
        <label>Street line 2<input value={d.lines[1]} onChange={(e) => set({ lines: [d.lines[0], e.target.value] })} /></label>
        <label>City<input value={d.city} onChange={(e) => set({ city: e.target.value })} /></label>
        <label>State or region<input value={d.region} onChange={(e) => set({ region: e.target.value })} /></label>
        <label>Postal code<input value={d.postalCode} onChange={(e) => set({ postalCode: e.target.value })} /></label>
        <label>Country (2 letters)<input value={d.country} maxLength={2} onChange={(e) => set({ country: e.target.value })} /></label>
      </div>
      <h2>Shipping address <span className="muted small">(if different)</span></h2>
      <div className="inline-form" style={{ border: 0, padding: 0 }}>
        <label>Street<input value={d.ship.lines[0]} onChange={(e) => set({ ship: { ...d.ship, lines: [e.target.value, d.ship.lines[1]] } })} /></label>
        <label>Street line 2<input value={d.ship.lines[1]} onChange={(e) => set({ ship: { ...d.ship, lines: [d.ship.lines[0], e.target.value] } })} /></label>
        <label>City<input value={d.ship.city} onChange={(e) => set({ ship: { ...d.ship, city: e.target.value } })} /></label>
        <label>State or region<input value={d.ship.region} onChange={(e) => set({ ship: { ...d.ship, region: e.target.value } })} /></label>
        <label>Postal code<input value={d.ship.postalCode} onChange={(e) => set({ ship: { ...d.ship, postalCode: e.target.value } })} /></label>
        <label>Country (2 letters)<input value={d.ship.country} maxLength={2} onChange={(e) => set({ ship: { ...d.ship, country: e.target.value } })} /></label>
      </div>
      <div className="row">
        <button className="primary" disabled={busy}>{submitLabel}</button>
        <button type="button" className="link" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

const HEALTH: Record<CustomerHealth, { label: string; tone: Tone }> = { good: { label: "Good", tone: "green" }, watch: { label: "Watch", tone: "amber" }, at_risk: { label: "At risk", tone: "red" } };
const FILTERS: { id: "all" | CustomerHealth; label: string }[] = [{ id: "all", label: "All" }, { id: "good", label: "Good" }, { id: "watch", label: "Watch" }, { id: "at_risk", label: "At risk" }];
const SPARK: Record<CustomerHealth, string> = { good: "#16A34A", watch: "#D97706", at_risk: "#DC2626" };
/** "Growth, $750 a month". */
export const planText = (p: CustomerPlan) => `${p.name}, ${wholeMoney(p.monthlyCents)} a month`;
/** "Mar 2026". */
const monthYear = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
/** "March", or "March 2025" when it isn't this year. */
const sinceText = (day: string, today: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC", ...(day.slice(0, 4) !== today.slice(0, 4) ? { year: "numeric" } : {}) });
const shortDay = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const plural = (n: number, w: string) => `${n} ${n === 1 ? w : `${w}s`}`;

export function CustomersScreen({ me, startNew = false, openFirst = null }: { me: Me; startNew?: boolean; openFirst?: string | null }) {
  const [board, setBoard] = useState<CustomerBoard | null>(null);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(openFirst);
  const [filter, setFilter] = useState<"all" | CustomerHealth>("all");
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(startNew && me.can.includes("customers:edit"));
  // One id per form opening, so a retried submit adds one customer, not two.
  const [newId, setNewId] = useState(() => crypto.randomUUID());
  const canEdit = me.can.includes("customers:edit");

  const load = () => { customers.board().then(setBoard).catch((e) => setError(message(e))); };
  useEffect(load, []);

  if (adding) {
    return (
      <>
        <PageHead crumb={<button className="link" onClick={() => setAdding(false)}>Customers</button>} title="New customer" />
        <CustomerForm initial={emptyDraft()} submitLabel="Add customer" onCancel={() => setAdding(false)}
          onSubmit={async (f, plan) => {
            const c = await customers.create(newId, f);
            if (plan.name) await customers.setPlan(c.id, crypto.randomUUID(), plan.name, plan.monthlyCents);
            setAdding(false); setNewId(crypto.randomUUID()); load(); setOpenId(c.id);
          }} />
      </>
    );
  }
  if (openId) return <CustomerPage me={me} id={openId} onBack={() => { setOpenId(null); load(); }} />;

  const rows = board?.rows ?? [];
  const q = search.trim().toLowerCase();
  const shown = rows.filter((c) => (filter === "all" || c.health === filter) && (!q || c.name.toLowerCase().includes(q)));
  const exportCsv = () => download("customers.csv", [
    ["Customer", "Plan", "Monthly", "Hourly rate", "Since", "Open tickets", "Health", "Last contact"],
    ...rows.map((c) => [c.name, c.plan?.name ?? "", c.plan ? (c.plan.monthlyCents / 100).toFixed(2) : "", (c.hourlyRate.cents / 100).toFixed(2) + (c.hourlyRate.isDefault ? " default" : ""),
      c.since ?? "", c.openTickets, HEALTH[c.health].label, c.lastContact ? c.lastContact.slice(0, 10) : ""]),
  ]);
  const b = board;
  const books = b?.books;
  return (
    <>
      <PageHead title="Customers"
        subtitle={b ? `${plural(rows.length, "customer")}, ${b.openTickets} open ${b.openTickets === 1 ? "ticket" : "tickets"}. Only partners and owners add, edit or archive customers.` : "Only partners and owners add, edit or archive customers."}
        actions={<>
          <button className="secondary" disabled={!b} onClick={exportCsv}><Icon name="download" size={16} />Export</button>
          {canEdit && <button className="primary" onClick={() => setAdding(true)}><Icon name="plus" size={16} />Add customer</button>}
        </>} />
      {error && <p role="alert" className="error">{error}</p>}
      {b && (
        <div className="stat-grid">
          <StatCard label="Customers" value={rows.length} spark={{ values: b.countHistory, label: "Customers at the end of each of the last six months" }}
            note={`${b.addedThisQuarter} added this quarter`} />
          <StatCard label="Monthly subscriptions" value={wholeMoney(b.monthlyCents)} spark={{ values: b.monthlyHistory, label: "Plans in force at the end of each of the last six months", colour: "#16A34A" }}
            note={books ? (books.subscriptionsCents === b.monthlyCents ? "Matches Books" : `Books: ${wholeMoney(books.subscriptionsCents)} in ${books.month}`) : "Books not set up"}
            noteTone={books && books.subscriptionsCents === b.monthlyCents ? "green" : "gray"} />
          <StatCard label="Need attention" value={b.needAttention.length}
            note={b.needAttention.length ? b.needAttention.map((c) => c.name).join(", ") : "Nobody"} noteTone={b.needAttention.length ? "amber" : "green"} />
        </div>
      )}
      <Suggestions screen="customers" />
      {!b && !error ? <p className="muted">Loading…</p> : b && (
        <>
          <div className="chip-bar">
            <div className="chip-tabs" role="tablist" aria-label="Health">
              {FILTERS.map((f) => (
                <button key={f.id} role="tab" aria-selected={filter === f.id} className={filter === f.id ? "chip-tab on" : "chip-tab"} onClick={() => setFilter(f.id)}>{f.label}</button>
              ))}
            </div>
            <label className="field chip-search"><span className="sr">Search customers</span>
              <input type="search" placeholder="Search customers" value={search} onChange={(e) => setSearch(e.target.value)} />
            </label>
          </div>
          <div className="kit-card flush"><div className="table-scroll"><table className="cust-table">
            <thead><tr><th>Customer</th><th className="plan">Plan</th><th>Hourly rate</th><th>Since</th><th className="num">Open</th><th>Health</th><th>Last 5 weeks</th><th>Last contact</th><th><span className="sr">Open the customer</span></th></tr></thead>
            <tbody>
              {shown.map((c) => <CustomerRow key={c.id} c={c} onOpen={() => setOpenId(c.id)} />)}
              {shown.length === 0 && <tr><td colSpan={9} className="muted">No customers found.</td></tr>}
            </tbody>
          </table></div></div>
          <p className="muted small">Health combines ticket volume, replies past their target and how late they pay. A customer without its own hourly rate uses the default of {rateText(defaultRate(rows))}.</p>
        </>
      )}
    </>
  );
}

/** The company default, as the list shows it on customers without their own rate ($120 until someone sets another). */
function defaultRate(rows: CustomerBoardRow[]): number {
  return rows.find((r) => r.hourlyRate.isDefault)?.hourlyRate.cents ?? 12000;
}

function CustomerRow({ c, onOpen }: { c: CustomerBoardRow; onOpen: () => void }) {
  const h = HEALTH[c.health];
  return (
    <tr>
      <td className="cust-name">
        <button className="link strong" onClick={onOpen}>{c.name}</button>
        {c.plan && <span className="muted small phone-plan">{planText(c.plan)}</span>}
        {c.note && <span className="muted small">{c.note}</span>}
      </td>
      <td className="plan">{c.plan ? planText(c.plan) : <span className="muted">No plan</span>}</td>
      <td className="nowrap num">{c.hourlyRate.isDefault ? <span className="muted">{rateText(c.hourlyRate.cents)} default</span> : <strong>{rateText(c.hourlyRate.cents)}</strong>}</td>
      <td className="nowrap">{c.since ? monthYear(c.since) : "—"}</td>
      <td className="num">{c.openTickets}</td>
      <td><Pill tone={h.tone}>{h.label}</Pill></td>
      <td><Sparkline values={c.weeks} label={`Tickets opened each week for five weeks: ${c.weeks.join(", ")}`} colour={SPARK[c.health]} width={72} height={24} /></td>
      <td className="nowrap">{c.lastContact ? shortDay(c.lastContact) : <span className="muted">—</span>}</td>
      <td><button className="secondary small-btn" aria-label={`Open ${c.name}`} onClick={onOpen}>Open</button></td>
    </tr>
  );
}

function CustomerPage({ me, id, onBack }: { me: Me; id: string; onBack: () => void }) {
  const [c, setC] = useState<CustomerDetail | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [ticketing, setTicketing] = useState(false);
  const go = useGo();
  const canEdit = me.can.includes("customers:edit");
  const canTicket = me.can.includes("tickets:reply");
  useEffect(() => { customers.get(id).then(setC).catch((e) => setError(message(e))); }, [id]);
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);

  async function archive() {
    if (!c || !window.confirm(`Archive ${c.name}? It leaves the customer lists. Its history stays in the books.`)) return;
    try { await customers.archive(c.id, crypto.randomUUID(), c.version); onBack(); } catch (e) { setError(message(e)); }
  }

  const crumb = <button className="link" onClick={onBack}>Customers</button>;
  if (editing && c) {
    return (
      <>
        <PageHead crumb={<button className="link" onClick={() => setEditing(false)}>{c.name}</button>} title={`Edit ${c.name}`} />
        <CustomerForm initial={draftOf(c)} submitLabel="Save changes" onCancel={() => setEditing(false)}
          onSubmit={async (f, plan) => {
            let next = await customers.update(c.id, crypto.randomUUID(), c.version, f);
            if (!samePlan(c.plan, plan)) next = await customers.setPlan(c.id, crypto.randomUUID(), plan.name, plan.monthlyCents);
            setC(next); setEditing(false);
          }} />
      </>
    );
  }
  if (!c) return <><div className="crumb">{crumb}</div>{error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>}</>;
  const p = c.profile;
  const h = HEALTH[p.health];
  return (
    <>
      <PageHead crumb={crumb} title={c.name}
        actions={canTicket ? <button className="secondary" aria-expanded={ticketing} onClick={() => setTicketing(!ticketing)}><Icon name="plus" size={16} />{ticketing ? "Cancel" : "New ticket for them"}</button> : undefined} />
      {error && <p role="alert" className="error">{error}</p>}
      {ticketing && <div className="stack" style={{ marginBottom: 20 }}><NewTicket me={me} partyId={c.id} onCreated={(t) => { setTicketing(false); go?.("tickets", t.id); }} /></div>}
      <div className="split-main">
        <div className="main-stack">
          <section className="kit-card cust-hero" aria-label={c.name}>
            <div className="cust-hero-head">
              <Avatar name={c.name} size={48} max={1} />
              <div className="cust-hero-text">
                <h2>{c.name}</h2>
                <span className="muted">{p.since ? `Customer since ${sinceText(p.since, today)}` : "Customer"}</span>
                <span className="cust-hero-pills">
                  <Pill tone={h.tone}>{h.label}</Pill>
                  {c.plan && <Pill tone="gray" dot={false}>{c.plan.name} plan, {wholeMoney(c.plan.monthlyCents)} a month</Pill>}
                </span>
                {p.healthNote && <span className="muted small">{p.healthNote}</span>}
              </div>
            </div>
            <dl className="hero-stats">
              <div><dt>Open tickets</dt><dd>{p.openTickets}</dd></div>
              <div><dt>Last 90 days</dt><dd>{plural(p.last90, "ticket")}</dd></div>
              <div><dt>Avg first reply</dt><dd>{p.avgFirstReplyMinutes === null ? "—" : replyText(p.avgFirstReplyMinutes)}</dd></div>
            </dl>
          </section>
          <Card title="Tickets" subtitle="Newest first">
            <ul className="cust-tickets">
              {p.tickets.map((t) => {
                const as = { ...t, priority: "medium" as const, companyName: c.name, openedBy: "", updatedAt: t.createdAt, resolvedAt: null };
                const s = ticketPill(as);
                return (
                  <li key={t.id}>
                    <span className="key muted">{helpKey(t.number)}</span>
                    <button className="link ink" onClick={() => go?.("tickets", t.id)}>{t.subject}</button>
                    <Pill tone={s.tone}>{s.label}</Pill>
                  </li>
                );
              })}
              {p.tickets.length === 0 && <li className="muted small">No tickets yet.</li>}
            </ul>
          </Card>
        </div>
        <div className="side-stack">
          <HourlyRateCard c={c} onChange={setC} />
          {p.money && (
            <Card title="Money">
              <dl className="facts lined">
                <dt>Invoices owed</dt><dd>{p.money.owedCents === 0 ? "Nothing owed" : `${wholeMoney(p.money.owedCents)}${p.money.lateCents === p.money.owedCents ? ", all late" : p.money.lateCents ? `, ${wholeMoney(p.money.lateCents)} late` : ""}`}</dd>
                <dt>Pays on average</dt><dd>{p.money.avgDaysLate === null ? "No paid invoices yet" : p.money.avgDaysLate === 0 ? "On time" : `${plural(p.money.avgDaysLate, "day")} late`}</dd>
                {p.supportMinutesThisYear !== null && <><dt>Support hours this year</dt><dd>{Number((p.supportMinutesThisYear / 60).toFixed(1))} h</dd></>}
              </dl>
              <button className="link" style={{ alignSelf: "flex-start", padding: 0 }} onClick={() => go?.("invoices", `customer:${c.id}`)}>See their invoices</button>
            </Card>
          )}
          {me.can.includes("access:manage") && <PortalLoginsCard me={me} companyId={c.id} companyName={c.name} />}
        </div>
      </div>

      <section className="build-only stack" aria-labelledby="details-h">
        <div className="kit-card-head"><h2 id="details-h">Details</h2>
          {canEdit && <span className="row"><button className="secondary" onClick={() => setEditing(true)}>Edit</button><button className="secondary danger" onClick={archive}>Archive</button></span>}
        </div>
        <p className="muted">Net {c.termsDays} terms{c.email ? ` · ${c.email}` : ""}{c.taxId ? ` · Tax ID ${c.taxId}` : ""}</p>
        <PlanCard c={c} onChange={setC} />
        <h3>Contacts</h3>
        <div className="table-scroll"><table>
          <thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>For</th></tr></thead>
          <tbody>
            {c.contactList.map((x) => (
              <tr key={x.id}><td>{x.name}</td><td>{x.email ?? "—"}</td><td>{x.phone ?? "—"}</td><td>{x.roles.join(", ") || "—"}</td></tr>
            ))}
            {c.contactList.length === 0 && <tr><td colSpan={4} className="muted">No contacts yet.</td></tr>}
          </tbody>
        </table></div>
        <h3>Addresses</h3>
        <div className="table-scroll"><table>
          <thead><tr><th>Kind</th><th>Address</th></tr></thead>
          <tbody>
            {c.addresses.map((a) => (
              <tr key={a.id}>
                <td>{a.kind}{a.label ? ` (${a.label})` : ""}{a.isDefault && <span className="badge active">default</span>}</td>
                <td>{[...a.lines, [a.city, a.region, a.postalCode].filter(Boolean).join(" "), a.country].filter(Boolean).join(", ")}</td>
              </tr>
            ))}
            {c.addresses.length === 0 && <tr><td colSpan={2} className="muted">No addresses yet.</td></tr>}
          </tbody>
        </table></div>
      </section>
    </>
  );
}

/** "38 min", "2 h 5 min", "3 days". */
function replyText(min: number): string {
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) { const h = Math.floor(min / 60), m = min % 60; return m ? `${h} h ${m} min` : `${h} h`; }
  return plural(Math.round(min / 1440), "day");
}

/** A ticket's pill on the customer page: its clock while it waits on the team, else where it stands (canvas "Customer"). */
function ticketPill(t: Parameters<typeof statusOf>[0]): { label: string; tone: Tone } {
  if (t.status === "resolved") return { label: "Fixed", tone: "green" };
  const s = statusOf(t);
  if (s.label === "New" || s.label === "Open") { const k = clockOf(t); return { label: k.text, tone: k.tone }; }
  return s;
}

/** The customer's plan (decision 41), for partners and owners to change; kept below the canvas's content (decision 46). */
function PlanCard({ c, onChange }: { c: CustomerDetail; onChange: (c: CustomerDetail) => void }) {
  const [open, setOpen] = useState(false);
  const [d, setD] = useState({ planName: c.plan?.name ?? "", planMonthly: c.plan ? String(c.plan.monthlyCents / 100) : "" });
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function save(e: FormEvent) {
    e.preventDefault();
    const plan = planOf(d);
    if (typeof plan === "string") { setError(plan); return; }
    setBusy(true); setError("");
    try { onChange(await customers.setPlan(c.id, requestId, plan.name, plan.monthlyCents)); setOpen(false); setRequestId(crypto.randomUUID()); }
    catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  return (
    <section className="kit-card" aria-labelledby="plan-h">
      <div className="kit-card-head">
        <div><h3 id="plan-h">Plan</h3><p className="kit-sub">{c.plan ? `${planText(c.plan)}. Set by ${c.plan.setByName ?? "someone"}, ${setDay(c.plan.setAt)}.` : "No plan."} Customers adds plans up as monthly subscriptions.</p></div>
        {c.profile.canChangePlan && !open && <button className="secondary" onClick={() => setOpen(true)}>Change plan</button>}
      </div>
      {open && (
        <form className="stack" onSubmit={save} noValidate onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } }}>
          <div className="grid2">
            <label>Plan<input value={d.planName} maxLength={60} autoFocus onChange={(e) => setD({ ...d, planName: e.target.value })} /></label>
            <label>A month<input inputMode="decimal" value={d.planMonthly} onChange={(e) => setD({ ...d, planMonthly: e.target.value })} /></label>
          </div>
          <p className="muted small" style={{ margin: 0 }}>Leave the name empty to take the plan away. A change applies from today; the old plan stays in the history.</p>
          {error && <p role="alert" className="error" style={{ margin: 0 }}>{error}</p>}
          <div className="row"><button className="primary" disabled={busy}>Save plan</button><button type="button" className="secondary" onClick={() => setOpen(false)}>Cancel</button></div>
        </form>
      )}
    </section>
  );
}

const setDay = (iso: string) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });

/** B1: the customer's hourly rate against our cost, and a way for partners and owners to change it from today. */
function HourlyRateCard({ c, onChange }: { c: CustomerDetail; onChange: (c: CustomerDetail) => void }) {
  const r = c.rate;
  const [open, setOpen] = useState(false);
  // The form replaces the "Change rate" button while it is open, so on closing focus goes to the button that comes
  // back, instead of dropping to the page (QA round 5, R5-L-2).
  const changeButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => { if (!open && refocus.current) { refocus.current = false; changeButton.current?.focus(); } }, [open]);
  const close = () => { refocus.current = true; setOpen(false); setAmount(""); setError(""); };
  const [amount, setAmount] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const diff = r.cents - r.costCents;
  const pct = r.cents > 0 ? Math.round((diff / r.cents) * 100) : 0;

  async function save(e: FormEvent) {
    e.preventDefault();
    const cents = parseRate(amount);
    if (cents === null) { setError("Enter dollars an hour above $0 and at most $1,000, like 140 or 142.50."); return; }
    setBusy(true); setError("");
    try { onChange(await customers.setRate(c.id, requestId, cents)); close(); setRequestId(crypto.randomUUID()); }
    catch (err) { setError(message(err)); } finally { setBusy(false); }
  }

  return (
    <section className="kit-card rate-card" aria-labelledby="rate-h">
      <div><h3 id="rate-h">Hourly rate</h3><p className="kit-sub">Used to value time spent for this customer</p></div>
      <p className="rate-big"><strong>{rateText(r.cents)}</strong> <span className="muted">an hour{r.isDefault ? ", company default" : ""}</span></p>
      <dl className="facts lined">
        <dt>Our cost</dt><dd>{rateText(r.costCents)} an hour, loaded</dd>
        <dt>Difference</dt><dd>{diff < 0 ? "-" : ""}{rateText(Math.abs(diff))} an hour ({pct}%)</dd>
        <dt>Set by</dt><dd>{r.isDefault ? (r.setByName && r.setAt ? `Company default, ${r.setByName}, ${setDay(r.setAt)}` : "Company default") : `${r.setByName ?? "Someone"}, ${r.setAt ? setDay(r.setAt) : ""}`}</dd>
      </dl>
      {r.canChange && !open && <button ref={changeButton} className="secondary wide-btn" onClick={() => { setOpen(true); setAmount(String(r.cents / 100)); setError(""); }}>Change rate</button>}
      {open && (
        <form className="stack" onSubmit={save} noValidate
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}>
          <label>Amount per hour
            <input inputMode="decimal" value={amount} placeholder={String(r.cents / 100)} autoFocus onChange={(e) => setAmount(e.target.value)} />
          </label>
          <p className="muted small" style={{ margin: 0 }}>Applies to time logged from today. Hours already logged keep the rate they had.</p>
          {error && <p role="alert" className="error" style={{ margin: 0 }}>{error}</p>}
          <div className="rate-buttons">
            <button className="primary" disabled={busy}>Save rate</button>
            <button type="button" className="secondary" onClick={close}>Cancel</button>
          </div>
        </form>
      )}
    </section>
  );
}
