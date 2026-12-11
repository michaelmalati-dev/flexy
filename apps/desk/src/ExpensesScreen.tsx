import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, books, expenses, type BookAccount, type Expense, type ExpenseList, type ExpenseStatus, type Me } from "./api";
import { day, dollars, toCents, todayIso } from "./InvoicesScreen";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const LABEL: Record<ExpenseStatus, string> = {
  draft: "Not sent", sent_back: "Sent back", needs_approval: "Needs approval", on_card: "On the card", card_paid: "Card paid", to_pay_back: "To pay back", paid_back: "Paid back", voided: "Voided",
};
const CLASS: Record<ExpenseStatus, string> = { draft: "", sent_back: "rejected", needs_approval: "submitted", on_card: "open", card_paid: "approved", to_pay_back: "open", paid_back: "approved", voided: "" };

function ExpenseForm({ me, existing, accounts, team, onCancel, onSaved }: {
  me: Me; existing: Expense | null; accounts: BookAccount[]; team: { id: string; name: string }[]; onCancel: () => void; onSaved: (e: Expense) => void;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [f, setF] = useState({
    spenderId: existing?.spenderId ?? me.user.id, date: existing?.date ?? todayIso(), description: existing?.description ?? "", accountId: existing?.accountId ?? "",
    amount: existing ? (existing.amountCents / 100).toFixed(2) : "", receipt: existing?.receipt ?? "",
    kind: (existing?.miles ? "mileage" : existing?.paidWith ?? "card") as "card" | "own" | "mileage", miles: existing?.miles ?? "",
  });
  const mileage = f.kind === "mileage";
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    const base = { spenderId: f.spenderId, date: f.date, accountId: f.accountId, description: f.description, receipt: f.receipt.trim() || null };
    let fields;
    if (mileage) {
      if (!/^\d+(\.\d{1,2})?$/.test(f.miles.trim()) || Number(f.miles) <= 0) { setError("Enter the miles driven, such as 64 or 64.5."); return; }
      fields = { ...base, miles: f.miles.trim() };
    } else {
      const cents = toCents(f.amount);
      if (cents === null || cents <= 0) { setError("Enter the amount, such as 62.00. An expense can't be negative; use a credit instead."); return; }
      fields = { ...base, amountCents: cents };
    }
    try { onSaved(existing ? await expenses.update(existing.id, existing.version, fields) : await expenses.add(id, f.kind === "card" ? "card" : "own", fields)); } catch (err) { setError(message(err)); }
  }
  return (
    <form className="panel" onSubmit={submit} style={{ display: "grid", gap: ".7rem" }}>
      <h2 style={{ margin: 0 }}>{existing ? "Fix and send for approval again" : "Add an expense"}</h2>
      <div className="grid4">
        {team.length > 1 && !existing && <label>Whose<select value={f.spenderId} onChange={(e) => setF({ ...f, spenderId: e.target.value })}>{team.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>}
        <label>Date<input type="date" required max={todayIso()} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
        {mileage
          ? <label>Miles<input required inputMode="decimal" value={f.miles} onChange={(e) => setF({ ...f, miles: e.target.value })} /></label>
          : <label>Amount ($)<input required inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>}
        <label>Account<select required={!mileage} value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}><option value="">{mileage ? "Mileage" : "Pick"}</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      </div>
      <label>{mileage ? "Where to, and why" : "What was it for"}<input required maxLength={500} value={f.description} placeholder={mileage ? "Acme site visit, Tulsa to Broken Arrow and back" : undefined} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
      {mileage && <p className="muted small" style={{ margin: 0 }}>Paid back at the mileage rate in force on the trip date (Settings). The amount is worked out when you send it.</p>}
      {!existing && (
        <fieldset className="row" style={{ border: 0, padding: 0, margin: 0, gap: "1.2rem" }}>
          <label className="row"><input type="radio" checked={f.kind === "card"} onChange={() => setF({ ...f, kind: "card" })} />Company card</label>
          <label className="row"><input type="radio" checked={f.kind === "own"} onChange={() => setF({ ...f, kind: "own" })} />Own money (Taper pays it back)</label>
          <label className="row"><input type="radio" checked={f.kind === "mileage"} onChange={() => setF({ ...f, kind: "mileage" })} />Mileage (miles driven, paid back)</label>
        </fieldset>
      )}
      <label>Receipt<input maxLength={300} value={f.receipt} placeholder="Where it is, such as hotel-dec-4.pdf" onChange={(e) => setF({ ...f, receipt: e.target.value })} /></label>
      <p className="muted small" style={{ margin: 0 }}>Someone else approves it{!mileage && toCents(f.amount) !== null && toCents(f.amount)! > 50000 ? ": over $500, a partner or owner" : ""}. Nothing posts until then.</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row"><button className="primary">Send for approval</button><button type="button" className="link" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function ExpensePanel({ e, me, onChanged, onEdit }: { e: Expense; me: Me; onChanged: () => void; onEdit: (x: Expense) => void }) {
  const [error, setError] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  async function run(f: () => Promise<unknown>) { setError(""); try { await f(); setNote(null); setReceipt(null); onChanged(); } catch (err) { setError(message(err)); } }
  const waiting = e.status === "needs_approval";
  const mine = e.spenderId === me.user.id;
  return (
    <div className="panel" style={{ display: "grid", gap: ".5rem", margin: "1rem 0" }}>
      <div className="row" style={{ flexWrap: "wrap" }}><h2 style={{ margin: 0 }}>{e.description}</h2><span className={`status ${CLASS[e.status]}`}>{LABEL[e.status]}</span><span className="grow" /><strong>{dollars(e.amountCents)}</strong></div>
      <p className="muted small" style={{ margin: 0 }}>
        {e.spenderName} · {day(e.date)} · {e.accountName} · {e.miles ? `${e.miles} miles` : e.paidWith === "card" ? "company card" : "own money"}{e.number ? ` · ${e.number}` : ""}{" · entered by "}{e.enteredByName}{e.approvedByName ? ` · approved by ${e.approvedByName}` : ""}
      </p>
      <p style={{ margin: 0 }}>{e.receipt ? `Receipt: ${e.receipt}` : <span style={{ color: "#9a3412" }}>No receipt yet.{e.paidWith === "card" ? " Card charges without one are hard to defend later." : ""}</span>}</p>
      {e.sentBackNote && <p className="error" style={{ background: "#fff7ed", color: "#9a3412" }}>{e.sentBackNote}</p>}
      {waiting && e.cannotApprove && <p className="muted small" style={{ margin: 0 }}>{e.cannotApprove}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {note !== null && (
        <form className="why" onSubmit={(ev) => { ev.preventDefault(); void run(() => expenses.sendBack(e.id, e.version, note)); }}>
          <label>Why is it going back?<input autoFocus required value={note} onChange={(ev) => setNote(ev.target.value)} /></label>
          <div className="row"><button className="primary">Send back</button><button type="button" className="link" onClick={() => setNote(null)}>Cancel</button></div>
        </form>
      )}
      {receipt !== null && (
        <form className="why" onSubmit={(ev) => { ev.preventDefault(); void run(() => expenses.setReceipt(e.id, receipt)); }}>
          <label>Receipt<input autoFocus required maxLength={300} value={receipt} placeholder="File name or where it is kept" onChange={(ev) => setReceipt(ev.target.value)} /></label>
          <div className="row"><button className="primary">Save receipt</button><button type="button" className="link" onClick={() => setReceipt(null)}>Cancel</button></div>
        </form>
      )}
      {note === null && receipt === null && (
        <div className="row" style={{ flexWrap: "wrap" }}>
          {waiting && !e.cannotApprove && <button className="primary" onClick={() => run(() => expenses.approve(e.id, e.version))}>Approve {dollars(e.amountCents)}</button>}
          {waiting && me.can.includes("books:draft") && !mine && <button className="secondary" onClick={() => setNote("")}>Send back</button>}
          {e.status === "sent_back" && (mine || me.can.includes("books:post")) && <button className="primary" onClick={() => onEdit(e)}>Fix it</button>}
          {e.status === "sent_back" && (mine || me.can.includes("books:post")) && <button className="secondary" onClick={() => run(() => expenses.resubmit(e.id, e.version))}>Send again</button>}
          {(mine || me.can.includes("books:post")) && me.can.includes("books:draft") && e.status !== "voided" && <button className="link" onClick={() => setReceipt(e.receipt ?? "")}>{e.receipt ? "Change receipt" : "Add a receipt"}</button>}
        </div>
      )}
    </div>
  );
}

const TABS = [{ id: "waiting", label: "Waiting" }, { id: "pay_back", label: "To pay back" }, { id: "card", label: "On the card" }, { id: "mine", label: "Mine" }, { id: "", label: "All" }];

export function ExpensesScreen({ me, startNew = false, openFirst = null }: { me: Me; startNew?: boolean; openFirst?: string | null }) {
  const [tab, setTab] = useState("");
  const [list, setList] = useState<ExpenseList | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(openFirst);
  const [form, setForm] = useState<{ existing: Expense | null } | null>(startNew && me.can.includes("books:draft") ? { existing: null } : null);
  const [accounts, setAccounts] = useState<BookAccount[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [runId, setRunId] = useState(() => crypto.randomUUID());
  const [payDate, setPayDate] = useState(todayIso());
  const load = useCallback(async () => { try { setList(await expenses.list(tab || undefined)); } catch (e) { setError(message(e)); } }, [tab]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void books.accounts().then((a) => setAccounts(a.expense)).catch(() => {}); }, []);
  const opened = list?.expenses.find((e) => e.id === open) ?? null;
  const canPay = me.can.includes("books:post") && (tab === "pay_back" || tab === "card");
  const payable = (e: Expense) => (tab === "card" ? e.status === "on_card" : e.status === "to_pay_back");
  async function payBack() {
    setError("");
    try {
      if (tab === "card") await expenses.payCard(runId, payDate, [...picked]); else await expenses.payBack(runId, payDate, [...picked]);
      setPicked(new Set()); setRunId(crypto.randomUUID()); await load();
    } catch (e) {
      // The next try is a new run, and the list shows what is really still owed.
      setError(message(e)); setRunId(crypto.randomUUID()); await load();
    }
  }
  return (
    <>
      <div className="row"><h1 style={{ margin: 0 }}>Expenses</h1><span className="grow" />
        {me.can.includes("books:draft") && <button className="primary" onClick={() => { setOpen(null); setForm({ existing: null }); }}>Add an expense</button>}</div>
      <p className="muted">Money the team spent for Taper. A person checks each one, and it posts only once approved.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {form && <ExpenseForm me={me} existing={form.existing} accounts={accounts} team={list?.team ?? []} onCancel={() => setForm(null)} onSaved={(e) => { setForm(null); setOpen(e.id); void load(); }} />}
      {list && (
        <div className="grid4" style={{ margin: "1rem 0" }}>
          <div className="panel"><div className="muted small">Waiting to approve</div><strong>{list.waitingCount}</strong><div className="muted small">{dollars(list.waitingCents)} in total</div></div>
          <div className="panel"><div className="muted small">To pay back to people</div><strong>{dollars(list.toPayBackCents)}</strong><div className="muted small">{list.toPayBackPeople} {list.toPayBackPeople === 1 ? "person" : "people"}</div></div>
          <div className="panel"><div className="muted small">Owed on the company card</div><strong>{dollars(list.cardOwedCents)}</strong><div className="muted small">{list.cardOwedCount} approved {list.cardOwedCount === 1 ? "charge" : "charges"}</div></div>
          <div className="panel"><div className="muted small">Card charges without a receipt</div><strong>{list.cardWithoutReceiptCount}</strong><div className="muted small">{dollars(list.cardWithoutReceiptCents)}</div></div>
        </div>
      )}
      <Suggestions screen="expenses" onOpen={(id) => { setForm(null); setTab(""); setOpen(id); }} />
      <div className="tabs" role="tablist">{TABS.map((t) => <button key={t.id} role="tab" className={`tab${tab === t.id ? " on" : ""}`} onClick={() => { setTab(t.id); setOpen(null); setPicked(new Set()); }}>{t.label}</button>)}</div>
      {opened && !form && <ExpensePanel key={`${opened.id}-${opened.version}-${opened.receipt}`} e={opened} me={me} onChanged={() => void load()} onEdit={(x) => setForm({ existing: x })} />}
      {canPay && picked.size > 0 && (
        <div className="panel row" style={{ margin: "1rem 0", flexWrap: "wrap" }}>
          <strong>{tab === "card" ? "Pay the card for" : "Pay back"} {picked.size}, {dollars((list?.expenses ?? []).filter((e) => picked.has(e.id)).reduce((t, e) => t + e.owedCents, 0))}</strong>
          <label className="row">on<input type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} /></label>
          <span className="muted small">{tab === "card" ? "from the Operating account, one payment to the card." : "from the Operating account, one payment per person."}</span><span className="grow" />
          <button className="primary" onClick={() => void payBack()}>Record payment</button>
        </div>
      )}
      {!list ? <p className="muted">Loading…</p> : list.expenses.length === 0 ? <p className="muted">No expenses here.</p> : (
        <div className="table-scroll"><table>
          <thead><tr>{canPay && <th />}<th>Who</th><th>What</th><th style={{ textAlign: "right" }}>Amount</th><th>Paid with</th><th>Status</th></tr></thead>
          <tbody>{list.expenses.map((e) => (
            <tr key={e.id} style={{ cursor: "pointer" }} onClick={() => { setForm(null); setOpen(e.id); }}>
              {canPay && <td onClick={(ev) => ev.stopPropagation()}>{payable(e) && <label className="tap"><input type="checkbox" aria-label={`Pay ${e.description}`} checked={picked.has(e.id)} onChange={(ev) => { const n = new Set(picked); if (ev.target.checked) n.add(e.id); else n.delete(e.id); setPicked(n); }} /></label>}</td>}
              <td>{e.spenderName}</td>
              <td>{e.description}<div className="muted small">{e.accountName} · {day(e.date)}{e.receipt ? " · receipt" : " · no receipt"}</div></td>
              <td style={{ textAlign: "right" }}>{dollars(e.amountCents)}</td>
              <td>{e.paidWith === "card" ? "Company card" : "Own money"}</td>
              <td><span className={`status ${CLASS[e.status]}`}>{LABEL[e.status]}</span>{e.paidWith === "card" && !e.receipt && e.status !== "voided" ? <span className="status rejected" style={{ marginLeft: ".3rem" }}>Receipt missing</span> : null}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <div className="panel why" style={{ marginTop: "1rem" }}>
        <strong>Rules</strong>
        <span>Nobody approves their own expense, or one they entered.</span>
        <span>Over $500 needs an owner or partner.</span>
        <span>A company card purchase is never paid back to a person; it is paid to the card from On the card.</span>
        <span>An expense can't be a negative amount; use a credit instead.</span>
      </div>
    </>
  );
}
