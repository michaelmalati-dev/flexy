import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, bills, books, type BookAccount, type Me, type Supplier } from "./api";
import { dollars } from "./InvoicesScreen";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");

/** Adds or edits a supplier. A new supplier's id and an edit's request id are made once per form, so a retry changes nothing twice. */
function SupplierForm({ existing, accounts, onCancel, onSaved }: { existing: Supplier | null; accounts: BookAccount[]; onCancel: () => void; onSaved: () => void }) {
  const [ids] = useState(() => ({ id: crypto.randomUUID(), requestId: crypto.randomUUID() }));
  const [f, setF] = useState({ name: existing?.name ?? "", email: existing?.email ?? "", terms: String(existing?.termsDays ?? 30), account: existing?.defaultAccountId ?? "" });
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    const termsDays = Number(f.terms);
    if (!Number.isInteger(termsDays) || termsDays < 0 || termsDays > 365) { setError("Payment terms are a whole number of days, 0 to 365."); return; }
    const body = { name: f.name.trim(), email: f.email.trim() || null, termsDays, defaultAccountId: f.account || null };
    try {
      if (existing) await bills.updateSupplier(existing.id, ids.requestId, existing.version, body);
      else await bills.addSupplier({ id: ids.id, ...body });
      onSaved();
    } catch (err) { setError(message(err)); }
  }
  return (
    <form className="panel" onSubmit={submit} style={{ display: "grid", gap: ".6rem", margin: "1rem 0" }}>
      <h2 style={{ margin: 0 }}>{existing ? `Edit ${existing.name}` : "Add a supplier"}</h2>
      <div className="grid4">
        <label>Name<input required maxLength={200} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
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
      <div className="row"><h1 style={{ margin: 0 }}>Suppliers</h1><span className="grow" />
        {canEdit && !form && <button className="primary" onClick={() => setForm({ existing: null })}>Add a supplier</button>}</div>
      <p className="muted">Who Taper pays. Each supplier is kept in the ledger; what Taper owes comes from its approved bills.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {form && <SupplierForm key={form.existing?.id ?? "new"} existing={form.existing} accounts={accounts} onCancel={() => setForm(null)} onSaved={() => { setForm(null); load(); }} />}
      {!list ? <p className="muted">Loading…</p> : list.length === 0 ? <p className="muted">No suppliers yet.</p> : (
        <div className="table-scroll"><table>
          <thead><tr><th>Supplier</th><th>Email</th><th>Terms</th><th>Usual account</th><th style={{ textAlign: "right" }}>Bills</th><th style={{ textAlign: "right" }}>We owe</th>{canEdit && <th />}</tr></thead>
          <tbody>{list.map((s) => (
            <tr key={s.id}>
              <td>{s.name}</td><td className="muted">{s.email ?? ""}</td><td>{s.termsDays} days</td><td>{s.defaultAccountName ?? <span className="muted">None</span>}</td>
              <td style={{ textAlign: "right" }}>{s.bills}</td><td style={{ textAlign: "right" }}>{dollars(s.owedCents)}</td>
              {canEdit && <td><button className="link" onClick={() => setForm({ existing: s })}>Edit</button>{" "}<button className="link" onClick={() => void archive(s)}>Archive</button></td>}
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}
