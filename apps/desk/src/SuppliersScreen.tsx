// Suppliers, as the canvas draws them (B4 slice 7): who Taper pays, with each
// supplier's type (decision 41, kept in Desk), what was paid to it this year,
// what is owed now, and a status pill. A supplier can be archived only when no
// bill to it is still open. Changes go to the ledger as the person who made
// them (decision 11); the build's email, terms and usual account stay in the
// form.

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, bills, books, type BookAccount, type Me, type Supplier } from "./api";
import { wholeMoney } from "./clientRate";
import { Icon } from "./icons";
import { PageHead, Pill, type Tone } from "./kit";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");

/** The status pill: owed, still waiting on a bill, paid this year, or nothing left. */
export function supplierStatus(s: Pick<Supplier, "owedCents" | "openBills" | "paidThisYearCents">): { label: string; tone: Tone } {
  if (s.owedCents > 0) return { label: "Owed", tone: "amber" };
  if (s.openBills > 0) return { label: "Bill waiting", tone: "indigo" };
  if (s.paidThisYearCents > 0) return { label: "Active", tone: "green" };
  return { label: "Can be archived", tone: "gray" };
}

/** Adds or edits a supplier. A new supplier's id and an edit's request id are made once per form, so a retry changes nothing twice. */
function SupplierForm({ existing, accounts, onCancel, onSaved }: { existing: Supplier | null; accounts: BookAccount[]; onCancel: () => void; onSaved: () => void }) {
  const [ids] = useState(() => ({ id: crypto.randomUUID(), requestId: crypto.randomUUID() }));
  const [f, setF] = useState({ name: existing?.name ?? "", type: existing?.type ?? "", email: existing?.email ?? "", terms: String(existing?.termsDays ?? 30), account: existing?.defaultAccountId ?? "" });
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    const termsDays = Number(f.terms);
    if (!Number.isInteger(termsDays) || termsDays < 0 || termsDays > 365) { setError("Payment terms are a whole number of days, 0 to 365."); return; }
    const body = { name: f.name.trim(), email: f.email.trim() || null, termsDays, defaultAccountId: f.account || null, type: f.type.trim() || null };
    try {
      if (existing) await bills.updateSupplier(existing.id, ids.requestId, existing.version, body);
      else await bills.addSupplier({ id: ids.id, ...body });
      onSaved();
    } catch (err) { setError(message(err)); }
  }
  return (
    <form className="panel" onSubmit={submit} style={{ display: "grid", gap: ".6rem", margin: "0 0 1rem" }}>
      <h2 style={{ margin: 0 }}>{existing ? `Edit ${existing.name}` : "Add a supplier"}</h2>
      <div className="grid4">
        <label>Name<input required maxLength={200} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label>Type<input maxLength={40} value={f.type} placeholder="Hosting, Contractor…" onChange={(e) => setF({ ...f, type: e.target.value })} /></label>
        <label>Email<input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
        <label>Payment terms (days)<input inputMode="numeric" value={f.terms} onChange={(e) => setF({ ...f, terms: e.target.value })} /></label>
        <label>Usual account<select value={f.account} onChange={(e) => setF({ ...f, account: e.target.value })}>
          <option value="">None</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary">{existing ? "Save" : "Add supplier"}</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

export function SuppliersScreen({ me }: { me: Me }) {
  const [list, setList] = useState<Supplier[] | null>(null);
  const [accounts, setAccounts] = useState<BookAccount[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState<{ existing: Supplier | null } | null>(null);
  const canEdit = me.can.includes("books:post");
  const load = useCallback(() => { bills.suppliers().then(setList, (e) => setError(message(e))); }, []);
  useEffect(() => { load(); books.accounts().then((a) => setAccounts(a.expense), () => {}); }, [load]);

  async function archive(s: Supplier) {
    if (!window.confirm(`Take ${s.name} off the lists? Its paid bills stay in the books.`)) return;
    setError(""); setNotice("");
    try { await bills.archiveSupplier(s.id, crypto.randomUUID(), s.version); setNotice(`${s.name} archived.`); load(); } catch (e) { setError(message(e)); }
  }

  return (
    <>
      <PageHead title="Suppliers" subtitle="Who we pay. A supplier can be archived only when nothing is owed to it."
        actions={canEdit && !form && <button className="primary" onClick={() => setForm({ existing: null })}><Icon name="plus" size={16} />Add supplier</button>} />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {form && <SupplierForm key={form.existing?.id ?? "new"} existing={form.existing} accounts={accounts} onCancel={() => setForm(null)} onSaved={() => { setForm(null); load(); }} />}
      {!list ? <p className="muted">Loading…</p> : list.length === 0 ? <p className="muted">No suppliers yet.</p> : (
        <div className="kit-card flush"><div className="table-scroll"><table className="suppliers-table">
          <thead><tr><th>Supplier</th><th>Type</th><th className="num">Paid this year</th><th className="num">Owed now</th><th>Status</th>{canEdit && <th><span className="sr-only">Actions</span></th>}</tr></thead>
          <tbody>{list.map((s) => {
            const st = supplierStatus(s);
            return (
              <tr key={s.id}>
                <td><strong>{s.name}</strong><div className="muted small">{s.termsDays} days{s.defaultAccountName ? `, usually ${s.defaultAccountName}` : ""}{s.email ? ` · ${s.email}` : ""}</div></td>
                <td>{s.type ?? <span className="muted">None</span>}</td>
                <td className="num">{wholeMoney(s.paidThisYearCents)}</td>
                <td className="num">{wholeMoney(s.owedCents)}</td>
                <td><Pill tone={st.tone}>{st.label}</Pill></td>
                {canEdit && <td className="row-actions">
                  <button className="secondary small-btn" aria-label={`Edit ${s.name}`} onClick={() => setForm({ existing: s })}>Edit</button>
                  {s.openBills === 0 && <button className="secondary small-btn" aria-label={`Archive ${s.name}`} onClick={() => void archive(s)}>Archive</button>}
                </td>}
              </tr>
            );
          })}</tbody>
        </table></div></div>
      )}
      <p className="muted small">Changes are recorded in the ledger under the name of the person who made them. A type is kept in Desk with who set it.</p>
    </>
  );
}
