import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, customers, type Customer, type CustomerDetail, type CustomerFields, type Me } from "./api";
import { People } from "./AccessScreen";
import { parseRate, rateText } from "./clientRate";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const CONTACT_ROLES = ["primary", "billing", "purchasing", "sales", "shipping", "accounting"];

interface Draft {
  name: string; email: string; taxId: string; terms: string;
  contacts: { id?: string; name: string; email: string; phone: string; roles: string[] }[];
  lines: [string, string]; city: string; region: string; postalCode: string; country: string;
  ship: { lines: [string, string]; city: string; region: string; postalCode: string; country: string };
}
const emptyShip = (): Draft["ship"] => ({ lines: ["", ""], city: "", region: "", postalCode: "", country: "US" });
const emptyDraft = (): Draft => ({ name: "", email: "", taxId: "", terms: "30", contacts: [], lines: ["", ""], city: "", region: "", postalCode: "", country: "US", ship: emptyShip() });
function draftOf(c: CustomerDetail): Draft {
  const b = c.addresses.find((a) => a.kind === "billing");
  const sh = c.addresses.find((a) => a.kind === "shipping" && a.isDefault) ?? c.addresses.find((a) => a.kind === "shipping");
  return {
    ship: sh ? { lines: [sh.lines[0] ?? "", sh.lines[1] ?? ""], city: sh.city ?? "", region: sh.region ?? "", postalCode: sh.postalCode ?? "", country: sh.country } : emptyShip(),
    name: c.name, email: c.email ?? "", taxId: c.taxId ?? "", terms: String(c.termsDays),
    contacts: c.contactList.map((p) => ({ id: p.id, name: p.name, email: p.email ?? "", phone: p.phone ?? "", roles: p.roles })),
    lines: [b?.lines[0] ?? "", b?.lines[1] ?? ""], city: b?.city ?? "", region: b?.region ?? "", postalCode: b?.postalCode ?? "", country: b?.country ?? "US",
  };
}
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
function CustomerForm({ initial, submitLabel, onSubmit, onCancel }: { initial: Draft; submitLabel: string; onSubmit: (f: CustomerFields) => Promise<void>; onCancel: () => void }) {
  const [d, setD] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const setContact = (i: number, p: Partial<Draft["contacts"][number]>) => setD((x) => ({ ...x, contacts: x.contacts.map((c, j) => (j === i ? { ...c, ...p } : c)) }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    const f = fieldsOf(d);
    if (typeof f === "string") { setError(f); return; }
    setBusy(true);
    try { await onSubmit(f); } catch (err) { setError(message(err)); setBusy(false); }
  }

  return (
    <form className="stack panel" onSubmit={submit}>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="inline-form" style={{ border: 0, padding: 0 }}>
        <label>Company name<input value={d.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} required /></label>
        <label>Billing email<input type="email" value={d.email} onChange={(e) => set({ email: e.target.value })} /></label>
        <label>Tax ID<input value={d.taxId} maxLength={50} onChange={(e) => set({ taxId: e.target.value })} /></label>
        <label>Payment terms (days)<input inputMode="numeric" value={d.terms} onChange={(e) => set({ terms: e.target.value })} /></label>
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

export function CustomersScreen({ me, startNew = false }: { me: Me; startNew?: boolean }) {
  const [list, setList] = useState<Customer[] | null>(null);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [adding, setAdding] = useState(startNew && me.can.includes("customers:edit"));
  // One id per form opening, so a retried submit adds one customer, not two.
  const [newId, setNewId] = useState(() => crypto.randomUUID());
  const canEdit = me.can.includes("customers:edit");

  const load = () => { customers.list().then(setList).catch((e) => setError(message(e))); };
  useEffect(load, []);

  if (adding) {
    return (
      <>
        <p><button className="link" onClick={() => setAdding(false)}>← All customers</button></p>
        <h1>New customer</h1>
        <CustomerForm initial={emptyDraft()} submitLabel="Add customer" onCancel={() => setAdding(false)}
          onSubmit={async (f) => { const c = await customers.create(newId, f); setAdding(false); setNewId(crypto.randomUUID()); load(); setOpenId(c.id); }} />
      </>
    );
  }
  if (openId) return <CustomerPage me={me} id={openId} onBack={() => { setOpenId(null); load(); }} />;
  const shown = (list ?? []).filter((c) => c.name.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <>
      <h1>Customers</h1>
      <p className="muted">The companies Taper works for. Open one to see its contacts, addresses and portal logins.</p>
      {canEdit && <p><button className="primary" onClick={() => setAdding(true)}>New customer</button></p>}
      {error && <p role="alert" className="error">{error}</p>}
      <Suggestions screen="customers" />
      {list === null && !error ? <p className="muted">Loading…</p> : (
        <div className="stack">
          <label className="field"><span className="sr">Search customers</span>
            <input type="search" placeholder="Search customers" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
          <div className="table-scroll"><table>
            <thead><tr><th>Company</th><th>Hourly rate</th><th>Email</th><th>Terms</th><th>Contacts</th><th>Portal logins</th></tr></thead>
            <tbody>
              {shown.map((c) => (
                <tr key={c.id}>
                  <td><button className="link" onClick={() => setOpenId(c.id)}>{c.name}</button></td>
                  <td className="nowrap">{c.hourlyRate.isDefault ? <span className="muted">{rateText(c.hourlyRate.cents)} default</span> : <strong>{rateText(c.hourlyRate.cents)}</strong>}</td>
                  <td>{c.email ?? <span className="muted">—</span>}</td>
                  <td>Net {c.termsDays}</td>
                  <td>{c.contacts}</td>
                  <td>{c.activeLogins} active{c.logins > c.activeLogins && <span className="muted"> of {c.logins}</span>}</td>
                </tr>
              ))}
              {shown.length === 0 && <tr><td colSpan={6} className="muted">No customers found.</td></tr>}
            </tbody>
          </table></div>
        </div>
      )}
    </>
  );
}

function CustomerPage({ me, id, onBack }: { me: Me; id: string; onBack: () => void }) {
  const [c, setC] = useState<CustomerDetail | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const canEdit = me.can.includes("customers:edit");
  useEffect(() => { customers.get(id).then(setC).catch((e) => setError(message(e))); }, [id]);

  async function archive() {
    if (!c || !window.confirm(`Archive ${c.name}? It leaves the customer lists. Its history stays in the books.`)) return;
    try { await customers.archive(c.id, crypto.randomUUID(), c.version); onBack(); } catch (e) { setError(message(e)); }
  }

  if (editing && c) {
    return (
      <>
        <p><button className="link" onClick={() => setEditing(false)}>← {c.name}</button></p>
        <h1>Edit {c.name}</h1>
        <CustomerForm initial={draftOf(c)} submitLabel="Save changes" onCancel={() => setEditing(false)}
          onSubmit={async (f) => { setC(await customers.update(c.id, crypto.randomUUID(), c.version, f)); setEditing(false); }} />
      </>
    );
  }

  return (
    <>
      <p><button className="link" onClick={onBack}>← All customers</button></p>
      {error && <p role="alert" className="error">{error}</p>}
      {!c && !error && <p className="muted">Loading…</p>}
      {c && (
        <div className="stack">
          <h1>{c.name}</h1>
          {canEdit && <p className="row"><button className="primary" onClick={() => setEditing(true)}>Edit</button><button className="link" onClick={archive}>Archive</button></p>}
          <p className="muted">
            Net {c.termsDays} terms{c.email ? ` · ${c.email}` : ""}{c.taxId ? ` · Tax ID ${c.taxId}` : ""}
          </p>

          <HourlyRateCard c={c} onChange={setC} />

          <h2>Contacts</h2>
          <div className="table-scroll"><table>
            <thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>For</th></tr></thead>
            <tbody>
              {c.contactList.map((p) => (
                <tr key={p.id}><td>{p.name}</td><td>{p.email ?? "—"}</td><td>{p.phone ?? "—"}</td><td>{p.roles.join(", ") || "—"}</td></tr>
              ))}
              {c.contactList.length === 0 && <tr><td colSpan={4} className="muted">No contacts yet.</td></tr>}
            </tbody>
          </table></div>

          <h2>Addresses</h2>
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

          {me.can.includes("access:manage") && (
            <>
              <h2>Portal logins</h2>
              <People me={me} mode="client" companyId={c.id} />
            </>
          )}
        </div>
      )}
    </>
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
    <section className="panel rate-card" aria-labelledby="rate-h">
      <h2 id="rate-h" style={{ margin: 0 }}>Hourly rate</h2>
      <p className="muted small" style={{ marginTop: ".2rem" }}>Used to value time spent for this customer</p>
      <p className="rate-big"><strong>{rateText(r.cents)}</strong> <span className="muted">an hour{r.isDefault ? ", company default" : ""}</span></p>
      <dl className="targets">
        <dt>Our cost</dt><dd>{rateText(r.costCents)} an hour, loaded</dd>
        <dt>Difference</dt><dd>{diff < 0 ? "-" : ""}{rateText(Math.abs(diff))} an hour ({pct}%)</dd>
        <dt>Set by</dt><dd>{r.isDefault ? (r.setByName && r.setAt ? `Company default, ${r.setByName}, ${setDay(r.setAt)}` : "Company default") : `${r.setByName ?? "Someone"}, ${r.setAt ? setDay(r.setAt) : ""}`}</dd>
      </dl>
      {r.canChange && !open && <p style={{ marginBottom: 0 }}><button ref={changeButton} className="link" onClick={() => { setOpen(true); setError(""); }}>Change rate</button></p>}
      {open && (
        <form className="stack" style={{ marginTop: ".75rem" }} onSubmit={save} noValidate
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}>
          <label>Amount per hour
            <input inputMode="decimal" value={amount} placeholder={String(r.cents / 100)} autoFocus onChange={(e) => setAmount(e.target.value)} style={{ maxWidth: "10rem" }} />
          </label>
          <p className="muted small" style={{ margin: 0 }}>Applies to time logged from today. Hours already logged keep the rate they had.</p>
          {error && <p role="alert" className="error" style={{ margin: 0 }}>{error}</p>}
          <div className="row">
            <button className="primary" disabled={busy}>Save rate</button>
            <button type="button" className="link" onClick={close}>Cancel</button>
          </div>
        </form>
      )}
    </section>
  );
}
