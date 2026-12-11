// Bills, as the canvas draws them (B4 slice 7): an inbox of bill cards on the
// left and the open bill on the right, with its invoice, details, checks and
// the approval buttons. On a phone, Bills takes the canvas's "Approve a bill"
// layout for the bills waiting on you (decision 43), then the list. The rules
// are decision 21's: whoever entered a bill never approves it, over $500 needs
// a partner or owner, a possible duplicate is approved only on purpose, and
// approving posts it.

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, bills, books, type BillDetail, type BillFields, type BillList, type BillRow, type BillStatus, type BookAccount, type Me, type Supplier } from "./api";
import { wholeMoney } from "./clientRate";
import { day, dollars, todayIso } from "./InvoicesScreen";
import { Icon } from "./icons";
import { Card, PageHead, Pill, StatCard, type Tone } from "./kit";
import { formLineCents, lineShown, linesProblem } from "./money";
import { useNarrow } from "./narrow";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const LABEL: Record<BillStatus, string> = {
  draft: "Not sent", sent_back: "Sent back", needs_approval: "Needs approval", to_pay: "Approved", late: "Overdue", part_paid: "Part paid", paid: "Paid", voided: "Voided",
};
const TONE: Record<BillStatus, Tone> = { draft: "gray", sent_back: "red", needs_approval: "amber", to_pay: "green", late: "red", part_paid: "amber", paid: "green", voided: "gray" };
const shortDay = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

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

