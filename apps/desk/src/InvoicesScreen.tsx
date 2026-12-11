import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { ApiError, books, customers as customersApi, invoices, type BookAccount, type Customer, type InvoiceDetail, type InvoiceFields, type InvoiceList, type InvoiceStatus, type Me } from "./api";
import { formLineCents, lineShown, linesProblem } from "./money";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
export const dollars = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const day = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
import { todayIso } from "./today";
import { useGo } from "./go";
import { Icon } from "./icons";
import { PageHead, Pill, type Tone } from "./kit";
import { Suggestions } from "./Suggestions";
export { todayIso };
/** "1,234.5" → 123450 cents, exactly; null if it isn't an amount. */
export function toCents(text: string): number | null {
  const t = text.replace(/[$,\s]/g, "");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(t)) return null;
  const [whole, frac = ""] = t.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}
export const STATUS_LABEL: Record<InvoiceStatus, string> = { draft: "Draft", owed: "Owed", late: "Late", part_paid: "Part paid", paid: "Paid", voided: "Voided" };
const STATUS_CLASS: Record<InvoiceStatus, string> = { draft: "", owed: "open", late: "rejected", part_paid: "submitted", paid: "approved", voided: "" };

interface LineDraft { accountId: string; description: string; quantity: string; unitPrice: string }

