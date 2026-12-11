import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, bills, books, type BillDetail, type BillFields, type BillList, type BillRow, type BillStatus, type BookAccount, type Me, type Supplier } from "./api";
import { day, dollars, todayIso } from "./InvoicesScreen";
import { formLineCents, lineShown, linesProblem } from "./money";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const LABEL: Record<BillStatus, string> = {
  draft: "Not sent", sent_back: "Sent back", needs_approval: "Needs approval", to_pay: "Approved", late: "Overdue", part_paid: "Part paid", paid: "Paid", voided: "Voided",
};
const CLASS: Record<BillStatus, string> = { draft: "", sent_back: "rejected", needs_approval: "submitted", to_pay: "approved", late: "rejected", part_paid: "submitted", paid: "approved", voided: "" };

function SupplierForm({ accounts, onDone, onCancel }: { accounts: BookAccount[]; onDone: (s: Supplier) => void; onCancel: () => void }) {
  const [id] = useState(() => crypto.randomUUID());
  const [f, setF] = useState({ name: "", email: "", termsDays: "30", defaultAccountId: "" });
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    try { onDone(await bills.addSupplier({ id, name: f.name, email: f.email || null, termsDays: Number(f.termsDays), defaultAccountId: f.defaultAccountId || null })); } catch (err) { setError(message(err)); }
  }
  return (
    <form className="panel why" onSubmit={submit}>
      <strong>Add a supplier</strong>
      <div className="grid4">
        <label>Name<input required maxLength={200} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label>Email<input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
        <label>Terms (days)<input type="number" min="0" max="365" value={f.termsDays} onChange={(e) => setF({ ...f, termsDays: e.target.value })} /></label>
        <label>Usual account<select value={f.defaultAccountId} onChange={(e) => setF({ ...f, defaultAccountId: e.target.value })}>
          <option value="">None</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary">Add supplier</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function BillForm({ existing, accounts, suppliers, canAddSupplier, onSupplier, onCancel, onSaved }: {
  existing: BillDetail | null; accounts: BookAccount[]; suppliers: Supplier[]; canAddSupplier: boolean; onSupplier: (s: Supplier) => void; onCancel: () => void; onSaved: (b: BillDetail) => void;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [supplierId, setSupplierId] = useState(existing?.supplierId ?? "");
  const [reference, setReference] = useState(existing?.reference ?? "");
  const [billDate, setBillDate] = useState(existing?.billDate ?? todayIso());
  const [dueOn, setDueOn] = useState(existing?.dueOn ?? "");
  const [memo, setMemo] = useState(existing?.memo ?? "");
  const [lines, setLines] = useState(existing ? existing.lines.map((l) => ({ accountId: l.accountId ?? "", description: l.description, quantity: l.quantity, unitPrice: l.unitPrice })) : [{ accountId: "", description: "", quantity: "1", unitPrice: "" }]);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const total = lines.reduce((t, l) => t + formLineCents(l.quantity, l.unitPrice), 0);
  const problem = linesProblem(lines);
  const setLine = (i: number, k: string, v: string) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  function pickSupplier(sid: string) {
    setSupplierId(sid);
    const s = suppliers.find((x) => x.id === sid);
    if (s?.defaultAccountId) setLines(lines.map((l) => (l.accountId ? l : { ...l, accountId: s.defaultAccountId! })));
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    const f: BillFields = { supplierId, reference: reference || null, billDate, dueOn: dueOn || null, memo: memo || null, lines };
    try { onSaved(existing ? await bills.update(existing.id, existing.version, f) : await bills.enter(id, f)); } catch (err) { setError(message(err)); }
  }
  return (
    <form className="panel" onSubmit={submit} style={{ display: "grid", gap: ".7rem" }}>
      <h2 style={{ margin: 0 }}>{existing ? "Fix and send for approval again" : "Enter a bill"}</h2>
      <div className="grid4">
        <label>Supplier<select required value={supplierId} onChange={(e) => pickSupplier(e.target.value)}>
          <option value="">Pick a supplier</option>{suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <label>Their bill number<input maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /></label>
        <label>Bill date<input type="date" required value={billDate} onChange={(e) => setBillDate(e.target.value)} /></label>
        <label>Due<input type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} /></label>
      </div>
      {canAddSupplier && !adding && <button type="button" className="link" style={{ justifySelf: "start" }} onClick={() => setAdding(true)}>New supplier</button>}
      {adding && <SupplierForm accounts={accounts} onCancel={() => setAdding(false)} onDone={(s) => { setAdding(false); onSupplier(s); pickSupplier(s.id); }} />}
      <div className="table-scroll"><table>
        <thead><tr><th>Expense account</th><th>Description</th><th>Qty</th><th>Price</th><th style={{ textAlign: "right" }}>Amount</th><th /></tr></thead>
        <tbody>{lines.map((l, i) => (
          <tr key={i}>
            <td><select required value={l.accountId} onChange={(e) => setLine(i, "accountId", e.target.value)}><option value="">Pick</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></td>
            <td><input required maxLength={500} value={l.description} onChange={(e) => setLine(i, "description", e.target.value)} /></td>
            <td><input required inputMode="decimal" aria-label={`Line ${i + 1} quantity`} value={l.quantity} onChange={(e) => setLine(i, "quantity", e.target.value)} style={{ width: "4.5rem" }} /></td>
            <td><input required inputMode="decimal" aria-label={`Line ${i + 1} price`} value={l.unitPrice} onChange={(e) => setLine(i, "unitPrice", e.target.value)} style={{ width: "6.5rem" }} /></td>
            <td style={{ textAlign: "right" }}>{lineShown(l.quantity, l.unitPrice, dollars)}</td>
            <td>{lines.length > 1 && <button type="button" className="link" onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</button>}</td>
          </tr>
        ))}</tbody>
      </table></div>
      <div className="row"><button type="button" className="secondary" onClick={() => setLines([...lines, { accountId: suppliers.find((s) => s.id === supplierId)?.defaultAccountId ?? "", description: "", quantity: "1", unitPrice: "" }])}>Add a line</button><span className="grow" /><strong>Total {dollars(total)}</strong></div>
      <label>Note<input maxLength={1000} value={memo} onChange={(e) => setMemo(e.target.value)} /></label>
      <p className="muted small" style={{ margin: 0 }}>{total > 50000 ? "Over $500, so a partner or owner approves it." : "$500 or less, so any member except you can approve it."} Nothing posts until it is approved.</p>
      {problem && <p role="alert" className="error">{problem}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary" disabled={!!problem}>Send for approval</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

/** The bill with its checks and the approval actions. Also used, compact, on the phone screen. */
export function BillPanel({ id, me, onChanged, onEdit, compact = false }: { id: string; me: Me; onChanged: () => void; onEdit?: (b: BillDetail) => void; compact?: boolean }) {
  const [b, setB] = useState<BillDetail | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(async () => { try { setB(await bills.get(id)); } catch (e) { setError(message(e)); } }, [id]);
  useEffect(() => { void load(); }, [load]);
  if (!b) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  async function run(f: () => Promise<unknown>) { setError(""); try { await f(); setNote(null); await load(); onChanged(); } catch (e) { setError(message(e)); } }
  const waiting = b.status === "needs_approval";
  return (
    <div className="panel" style={{ display: "grid", gap: ".6rem" }}>
      <div className="row" style={{ flexWrap: "wrap" }}><h2 style={{ margin: 0 }}>{b.supplierName}</h2><span className={`status ${CLASS[b.status]}`}>{LABEL[b.status]}</span><span className="grow" /><strong style={{ fontSize: compact ? "1.6rem" : undefined }}>{dollars(b.totalCents)}</strong></div>
      <p className="muted small" style={{ margin: 0 }}>
        {b.number ?? "No number until approved"}{b.reference ? ` · their bill ${b.reference}` : ""} · dated {day(b.billDate)}{b.dueOn ? ` · due ${day(b.dueOn)}` : ""} · entered by {b.enteredByName}
        {b.approvedByName ? ` · approved by ${b.approvedByName}` : ""}{b.paidOn ? ` · paid ${day(b.paidOn)}` : ""}
      </p>
      {b.sentBackNote && <p className="error" style={{ background: "#fff7ed", color: "#9a3412" }}>{b.sentBackNote}</p>}
      {!compact && (
        <div className="table-scroll"><table>
          <thead><tr><th>Description</th><th>Account</th><th>Qty</th><th>Price</th><th style={{ textAlign: "right" }}>Amount</th></tr></thead>
          <tbody>{b.lines.map((l, i) => <tr key={i}><td>{l.description}</td><td>{l.accountName}</td><td>{l.quantity}</td><td>{l.unitPrice}</td><td style={{ textAlign: "right" }}>{dollars(l.amountCents)}</td></tr>)}</tbody>
        </table></div>
      )}
      {compact && <p style={{ margin: 0 }}>Coding: {[...new Set(b.lines.map((l) => l.accountName))].join(", ")}</p>}
      {(waiting || b.duplicates.length > 0) && (
        <div className="why panel" style={{ background: "#f8fafc" }}>
          <strong>Checks</strong>
          {b.duplicates.length === 0 ? <span>No possible duplicate found.</span> : b.duplicates.map((d) => (
            <span key={d.id} style={{ color: "#9a3412" }}>Possible duplicate of {d.number ?? "a bill not yet approved"} ({d.supplierName}, {dollars(d.totalCents)}, {day(d.billDate)}{d.reference ? `, their bill ${d.reference}` : ""}). {d.reason}</span>
          ))}
          <span>{b.approvalTier === "partner" ? "Over $500, so an owner or partner must approve." : "$500 or less, so any member except the person who entered it can approve."}</span>
          <span>{b.enteredByName} entered it, so {b.enteredByName} can't approve it.</span>
          {waiting && b.cannotApprove && <span className="muted">{b.cannotApprove}</span>}
        </div>
      )}
      {!compact && b.posting.length > 0 && (
        <>
          <h3 style={{ margin: ".4rem 0 0" }}>Posted to the ledger</h3>
          <div className="table-scroll"><table><thead><tr><th>Account</th><th style={{ textAlign: "right" }}>Debit</th><th style={{ textAlign: "right" }}>Credit</th></tr></thead>
            <tbody>{b.posting.map((p, i) => <tr key={i}><td>{p.accountCode} {p.accountName}</td><td style={{ textAlign: "right" }}>{p.debitCents ? dollars(p.debitCents) : ""}</td><td style={{ textAlign: "right" }}>{p.creditCents ? dollars(p.creditCents) : ""}</td></tr>)}</tbody></table></div>
        </>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      {note !== null && (
        <form className="why" onSubmit={(e) => { e.preventDefault(); void run(() => bills.sendBack(b.id, b.version, note)); }}>
          <label>Why is it going back?<input autoFocus required maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} /></label>
          <div className="row"><button className="primary">Send back</button><button type="button" className="link" onClick={() => setNote(null)}>Cancel</button></div>
        </form>
      )}
      {note === null && (
        <div className="row" style={{ flexWrap: "wrap" }}>
          {waiting && !b.cannotApprove && b.duplicates.length === 0 && <button className="primary" onClick={() => run(() => bills.approve(b.id, b.version))}>Approve {dollars(b.totalCents)}</button>}
          {waiting && !b.cannotApprove && b.duplicates.length > 0 && <button className="primary" onClick={() => { if (confirm("Approve it even though it may be a duplicate? This is recorded.")) void run(() => bills.approve(b.id, b.version, true)); }}>Approve anyway</button>}
          {waiting && me.can.includes("books:draft") && <button className="secondary" onClick={() => setNote("")}>Send back</button>}
          {(b.status === "sent_back" || b.status === "draft") && me.can.includes("books:draft") && onEdit && <button className="primary" onClick={() => onEdit(b)}>Fix it</button>}
          {(b.status === "sent_back" || b.status === "draft") && me.can.includes("books:draft") && <button className="secondary" onClick={() => run(() => bills.resubmit(b.id, b.version))}>Send for approval again</button>}
          {b.status === "to_pay" && me.can.includes("books:approve_bill") && b.payments.length === 0 && <button className="link" onClick={() => run(() => bills.undo(b.id, b.version))}>Undo approval</button>}
        </div>
      )}
      {!compact && b.history.length > 0 && (
        <ul className="muted small" style={{ margin: 0 }}>{b.history.map((h, i) => (
          <li key={i}>{new Date(h.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} · {
            h.kind === "entered" ? `Entered by ${h.actorName}` : h.kind === "approved" ? `Approved and posted by ${h.actorName}` : h.kind === "sent_back" ? `Sent back by ${h.actorName}: ${h.note}`
              : h.kind === "undone" ? `Approval undone by ${h.actorName}` : `Approved as not a duplicate by ${h.actorName}`}</li>
        ))}</ul>
      )}
    </div>
  );
}

const TABS = [{ id: "inbox", label: "Inbox" }, { id: "to_pay", label: "To pay" }, { id: "paid", label: "Paid" }, { id: "", label: "All" }];

export function BillsScreen({ me, startNew = false, openFirst = null }: { me: Me; startNew?: boolean; openFirst?: string | null }) {
  const [tab, setTab] = useState("inbox");
  const [list, setList] = useState<BillList | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(openFirst);
  const [form, setForm] = useState<{ existing: BillDetail | null } | null>(startNew && me.can.includes("books:draft") ? { existing: null } : null);
  const [accounts, setAccounts] = useState<BookAccount[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [payDate, setPayDate] = useState(todayIso());
  const [runId, setRunId] = useState(() => crypto.randomUUID());
  const load = useCallback(async () => { try { setList(await bills.list(tab || undefined)); } catch (e) { setError(message(e)); } }, [tab]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    void books.accounts().then((a) => setAccounts(a.expense)).catch(() => {});
    void bills.suppliers().then(setSuppliers).catch(() => {});
  }, []);
  const payable = (b: BillRow) => b.status === "to_pay" || b.status === "late" || b.status === "part_paid";
  const pickedTotal = (list?.bills ?? []).filter((b) => picked.has(b.id)).reduce((t, b) => t + b.openCents, 0);
  async function payPicked() {
    setError("");
    try { await bills.pay(runId, payDate, [...picked]); setPicked(new Set()); setRunId(crypto.randomUUID()); await load(); } catch (e) {
      // The next try is a new run, and the list shows what is really still to pay.
      setError(message(e)); setRunId(crypto.randomUUID()); await load();
    }
  }
  return (
    <>
      <div className="row"><h1 style={{ margin: 0 }}>Bills</h1><span className="grow" />
        {me.can.includes("books:draft") && <button className="primary" onClick={() => { setOpen(null); setForm({ existing: null }); }}>Enter a bill</button>}</div>
      <p className="muted">{list ? `${list.needsApprovalCount} waiting for approval, ${dollars(list.needsApprovalCents)} in total.` : " "} Nothing posts until a bill is approved.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {form && <BillForm existing={form.existing} accounts={accounts} suppliers={suppliers} canAddSupplier={me.can.includes("books:post")}
        onSupplier={(s) => setSuppliers([...suppliers, s].sort((a, b) => a.name.localeCompare(b.name)))} onCancel={() => setForm(null)} onSaved={(b) => { setForm(null); setOpen(b.id); void load(); }} />}
      {list && (
        <div className="grid4" style={{ margin: "1rem 0" }}>
          <div className="panel"><div className="muted small">Needs approval</div><strong>{dollars(list.needsApprovalCents)}</strong><div className="muted small">{list.needsApprovalCount} bills</div></div>
          <div className="panel"><div className="muted small">We owe (approved)</div><strong>{dollars(list.toPayCents)}</strong></div>
          <div className="panel"><div className="muted small">Overdue</div><strong>{dollars(list.lateCents)}</strong></div>
        </div>
      )}
      <Suggestions screen="bills" onOpen={(id) => { setForm(null); setOpen(id); }} />
      <div className="tabs" role="tablist">{TABS.map((t) => <button key={t.id} role="tab" className={`tab${tab === t.id ? " on" : ""}`} onClick={() => { setTab(t.id); setPicked(new Set()); setOpen(null); }}>{t.label}</button>)}</div>
      {open && !form && <BillPanel key={open} id={open} me={me} onChanged={() => void load()} onEdit={(b) => setForm({ existing: b })} />}
      {tab === "to_pay" && me.can.includes("books:post") && picked.size > 0 && (
        <div className="panel row" style={{ margin: "1rem 0", flexWrap: "wrap" }}>
          <strong>Pay {picked.size} {picked.size === 1 ? "bill" : "bills"}, {dollars(pickedTotal)}</strong>
          <label className="row">on<input type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} /></label>
          <span className="muted small">from the Operating account, one payment per supplier.</span><span className="grow" />
          <button className="primary" onClick={() => void payPicked()}>Record payment</button>
        </div>
      )}
      {!list ? <p className="muted">Loading…</p> : list.bills.length === 0 ? <p className="muted">No bills here.</p> : (
        <div className="table-scroll"><table style={{ marginTop: "1rem" }}>
          <thead><tr>{tab === "to_pay" && me.can.includes("books:post") && <th />}<th>Supplier</th><th>Bill</th><th>Dated</th><th>Due</th><th style={{ textAlign: "right" }}>Amount</th><th>Status</th></tr></thead>
          <tbody>{list.bills.map((b) => (
            <tr key={b.id} style={{ cursor: "pointer" }} onClick={() => { setForm(null); setOpen(b.id); }}>
              {tab === "to_pay" && me.can.includes("books:post") && <td onClick={(e) => e.stopPropagation()}>{payable(b) && <label className="tap"><input type="checkbox" aria-label={`Pay ${b.number}`} checked={picked.has(b.id)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(b.id); else n.delete(b.id); setPicked(n); }} /></label>}</td>}
              <td>{b.supplierName}</td>
              <td>{b.number ?? "–"}{b.reference ? <span className="muted small"> · {b.reference}</span> : null}</td>
              <td>{day(b.billDate)}</td><td>{b.dueOn ? day(b.dueOn) : "–"}</td>
              <td style={{ textAlign: "right" }}>{dollars(b.totalCents)}</td>
              <td><span className={`status ${CLASS[b.status]}`}>{LABEL[b.status]}</span>{b.duplicates.length > 0 && b.status === "needs_approval" ? <span className="status rejected" style={{ marginLeft: ".3rem" }}>Possible duplicate</span> : null}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}

/** The phone screen: bills waiting on you, one card each, to approve or send back. */
export function ApproveBillsScreen({ me }: { me: Me }) {
  const [list, setList] = useState<BillList | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => { try { setList(await bills.list("inbox")); } catch (e) { setError(message(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const mine = (list?.bills ?? []).filter((b) => b.status === "needs_approval" && !b.cannotApprove);
  const others = (list?.bills ?? []).filter((b) => b.status === "needs_approval" && b.cannotApprove);
  return (
    <div style={{ maxWidth: "34rem", display: "grid", gap: "1rem" }}>
      <h1 style={{ margin: 0 }}>Approve bills</h1>
      <p className="muted" style={{ margin: 0 }}>{list ? (mine.length ? `${mine.length} waiting on you, ${dollars(mine.reduce((t, b) => t + b.totalCents, 0))}.` : "Nothing is waiting on you.") : "Loading…"}</p>
      {error && <p role="alert" className="error">{error}</p>}
      <Suggestions screen="approve-bills" />
      {mine.map((b) => <BillPanel key={`${b.id}-${b.version}`} id={b.id} me={me} compact onChanged={() => void load()} />)}
      {others.length > 0 && <p className="muted small">{others.length} more waiting on someone else (you entered them, or they need a partner).</p>}
    </div>
  );
}
