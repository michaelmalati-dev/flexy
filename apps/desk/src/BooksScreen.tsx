import { useEffect, useState } from "react";
import { ApiError, statements, type BooksOverview, type Me } from "./api";
import { day, dollars } from "./InvoicesScreen";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const short = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
const signed = (c: number) => (c === 0 ? "No change" : `${c > 0 ? "Up" : "Down"} ${dollars(Math.abs(c))}`);

/** Thirteen bars of cash at the end of each week, from money already known. */
function CashAhead({ weeks }: { weeks: BooksOverview["cashAhead"] }) {
  const top = Math.max(1, ...weeks.map((w) => Math.abs(w.endCents)));
  const H = 96; // px for the tallest bar
  return (
    <div style={{ display: "flex", gap: ".25rem", alignItems: "flex-end", marginTop: ".5rem" }}>
      {weeks.map((w) => (
        <div key={w.weekOf} title={`Week of ${short(w.weekOf)}: ${dollars(w.inCents)} in, ${dollars(w.outCents)} out, ${dollars(w.endCents)} at the end`}
          style={{ flex: "1 1 0", minWidth: 0, display: "flex", flexDirection: "column", alignItems: "stretch" }}>
          <div className="muted" style={{ fontSize: ".6rem", textAlign: "center", whiteSpace: "nowrap", overflow: "hidden" }}>{Math.round(w.endCents / 10_000) / 10}k</div>
          <div style={{ height: `${Math.max(2, Math.round((Math.abs(w.endCents) / top) * H))}px`, background: w.endCents < 0 ? "#dc2626" : "var(--indigo)", borderRadius: "4px 4px 0 0", opacity: 0.85 }} />
          <div className="muted" style={{ fontSize: ".6rem", textAlign: "center", whiteSpace: "nowrap", overflow: "hidden" }}>{short(w.weekOf)}</div>
        </div>
      ))}
    </div>
  );
}

export function BooksScreen({ me, go }: { me: Me; go: (page: string) => void }) {
  const [o, setO] = useState<BooksOverview | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { statements.overview().then(setO, (e) => setError(message(e))); }, []);
  const canDraft = me.can.includes("books:draft");

  const attention: { text: string; action: string; page: string }[] = [];
  if (o) {
    if (o.billsToApprove) attention.push({ text: `${o.billsToApprove} ${o.billsToApprove === 1 ? "bill needs" : "bills need"} approval, ${dollars(o.billsToApproveCents)} in all.`, action: canDraft ? "Approve bills" : "See bills", page: canDraft ? "approve-bills" : "bills" });
    for (const d of o.possibleDuplicates) attention.push({ text: `${d.number ?? "A bill"} from ${d.supplierName ?? "a supplier"} for ${dollars(d.totalCents)} may duplicate ${d.matches}.`, action: "Compare", page: "bills" });
    if (o.expensesWaiting) attention.push({ text: `${o.expensesWaiting} ${o.expensesWaiting === 1 ? "expense is" : "expenses are"} waiting for approval, ${dollars(o.expensesWaitingCents)} in all.`, action: "Review expenses", page: "expenses" });
    if (o.cardWithoutReceipt) attention.push({ text: `${o.cardWithoutReceipt} card ${o.cardWithoutReceipt === 1 ? "charge has" : "charges have"} no receipt.`, action: "Add receipts", page: "expenses" });
    if (o.collectionStepsDue) attention.push({ text: `${o.collectionStepsDue} collection ${o.collectionStepsDue === 1 ? "step is" : "steps are"} due on late invoices.`, action: "Open collections", page: "collections" });
  }

  return (
    <>
      <div className="row" style={{ flexWrap: "wrap" }}><h1 style={{ margin: 0 }}>Books for Taper</h1><span className="grow" />
        {canDraft && <><button className="secondary" onClick={() => go("bills")}>Enter a bill</button><button className="primary" onClick={() => go("invoices")}>New invoice</button></>}</div>
      <p className="muted">{o ? `As of ${day(o.today)}. Every number comes from the ledger when you open this page.` : " "}</p>
      {error && <p role="alert" className="error">{error}</p>}
      {o && (
        <>
          <div className="grid4" style={{ margin: "1rem 0" }}>
            <div className="panel"><div className="muted small">Cash in the books</div><strong>{dollars(o.cashCents)}</strong><div className="muted small">{signed(o.cashChangeCents)} this week</div></div>
            <button className="panel" style={{ textAlign: "left", font: "inherit", cursor: "pointer" }} onClick={() => go("collections")}><div className="muted small">Customers owe us</div><strong>{dollars(o.owedToUsCents)}</strong><div className="muted small">{dollars(o.owedToUsLateCents)} is late</div></button>
            <button className="panel" style={{ textAlign: "left", font: "inherit", cursor: "pointer" }} onClick={() => go("bills")}><div className="muted small">We owe</div><strong>{dollars(o.weOweCents)}</strong><div className="muted small">{o.billsToApprove ? `${o.billsToApprove} ${o.billsToApprove === 1 ? "bill needs" : "bills need"} approval` : "Bills, the card and people's expenses"}</div></button>
            <button className="panel" style={{ textAlign: "left", font: "inherit", cursor: "pointer" }} onClick={() => go("statements")}><div className="muted small">Profit this month</div><strong>{dollars(o.profitThisMonthCents)}</strong><div className="muted small">{dollars(o.profitLastMonthCents)} by this day last month</div></button>
          </div>

          <div className="panel" style={{ margin: "1rem 0" }}>
            <strong>Cash ahead</strong>
            <p className="muted small" style={{ margin: ".2rem 0" }}>
              Next 13 weeks from money we already know about: invoices coming in on their due dates, approved bills and people's expenses going out. Nothing is guessed, so new sales and new bills aren't in it yet. Bills already late count in this week.
            </p>
            <CashAhead weeks={o.cashAhead} />
            <p style={{ margin: ".5rem 0 0" }}>{o.cashLow.cents < 0 ? <span className="error">Cash goes below zero in the week of {short(o.cashLow.weekOf)} ({dollars(o.cashLow.cents)}).</span>
              : <>The low point is {dollars(o.cashLow.cents)} in the week of {short(o.cashLow.weekOf)}.</>}
              {o.lateNotCountedCents > 0 && <span className="muted"> Late invoices ({dollars(o.lateNotCountedCents)}) aren't counted, since nobody knows when they'll be paid.</span>}</p>
          </div>

          <h2>Needs someone</h2>
          {attention.length === 0 ? <p className="muted">Nothing is waiting. Bills, expenses and collections are up to date.</p> : (
            <div style={{ display: "grid", gap: ".5rem" }}>
              {attention.map((a, i) => (
                <div key={i} className="panel row" style={{ flexWrap: "wrap" }}><span>{a.text}</span><span className="grow" /><button className="secondary" onClick={() => go(a.page)}>{a.action}</button></div>
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}