function InvoiceForm({ existing, accounts, companies, onCancel, onSaved }: {
  existing: InvoiceDetail | null; accounts: BookAccount[]; companies: Customer[]; onCancel: () => void; onSaved: (i: InvoiceDetail) => void;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [customerId, setCustomerId] = useState(existing?.customerId ?? "");
  const [issuedOn, setIssuedOn] = useState(existing?.issuedOn ?? todayIso());
  const [dueOn, setDueOn] = useState(existing?.dueOn ?? "");
  const [reference, setReference] = useState(existing?.reference ?? "");
  const [memo, setMemo] = useState(existing?.memo ?? "");
  const blank = (): LineDraft => ({ accountId: accounts[0]?.id ?? "", description: "", quantity: "1", unitPrice: "" });
  const [lines, setLines] = useState<LineDraft[]>(existing ? existing.lines.map((l) => ({ accountId: l.accountId ?? "", description: l.description, quantity: l.quantity, unitPrice: l.unitPrice })) : [blank()]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const total = lines.reduce((t, l) => t + formLineCents(l.quantity, l.unitPrice), 0);
  const problem = linesProblem(lines);
  const byAccount = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of lines) m.set(l.accountId, (m.get(l.accountId) ?? 0) + formLineCents(l.quantity, l.unitPrice));
    return [...m.entries()].filter(([, v]) => v > 0);
  }, [lines]);
  const setLine = (i: number, k: keyof LineDraft, v: string) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    const f: InvoiceFields = { customerId, issuedOn, dueOn: dueOn || null, reference: reference || null, memo: memo || null, lines };
    setBusy(true);
    try { onSaved(existing ? await invoices.updateDraft(existing.id, existing.version, f) : await invoices.createDraft(id, f)); } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  return (
    <form className="panel" onSubmit={submit} style={{ display: "grid", gap: ".7rem" }}>
      <h2 style={{ margin: 0 }}>{existing ? "Edit draft invoice" : "New invoice"}</h2>
      <div className="grid4">
        <label>Customer<select required value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
          <option value="">Pick a customer</option>
          {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select></label>
        <label>Invoice date<input type="date" required value={issuedOn} onChange={(e) => setIssuedOn(e.target.value)} /></label>
        <label>Due<input type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} /></label>
        <label>Reference<input maxLength={100} value={reference} placeholder="PO number" onChange={(e) => setReference(e.target.value)} /></label>
      </div>
      <p className="muted small" style={{ margin: 0 }}>Leave the due date empty to use the customer's payment terms.</p>
      <div className="table-scroll"><table>
        <thead><tr><th>Revenue account</th><th>Description</th><th>Qty</th><th>Price</th><th style={{ textAlign: "right" }}>Amount</th><th /></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td><select value={l.accountId} onChange={(e) => setLine(i, "accountId", e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></td>
              <td><input required maxLength={500} value={l.description} onChange={(e) => setLine(i, "description", e.target.value)} /></td>
              <td><input required inputMode="decimal" aria-label={`Line ${i + 1} quantity`} value={l.quantity} onChange={(e) => setLine(i, "quantity", e.target.value)} style={{ width: "4.5rem" }} /></td>
              <td><input required inputMode="decimal" aria-label={`Line ${i + 1} price`} value={l.unitPrice} placeholder="150.00" onChange={(e) => setLine(i, "unitPrice", e.target.value)} style={{ width: "6.5rem" }} /></td>
              <td style={{ textAlign: "right" }}>{lineShown(l.quantity, l.unitPrice, dollars)}</td>
              <td>{lines.length > 1 && <button type="button" className="link" onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</button>}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      <div className="row"><button type="button" className="secondary" onClick={() => setLines([...lines, blank()])}>Add a line</button><span className="grow" /><strong>Total {dollars(total)}</strong></div>
      <label>Note on the invoice<input maxLength={1000} value={memo} onChange={(e) => setMemo(e.target.value)} /></label>
      <div className="why panel" style={{ background: "#f8fafc" }}>
        <strong>What it posts when you create it</strong>
        <div className="row-end"><span>Accounts receivable</span><span>{dollars(total)} debit</span></div>
        {byAccount.map(([a, v]) => <div key={a} className="row-end"><span>{accounts.find((x) => x.id === a)?.name ?? "Revenue"}</span><span>{dollars(v)} credit</span></div>)}
        <span className="muted small">A new journal. It can be voided (reversed), never edited. Saving a draft posts nothing.</span>
      </div>
      {problem && <p role="alert" className="error">{problem}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary" disabled={busy || !!problem}>Save draft</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function InvoicePanel({ id, me, onChanged, onEdit, onGone }: { id: string; me: Me; onChanged: () => void; onEdit: (i: InvoiceDetail) => void; onGone: () => void }) {
  const [inv, setInv] = useState<InvoiceDetail | null>(null);
  const [error, setError] = useState("");
  const [pay, setPay] = useState<{ id: string; date: string; amount: string; reference: string } | null>(null);
  const load = useCallback(async () => { try { setInv(await invoices.get(id)); } catch (e) { setError(message(e)); } }, [id]);
  useEffect(() => { void load(); }, [load]);
  if (!inv) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  const canDraft = me.can.includes("books:draft"), canPost = me.can.includes("books:post");
  async function run(f: () => Promise<unknown>, after: () => void = () => {}) {
    setError("");
    try { await f(); after(); await load(); onChanged(); } catch (e) { setError(message(e)); }
  }
  async function recordPayment(e: FormEvent) {
    e.preventDefault();
    if (!pay) return;
    const cents = toCents(pay.amount);
    if (cents === null || cents <= 0) { setError("Enter the amount paid, such as 1,275.00."); return; }
    await run(() => invoices.receivePayment(inv!.id, { id: pay.id, date: pay.date, amountCents: cents, ...(pay.reference ? { reference: pay.reference } : {}) }), () => setPay(null));
  }
  const open = inv.status === "owed" || inv.status === "late" || inv.status === "part_paid";
  return (
    <div className="panel" style={{ display: "grid", gap: ".6rem" }}>
      <div className="row"><h2 style={{ margin: 0 }}>{inv.number ?? "Draft invoice"}</h2><span className={`status ${STATUS_CLASS[inv.status]}`}>{STATUS_LABEL[inv.status]}</span><span className="grow" /><strong>{dollars(inv.totalCents)}</strong></div>
      <p className="muted small" style={{ margin: 0 }}>
        {inv.customerName} · issued {day(inv.issuedOn)}{inv.dueOn ? ` · due ${day(inv.dueOn)}` : ""}{inv.daysLate ? ` · ${inv.daysLate} days late` : ""}
        {inv.paidOn ? ` · paid ${day(inv.paidOn)}` : ""}{inv.reference ? ` · ref ${inv.reference}` : ""} · drafted by {inv.createdByName ?? "someone"}
      </p>
      {inv.memo && <p style={{ margin: 0 }}>{inv.memo}</p>}
      <div className="table-scroll"><table>
        <thead><tr><th>Description</th><th>Account</th><th>Qty</th><th>Price</th><th style={{ textAlign: "right" }}>Amount</th></tr></thead>
        <tbody>{inv.lines.map((l, i) => <tr key={i}><td>{l.description}</td><td>{l.accountName}</td><td>{l.quantity}</td><td>{l.unitPrice}</td><td style={{ textAlign: "right" }}>{dollars(l.amountCents)}</td></tr>)}</tbody>
      </table></div>
      {inv.posting.length > 0 && (
        <>
          <h3 style={{ margin: ".4rem 0 0" }}>Posted to the ledger</h3>
          <div className="table-scroll"><table>
            <thead><tr><th>Account</th><th style={{ textAlign: "right" }}>Debit</th><th style={{ textAlign: "right" }}>Credit</th></tr></thead>
            <tbody>{inv.posting.map((p, i) => <tr key={i}><td>{p.accountCode} {p.accountName}</td><td style={{ textAlign: "right" }}>{p.debitCents ? dollars(p.debitCents) : ""}</td><td style={{ textAlign: "right" }}>{p.creditCents ? dollars(p.creditCents) : ""}</td></tr>)}</tbody>
          </table></div>
          {inv.status === "voided" && <p className="muted small" style={{ margin: 0 }}>Voided: the journal above was reversed by a second journal. Its number stays used.</p>}
        </>
      )}
      {inv.payments.length > 0 && (
        <div><h3 style={{ margin: ".4rem 0" }}>Payments</h3>
          <ul style={{ margin: 0 }}>{inv.payments.map((p, i) => <li key={i}>{day(p.date)} · {dollars(p.amountCents)}</li>)}</ul>
          {open && <p className="muted small">Still owed {dollars(inv.openCents)}.</p>}
        </div>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      {pay && (
        <form className="why" onSubmit={recordPayment}>
          <div className="grid4">
            <label>Paid on<input type="date" required value={pay.date} onChange={(e) => setPay({ ...pay, date: e.target.value })} /></label>
            <label>Amount ($)<input required inputMode="decimal" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></label>
            <label>Reference<input maxLength={100} value={pay.reference} placeholder="Check or ACH number" onChange={(e) => setPay({ ...pay, reference: e.target.value })} /></label>
          </div>
          <p className="muted small" style={{ margin: 0 }}>Posts: Operating account debit, Accounts receivable credit.</p>
          <div className="row"><button className="primary">Record payment</button><button type="button" className="link" onClick={() => setPay(null)}>Cancel</button></div>
        </form>
      )}
      {!pay && (
        <div className="row" style={{ flexWrap: "wrap" }}>
          {inv.status === "draft" && canPost && <button className="primary" onClick={() => run(() => invoices.create(inv.id, inv.version))}>Create invoice</button>}
          {inv.status === "draft" && canDraft && <button className="secondary" onClick={() => onEdit(inv)}>Edit</button>}
          {inv.status === "draft" && canDraft && <button className="link" onClick={() => run(() => invoices.deleteDraft(inv.id, inv.version), onGone)}>Delete draft</button>}
          {inv.status === "draft" && !canPost && <span className="muted small">A partner or owner creates it.</span>}
          {open && canPost && <button className="primary" onClick={() => setPay({ id: crypto.randomUUID(), date: todayIso(), amount: (inv.openCents / 100).toFixed(2), reference: "" })}>Record payment</button>}
          {open && canPost && inv.payments.length === 0 && <button className="link" onClick={() => { if (confirm(`Void ${inv.number}? This reverses its journal and can't be undone.`)) void run(() => invoices.void(inv.id, inv.version)); }}>Void</button>}
        </div>
      )}
    </div>
  );
}

const TABS: { id: string; label: string }[] = [{ id: "", label: "All" }, { id: "draft", label: "Draft" }, { id: "owed", label: "Owed" }, { id: "paid", label: "Paid" }];
const shortDay = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const between = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** The Status pill, in the canvas's words where the ledger's state allows. */
function statusPill(i: InvoiceList["invoices"][number]): { text: string; tone: Tone } {
  if (i.status === "draft") return { text: "Draft", tone: "gray" };
  if (i.status === "voided") return { text: "Voided", tone: "gray" };
  if (i.status === "paid") return { text: i.paidOn ? `Paid ${shortDay(i.paidOn)}` : "Paid", tone: "green" };
  if (i.status === "late") return { text: `${i.daysLate} ${i.daysLate === 1 ? "day" : "days"} late`, tone: "red" };
  if (i.status === "part_paid") return { text: `Part paid, ${dollars(i.openCents)} owed`, tone: "amber" };
  return { text: "Sent", tone: "indigo" };
}

/**
 * "Taper expects payment": the due date moved by how late this customer usually
 * pays (its last invoices paid in full, three or more; a plain average, not a
 * forecast model), never earlier than today. Paid invoices say how late they were.
 */
export function expectsPayment(i: InvoiceList["invoices"][number], today: string, usual: number | null): { text: string; tone: Tone | null } {
  if (i.status === "draft") return { text: "After you send it", tone: null };
  if (i.status === "voided") return { text: "–", tone: null };
  if (i.status === "paid") {
    if (!i.paidOn || !i.dueOn) return { text: "Paid", tone: null };
    const late = between(i.dueOn, i.paidOn);
    return { text: late > 0 ? `Paid ${late} ${late === 1 ? "day" : "days"} late` : "Paid on time", tone: null };
  }
  if (!i.dueOn) return { text: "No due date", tone: null };
  if (usual === null) return i.dueOn >= today ? { text: shortDay(i.dueOn), tone: "green" } : { text: "Not known yet", tone: null };
  const on = addDays(i.dueOn, usual) < today ? today : addDays(i.dueOn, usual);
  const late = between(i.dueOn, on);
  return { text: late > 0 ? `${on === today ? "Today" : shortDay(on)}, ${late} ${late === 1 ? "day" : "days"} late` : shortDay(on), tone: late > 0 ? "amber" : "green" };
}

export function InvoicesScreen({ me, startNew = false, openFirst = null, customerFirst = null }: { me: Me; startNew?: boolean; openFirst?: string | null; customerFirst?: string | null }) {
  const go = useGo();
  const [tab, setTab] = useState("");
  const [customer, setCustomer] = useState(customerFirst ?? "");
  const [list, setList] = useState<InvoiceList | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(openFirst);
  const [form, setForm] = useState<{ existing: InvoiceDetail | null } | null>(startNew && me.can.includes("books:draft") ? { existing: null } : null);
  const [accounts, setAccounts] = useState<BookAccount[]>([]);
  const [companies, setCompanies] = useState<Customer[]>([]);
  const load = useCallback(async () => { try { setList(await invoices.list(tab || undefined)); } catch (e) { setError(message(e)); } }, [tab]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    void books.accounts().then((a) => setAccounts(a.revenue)).catch(() => {});
    void customersApi.list().then(setCompanies).catch(() => {});
  }, []);
  const shown = (list?.invoices ?? []).filter((i) => !customer || i.customerId === customer);
  const usual = new Map((list?.paysLate ?? []).map((p) => [p.customerId, p.avgDaysLate]));
  const named = customer ? companies.find((c) => c.id === customer)?.name ?? (list?.invoices.find((i) => i.customerId === customer)?.customerName ?? "this customer") : null;
  return (
    <>
      <PageHead title="Invoices" subtitle={list ? `${dollars(list.owedCents)} owed, ${dollars(list.lateCents)} of it late` : " "}
        actions={<>
          {me.can.includes("books:draft") && list && list.lateCents > 0 && <button className="secondary" onClick={() => go?.("collections")}><Icon name="mail" size={16} />Send reminders</button>}
          {me.can.includes("books:draft") && <button className="primary" onClick={() => { setOpen(null); setForm({ existing: null }); }}><Icon name="plus" size={16} />New invoice</button>}
        </>} />
      {error && <p role="alert" className="error">{error}</p>}
      {form && <InvoiceForm existing={form.existing} accounts={accounts} companies={companies} onCancel={() => setForm(null)} onSaved={(i) => { setForm(null); setOpen(i.id); void load(); }} />}
      <Suggestions screen="invoices" onOpen={(id) => { setForm(null); setOpen(id); }} />
      <div className="chip-bar">
        <div className="chip-tabs" role="tablist" aria-label="Which invoices">{TABS.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} className={`chip-tab${tab === t.id ? " on" : ""}`} onClick={() => { setTab(t.id); setOpen(null); }}>{t.label}</button>)}</div>
        <label className="chip-select row">Customer
          <select value={customer} onChange={(e) => { setCustomer(e.target.value); setOpen(null); }}>
            <option value="">All customers</option>
            {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <span className="grow" />
        {list && <span className="muted small">Average days to get paid: {list.avgDaysToPay ?? "–"}</span>}
      </div>
      {open && !form && <InvoicePanel key={open} id={open} me={me} onChanged={() => void load()} onEdit={(i) => setForm({ existing: i })} onGone={() => setOpen(null)} />}
      {!list ? <p className="muted">Loading…</p> : shown.length === 0 ? <p className="muted">{named ? `No invoices for ${named} here.` : "No invoices here yet."}</p> : (
        <div className="kit-card flush"><div className="table-scroll"><table className="invoices-table">
          <thead><tr><th>Invoice</th><th>Customer</th><th>Issued</th><th>Due</th><th className="num">Amount</th><th>Status</th><th>Taper expects payment</th><th><span className="sr-only">Act</span></th></tr></thead>
          <tbody>{shown.map((i) => {
            const st = statusPill(i);
            const ex = expectsPayment(i, list.today, i.customerId ? usual.get(i.customerId) ?? null : null);
            const action = i.status === "draft" ? "Review" : i.status === "late" && me.can.includes("books:draft") ? "Remind" : "Open";
            return (
              <tr key={i.id} onClick={() => { setForm(null); setOpen(i.id); }} style={{ cursor: "pointer" }}>
                <td className="muted nowrap">{i.number ?? "Draft"}</td>
                <td><strong>{i.customerName}</strong></td><td className="nowrap">{shortDay(i.issuedOn)}</td><td className="nowrap">{i.dueOn ? shortDay(i.dueOn) : "–"}</td>
                <td className="num"><strong>{dollars(i.totalCents)}</strong></td>
                <td><Pill tone={st.tone}>{st.text}</Pill></td>
                <td>{ex.tone ? <Pill tone={ex.tone}>{ex.text}</Pill> : <span className="muted">{ex.text}</span>}</td>
                <td onClick={(e) => e.stopPropagation()}>
                  <button className={`${action === "Review" ? "primary" : "secondary"} small-btn`} aria-label={`${action} ${i.number ?? "the draft"}`}
                    onClick={() => { if (action === "Remind") go?.("collections"); else { setForm(null); setOpen(i.id); } }}>{action}</button>
                </td>
              </tr>
            );
          })}</tbody>
        </table></div></div>
      )}
      <p className="muted small">Paid, late and owed are worked out from the ledger, never typed in. Each invoice shows what it posted to the ledger when you open it.</p>
    </>
  );
}