/** The bill, its checks and what can be done with it: the right-hand pane on a desk, the "Approve a bill" card on a phone. */
export function BillPanel({ id, me, onChanged, onEdit, supplierType = null, phone = false, onNext }: {
  id: string; me: Me; onChanged: () => void; onEdit?: (b: BillDetail) => void; supplierType?: string | null; phone?: boolean; onNext?: () => void;
}) {
  const [b, setB] = useState<BillDetail | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { setB(await bills.get(id)); } catch (e) { setError(message(e)); } }, [id]);
  useEffect(() => { void load(); }, [load]);
  if (!b) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  async function run(f: () => Promise<unknown>) { setError(""); setBusy(true); try { await f(); setNote(null); await load(); onChanged(); } catch (e) { setError(message(e)); } finally { setBusy(false); } }
  const waiting = b.status === "needs_approval";
  const coding = [...new Set(b.lines.map((l) => l.accountName).filter(Boolean))].join(", ") || "Not coded";
  const approve = waiting && !b.cannotApprove;
  const buttons = note === null && (
    <div className={phone ? "phone-actions" : "row bill-actions"}>
      {approve && b.duplicates.length === 0 && <button className="primary" disabled={busy} onClick={() => run(() => bills.approve(b.id, b.version))}>Approve {wholeMoney(b.totalCents)}</button>}
      {approve && b.duplicates.length > 0 && <button className="primary" disabled={busy} onClick={() => { if (confirm("Approve it even though it may be a duplicate? This is recorded.")) void run(() => bills.approve(b.id, b.version, true)); }}>Approve {wholeMoney(b.totalCents)} anyway</button>}
      {waiting && me.can.includes("books:draft") && <button className="secondary" disabled={busy} onClick={() => setNote("")}>Send back</button>}
      {(b.status === "sent_back" || b.status === "draft") && me.can.includes("books:draft") && onEdit && <button className="primary" onClick={() => onEdit(b)}>Fix it</button>}
      {(b.status === "sent_back" || b.status === "draft") && me.can.includes("books:draft") && <button className="secondary" disabled={busy} onClick={() => run(() => bills.resubmit(b.id, b.version))}>Send for approval again</button>}
      {b.status === "to_pay" && me.can.includes("books:approve_bill") && b.payments.length === 0 && <button className="secondary" disabled={busy} onClick={() => run(() => bills.undo(b.id, b.version))}>Undo approval</button>}
      {phone && onNext && <button className="secondary" onClick={onNext}>Next bill</button>}
    </div>
  );
  const sendBack = note !== null && (
    <form className="why" onSubmit={(e) => { e.preventDefault(); void run(() => bills.sendBack(b.id, b.version, note)); }}>
      <label>Why is it going back?<input autoFocus required maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <div className="row"><button className="primary" disabled={busy}>Send back</button><button type="button" className="link" onClick={() => setNote(null)}>Cancel</button></div>
    </form>
  );
  const duplicateCards = b.duplicates.map((d) => (
    <section key={d.id} className="suggestion dup-card" aria-label="Possible duplicate">
      <div className="suggestion-top">
        <span className="suggestion-icon" aria-hidden="true"><Icon name="sparkle" size={15} color="#fff" /></span>
        <div className="suggestion-text">
          <b className="suggestion-title">Possible duplicate</b>
          <div className="suggestion-body">{d.number ?? "A bill not yet approved"} for {dollars(d.totalCents)}{d.status === "paid" ? " was paid" : ""}, dated {day(d.billDate)}{d.reference ? `, their bill ${d.reference}` : ""}.</div>
        </div>
      </div>
      <p className="suggestion-because"><b>Because</b> {d.reason}</p>
    </section>
  ));

  if (phone) return (
    <div className="phone-bill">
      <section className="kit-card" aria-label={`${b.supplierName} bill`}>
        <div className="phone-bill-top"><span className="phone-bill-amount">{wholeMoney(b.totalCents)}</span><Pill tone={TONE[b.status]}>{LABEL[b.status]}</Pill></div>
        <p className="muted" style={{ margin: 0 }}>{b.supplierName}{b.dueOn ? `, due ${shortDay(b.dueOn)}` : ""}</p>
        <dl className="bill-facts">
          <div><dt>Coding</dt><dd>{coding}</dd></div>
          <div><dt>Entered by</dt><dd>{b.enteredByName}</dd></div>
          {b.number && <div><dt>Bill</dt><dd>{b.number}</dd></div>}
          {b.reference && <div><dt>Their bill</dt><dd>{b.reference}</dd></div>}
        </dl>
        {b.sentBackNote && <p className="error" style={{ margin: 0 }}>{b.sentBackNote}</p>}
        {waiting && b.cannotApprove && <p className="muted small" style={{ margin: 0 }}>{b.cannotApprove}</p>}
      </section>
      {duplicateCards}
      {error && <p role="alert" className="error">{error}</p>}
      {sendBack}
      {buttons}
    </div>
  );

  return (
    <section className="kit-card bill-detail" aria-label="Bill">
      <div className="bill-head">
        <div>
          <h2>{supplierType ? `${supplierType} bill` : `${b.supplierName} bill`}{b.number ? ` ${b.number}` : ""}</h2>
          <p className="muted small" style={{ margin: 0 }}>Dated {day(b.billDate)}, entered by {b.enteredByName}{b.approvedByName ? `, approved by ${b.approvedByName}` : ""}{b.paidOn ? `, paid ${day(b.paidOn)}` : ""}</p>
        </div>
        <Pill tone={TONE[b.status]}>{LABEL[b.status]}</Pill>
      </div>
      <div className="bill-grid">
        <div className="bill-invoice">
          <h3>Invoice</h3>
          <p className="muted small" style={{ margin: 0 }}>{b.supplierName}</p>
          <ul>{b.lines.map((l, i) => <li key={i}><span>{l.description}<span className="muted small"> · {l.quantity} × {l.unitPrice}</span></span><span>{dollars(l.amountCents)}</span></li>)}</ul>
          <div className="bill-total"><span>Total due</span><span>{dollars(b.totalCents)}</span></div>
        </div>
        <dl className="bill-facts">
          <div><dt>Supplier</dt><dd>{b.supplierName}</dd></div>
          <div><dt>Their bill</dt><dd>{b.reference ?? "None"}</dd></div>
          <div><dt>Due date</dt><dd>{b.dueOn ? day(b.dueOn) : "None"}</dd></div>
          <div><dt>Coding</dt><dd>{coding}</dd></div>
        </dl>
      </div>
      {b.memo && <p style={{ margin: 0 }}>{b.memo}</p>}
      {b.sentBackNote && <p className="error" style={{ margin: 0 }}>{b.sentBackNote}</p>}
      {(waiting || b.duplicates.length > 0) && (
        <div className="bill-checks">
          <h3>Checks</h3>
          <ul>
            {b.duplicates.length === 0
              ? <li className="ok"><Icon name="check" size={16} color="#16A34A" /><span>No duplicate: no other bill like it from this supplier</span></li>
              : b.duplicates.map((d) => <li key={d.id} className="warn"><Icon name="alert" size={16} color="#D97706" /><span>Possible duplicate of {d.number ?? "a bill not yet approved"}{d.status === "paid" ? ", paid" : ""}<span className="muted small">{d.reason}</span></span></li>)}
            <li className="ok"><Icon name="check" size={16} color="#16A34A" /><span>{b.approvalTier === "partner" ? "Over $500, so an owner or partner must approve" : "$500 or less, so any member can approve"}<span className="muted small">{b.enteredByName} entered it, so {b.enteredByName} cannot approve it.</span></span></li>
          </ul>
          {waiting && b.cannotApprove && <p className="muted small" style={{ margin: 0 }}>{b.cannotApprove}</p>}
        </div>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      {sendBack}
      {buttons}
      {b.posting.length > 0 && (
        <>
          <p className="small" style={{ margin: 0 }}>{b.approvedByName ? `Approved by ${b.approvedByName}. ` : ""}Posted: {b.posting.map((p) => `${p.accountName} ${dollars(p.debitCents || p.creditCents)} ${p.debitCents ? "debit" : "credit"}`).join(", ")}.</p>
          <div className="table-scroll"><table><thead><tr><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
            <tbody>{b.posting.map((p, i) => <tr key={i}><td>{p.accountCode} {p.accountName}</td><td className="num">{p.debitCents ? dollars(p.debitCents) : ""}</td><td className="num">{p.creditCents ? dollars(p.creditCents) : ""}</td></tr>)}</tbody></table></div>
        </>
      )}
      {b.history.length > 0 && (
        <ul className="muted small" style={{ margin: 0 }}>{b.history.map((h, i) => (
          <li key={i}>{new Date(h.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} · {
            h.kind === "entered" ? `Entered by ${h.actorName}` : h.kind === "approved" ? `Approved and posted by ${h.actorName}` : h.kind === "sent_back" ? `Sent back by ${h.actorName}: ${h.note}`
              : h.kind === "undone" ? `Approval undone by ${h.actorName}` : `Approved as not a duplicate by ${h.actorName}`}</li>
        ))}</ul>
      )}
    </section>
  );
}

const TABS = [{ id: "inbox", label: "Inbox" }, { id: "to_pay", label: "To pay" }, { id: "paid", label: "Paid" }, { id: "", label: "All" }];

export function BillsScreen({ me, startNew = false, openFirst = null }: { me: Me; startNew?: boolean; openFirst?: string | null }) {
  const phone = useNarrow();
  const [tab, setTab] = useState("inbox");
  const [list, setList] = useState<BillList | null>(null);
  const [inbox, setInbox] = useState<BillList | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(openFirst);
  const [form, setForm] = useState<{ existing: BillDetail | null } | null>(startNew && me.can.includes("books:draft") ? { existing: null } : null);
  const [accounts, setAccounts] = useState<BookAccount[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [payDate, setPayDate] = useState(todayIso());
  const [runId, setRunId] = useState(() => crypto.randomUUID());
  const [skip, setSkip] = useState(0);
  const load = useCallback(async () => {
    try {
      const [l, i] = await Promise.all([bills.list(tab || undefined), tab === "inbox" ? null : bills.list("inbox")]);
      setList(l); setInbox(i ?? l);
    } catch (e) { setError(message(e)); }
  }, [tab]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    void books.accounts().then((a) => setAccounts(a.expense)).catch(() => {});
    void bills.suppliers().then(setSuppliers).catch(() => {});
  }, []);
  const typeOf = (sid: string | null) => suppliers.find((x) => x.id === sid)?.type ?? null;
  const payable = (b: BillRow) => b.status === "to_pay" || b.status === "late" || b.status === "part_paid";
  const pickedTotal = (list?.bills ?? []).filter((b) => picked.has(b.id)).reduce((t, b) => t + b.openCents, 0);
  const canPayRun = tab === "to_pay" && me.can.includes("books:post");
  // The bill shown on a desk: the one picked, else the first in the list (the canvas always shows one).
  const shown = open ?? (phone ? null : list?.bills[0]?.id ?? null);
  // On a phone: the bills waiting on you, one at a time (decision 43).
  const mine = (inbox?.bills ?? []).filter((b) => b.status === "needs_approval" && !b.cannotApprove);
  const current = mine.length ? mine[skip % mine.length]! : null;
  async function payPicked() {
    setError("");
    try { await bills.pay(runId, payDate, [...picked]); setPicked(new Set()); setRunId(crypto.randomUUID()); await load(); } catch (e) {
      // The next try is a new run, and the list shows what is really still to pay.
      setError(message(e)); setRunId(crypto.randomUUID()); await load();
    }
  }
  const inboxTotal = (inbox?.bills ?? []).reduce((t, b) => t + b.totalCents, 0);
  const tabLabel = TABS.find((t) => t.id === tab)!.label;

  return (
    <>
      {phone && current && !form ? (
        <>
          <PageHead title="Approve a bill" subtitle={mine.length > 1 ? `Waiting on you, ${(skip % mine.length) + 1} of ${mine.length}` : "Waiting on you"} />
          <BillPanel key={`${current.id}-${current.version}`} id={current.id} me={me} phone onChanged={() => void load()} {...(mine.length > 1 ? { onNext: () => setSkip(skip + 1) } : {})} />
          <h2 className="below-mock">All bills</h2>
        </>
      ) : (
        <PageHead title="Bills" subtitle={inbox ? `${inbox.bills.length} in the inbox, ${wholeMoney(inboxTotal)} in total. Nothing posts until a bill is approved.` : " "}
          actions={me.can.includes("books:draft") && <button className="primary" onClick={() => { setOpen(null); setForm({ existing: null }); }}><Icon name="plus" size={16} />Enter a bill</button>} />
      )}
      {phone && current && !form && me.can.includes("books:draft") && <button className="secondary wide" style={{ marginBottom: 12 }} onClick={() => { setOpen(null); setForm({ existing: null }); }}><Icon name="plus" size={16} />Enter a bill</button>}
      {error && <p role="alert" className="error">{error}</p>}
      {form && <BillForm existing={form.existing} accounts={accounts} suppliers={suppliers} canAddSupplier={me.can.includes("books:post")}
        onSupplier={(s) => setSuppliers([...suppliers, s].sort((a, b) => a.name.localeCompare(b.name)))} onCancel={() => setForm(null)} onSaved={(b) => { setForm(null); setOpen(b.id); void load(); }} />}
      <div className="tabs" role="tablist">{TABS.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} className={`tab${tab === t.id ? " on" : ""}`} onClick={() => { setTab(t.id); setPicked(new Set()); setOpen(null); }}>{t.label}</button>)}</div>
      {canPayRun && picked.size > 0 && (
        <div className="panel row" style={{ margin: "0 0 1rem", flexWrap: "wrap" }}>
          <strong>Pay {picked.size} {picked.size === 1 ? "bill" : "bills"}, {dollars(pickedTotal)}</strong>
          <label className="row">on<input type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} /></label>
          <span className="muted small">from the Operating account, one payment per supplier.</span><span className="grow" />
          <button className="primary" onClick={() => void payPicked()}>Record payment</button>
        </div>
      )}
      {!list ? <p className="muted">Loading…</p> : (
        <div className="bills-split">
          <Card title={tabLabel} subtitle={`${list.bills.length} ${list.bills.length === 1 ? "bill" : "bills"}`} className="bill-inbox">
            {list.bills.length === 0 ? <p className="muted" style={{ margin: 0 }}>No bills here.</p> : (
              <ul className="bill-cards">{list.bills.map((b) => (
                <li key={b.id} className={b.id === shown && !form ? "on" : ""}>
                  {canPayRun && payable(b) && <label className="tap bill-pick"><input type="checkbox" aria-label={`Pay ${b.number}`} checked={picked.has(b.id)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(b.id); else n.delete(b.id); setPicked(n); }} /></label>}
                  <button type="button" aria-current={b.id === shown ? "true" : undefined} onClick={() => { setForm(null); setOpen(b.id); }}>
                    <span className="bc-top"><strong>{typeOf(b.supplierId) ? `${typeOf(b.supplierId)}, ${b.supplierName}` : b.supplierName}</strong><strong>{wholeMoney(b.totalCents)}</strong></span>
                    <span className="muted small">{b.number ?? "No number until approved"}{b.dueOn ? `, due ${shortDay(b.dueOn)}` : ""}</span>
                    <span className="bc-pills"><Pill tone={TONE[b.status]}>{LABEL[b.status]}</Pill>{b.duplicates.length > 0 && b.status === "needs_approval" && <Pill tone="red">Possible duplicate</Pill>}</span>
                  </button>
                </li>
              ))}</ul>
            )}
          </Card>
          <div className="bill-side">
            {shown && !form && <BillPanel key={shown} id={shown} me={me} supplierType={typeOf(list.bills.find((b) => b.id === shown)?.supplierId ?? null)} onChanged={() => void load()} onEdit={(b) => setForm({ existing: b })} />}
            <Suggestions screen="bills" onOpen={(id) => { setForm(null); setOpen(id); }} />
          </div>
        </div>
      )}
      {list && (
        <div className="stat-grid below-mock">
          <StatCard label="Needs approval" value={wholeMoney(list.needsApprovalCents)} note={`${list.needsApprovalCount} ${list.needsApprovalCount === 1 ? "bill" : "bills"}`} noteTone={list.needsApprovalCount ? "amber" : "gray"} />
          <StatCard label="We owe (approved)" value={wholeMoney(list.toPayCents)} />
          <StatCard label="Overdue" value={wholeMoney(list.lateCents)} noteTone={list.lateCents ? "red" : "gray"} note={list.lateCents ? "Pay from To pay" : "Nothing overdue"} />
        </div>
      )}
    </>
  );
}
