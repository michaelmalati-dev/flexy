// Books, as the canvas draws it (B4 slice 6): four number cards with
// sparklines, the 13-week cash chart beside what customers owe by age, the
// suggestion cards, and the Expenses card with its ring. Every figure comes
// from the ledger on read (decision 24); "Cash ahead" counts only money
// already known, so there is no range band and no guessed sales. The build's
// "Needs someone" list stays below (decision 46).

import { useEffect, useState } from "react";
import { ApiError, statements, type BooksOverview, type Me } from "./api";
import { wholeMoney } from "./clientRate";
import { dollars } from "./InvoicesScreen";
import { Icon } from "./icons";
import { BarChart, Card, PageHead, Ring, StatCard, type Tone } from "./kit";
import { cashAxis } from "./kit-math";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const short = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const monthName = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
/** "$44.9k", as the canvas labels its chart. */
const kText = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100_000).toLocaleString("en-US", { maximumFractionDigits: 1 })}k`;

/**
 * Thirteen weeks of cash at the end of each week, from money already known,
 * with a $k axis, the week dates and the low point marked. On a phone the
 * chart keeps its size and scrolls sideways inside its card (QA round 4, M-13).
 */
export function CashChart({ weeks, low }: { weeks: BooksOverview["cashAhead"]; low: BooksOverview["cashLow"] }) {
  const W = 520, H = 200, left = 40, right = 8, top = 14, bottom = 22;
  const axis = cashAxis(weeks.map((w) => w.endCents));
  const plotW = W - left - right, plotH = H - top - bottom;
  const y = (cents: number) => top + plotH - ((cents - axis.lo) / (axis.hi - axis.lo)) * plotH;
  const slot = plotW / Math.max(1, weeks.length), bw = Math.min(26, slot * 0.62);
  const zero = y(0);
  const lowAt = weeks.findIndex((w) => w.weekOf === low.weekOf);
  return (
    <div className="cash-ahead" role="group" aria-label="Cash at the end of each week" tabIndex={0}>
      <svg className="cash-chart" viewBox={`0 0 ${W} ${H}`} width="100%" role="img"
        aria-label={`Cash at the end of each of the next ${weeks.length} weeks, from ${kText(weeks[0]?.endCents ?? 0)} to ${kText(weeks.at(-1)?.endCents ?? 0)}; the low point is ${kText(low.cents)} in the week of ${short(low.weekOf)}`}>
        {axis.ticks.map((t) => (
          <g key={t}>
            <line x1={left} x2={W - right} y1={y(t)} y2={y(t)} stroke="#E2E8F0" />
            <text x={left - 6} y={y(t) + 3} fontSize="9" fill="#5B6576" textAnchor="end">{kText(t)}</text>
          </g>
        ))}
        {weeks.map((w, i) => {
          const x = left + slot * i + (slot - bw) / 2, top_ = Math.min(y(w.endCents), zero), h = Math.max(1, Math.abs(y(w.endCents) - zero));
          return (
            <g key={w.weekOf}>
              <rect x={x} y={top_} width={bw} height={h} rx="3" fill={w.endCents < 0 ? "#DC2626" : "#4F46E5"} opacity={i === lowAt ? 1 : 0.85}>
                <title>{`Week of ${short(w.weekOf)}: ${dollars(w.inCents)} in, ${dollars(w.outCents)} out, ${dollars(w.endCents)} at the end`}</title>
              </rect>
              {i % 4 === 0 && <text x={x + bw / 2} y={H - 6} fontSize="9" fill="#5B6576" textAnchor="middle">{short(w.weekOf)}</text>}
            </g>
          );
        })}
        {lowAt >= 0 && (
          <g className="cash-low">
            <line x1={left + slot * lowAt + slot / 2} x2={left + slot * lowAt + slot / 2} y1={top - 4} y2={H - bottom} stroke="#D97706" strokeDasharray="3 3" />
            <text x={Math.min(left + slot * lowAt + slot / 2 + 4, W - right - 50)} y={top + 4} fontSize="9" fontWeight="600" fill="#B45309">Low {kText(low.cents)}</text>
          </g>
        )}
      </svg>
    </div>
  );
}

function change(cents: number): { text: string; tone: Tone } {
  if (cents === 0) return { text: "No change this week", tone: "gray" };
  return cents > 0 ? { text: `Up ${wholeMoney(cents)} this week`, tone: "green" } : { text: `Down ${wholeMoney(-cents)} this week`, tone: "amber" };
}

export function BooksScreen({ me, go }: { me: Me; go: (page: string) => void }) {
  const [o, setO] = useState<BooksOverview | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { statements.overview().then(setO, (e) => setError(message(e))); }, []);
  const canDraft = me.can.includes("books:draft");

  const attention: { text: string; action: string; page: string }[] = [];
  if (o) {
    if (o.billsToApprove) attention.push({ text: `${o.billsToApprove} ${o.billsToApprove === 1 ? "bill needs" : "bills need"} approval, ${dollars(o.billsToApproveCents)} in all.`, action: canDraft ? "Approve bills" : "See bills", page: "bills" });
    for (const d of o.possibleDuplicates) attention.push({ text: `${d.number ?? "A bill"} from ${d.supplierName ?? "a supplier"} for ${dollars(d.totalCents)} may duplicate ${d.matches}.`, action: "Compare", page: "bills" });
    if (o.collectionStepsDue) attention.push({ text: `${o.collectionStepsDue} collection ${o.collectionStepsDue === 1 ? "step is" : "steps are"} due on late invoices.`, action: "Open collections", page: "collections" });
  }
  const profitDiff = o ? o.profitThisMonthCents - o.profitLastMonthCents : 0;
  const cash = o ? change(o.cashChangeCents) : null;
  const lowest = o ? Math.min(...o.cashAhead.map((w) => w.endCents)) : 0;

  return (
    <>
      <PageHead title="Books for Taper"
        subtitle={o ? `${monthName(o.today)} so far. Every number comes from the ledger when you open this page.` : " "}
        actions={canDraft && <>
          <button className="secondary" onClick={() => go("bills")}><Icon name="receipt" size={16} />Enter a bill</button>
          <button className="primary" onClick={() => go("invoices")}><Icon name="plus" size={16} />New invoice</button>
        </>} />
      {error && <p role="alert" className="error">{error}</p>}
      {o && (
        <>
          <div className="stat-grid">
            <StatCard label="Cash in the books" value={wholeMoney(o.cashCents)} note={cash!.text} noteTone={cash!.tone}
              spark={{ values: o.history.map((h) => h.cashCents), label: "Cash at the end of each of the last eight weeks" }} />
            <StatCard label="Customers owe us" value={wholeMoney(o.owedToUsCents)} onClick={() => go("collections")}
              note={o.owedToUsLateCents > 0 ? `${wholeMoney(o.owedToUsLateCents)} is late` : "Nothing is late"} noteTone={o.owedToUsLateCents > 0 ? "red" : "green"}
              spark={{ values: o.history.map((h) => h.owedToUsCents), label: "What customers owed at the end of each of the last eight weeks", colour: "#D97706" }} />
            <StatCard label="We owe" value={wholeMoney(o.weOweCents)} onClick={() => go("bills")}
              note={o.billsToApprove ? `${o.billsToApprove} ${o.billsToApprove === 1 ? "bill needs" : "bills need"} approval` : "No bills waiting"} noteTone={o.billsToApprove ? "amber" : "gray"}
              spark={{ values: o.history.map((h) => h.weOweCents), label: "What we owed at the end of each of the last eight weeks", colour: "#94A3B8" }} />
            <StatCard label="Profit this month" value={wholeMoney(o.profitThisMonthCents)} onClick={() => go("statements")}
              note={profitDiff === 0 ? "Same as last month" : `${wholeMoney(Math.abs(profitDiff))} ${profitDiff < 0 ? "below" : "above"} last month`}
              spark={{ values: o.profitByMonth, label: "Profit in each of the last six months, this month so far last", colour: "#16A34A" }} />
          </div>

          <div className="books-split">
            <Card title="Cash ahead" subtitle={`Next ${o.cashAhead.length} weeks, in thousands, from money already known`} className="cash-card">
              <CashChart weeks={o.cashAhead} low={o.cashLow} />
              <p className="cash-story">
                {o.cashLow.cents < 0
                  ? <span className="error">Cash goes below zero in the week of {short(o.cashLow.weekOf)} ({dollars(o.cashLow.cents)}). </span>
                  : <>Cash stays above {wholeMoney(lowest)} through {short(o.cashAhead.at(-1)!.weekOf)}. The low point is the week of {short(o.cashLow.weekOf)}. </>}
                Only money already known is counted: invoices on their due dates, approved bills and people's expenses.
                {o.lateNotCountedCents > 0 && <> Late invoices ({dollars(o.lateNotCountedCents)}) aren't counted, since nobody knows when they'll be paid.</>}
              </p>
            </Card>
            <Card title="What customers owe" subtitle={`${wholeMoney(o.owedToUsCents)} in total`} className="aging-card">
              <BarChart label={`What customers owe by age: ${o.aging.map((a) => `${a.label} ${dollars(a.cents)}`).join(", ")}`} height={180}
                bars={o.aging.map((a) => ({ label: a.label, value: a.cents / 100, colour: a.id === "not_due" || a.cents === 0 ? "#C7D2FE" : "#DC2626" }))} />
              {o.owedInvoices > 0 && <button className="link" onClick={() => go("invoices")}>See the {o.owedInvoices === 1 ? "invoice" : `${o.owedInvoices} invoices`}</button>}
            </Card>
          </div>

          <Suggestions screen="books" layout="row" />

          <Card title="Expenses" className="expenses-card">
            <div className="expenses-ring">
              <Ring value={o.expensesWaiting} whole={Math.max(1, o.expensesThisMonth)} tone="indigo" size={76} textSize={o.expensesThisMonth >= 10 ? 14 : 17}
                text={`${o.expensesWaiting} of ${o.expensesThisMonth}`} label={`${o.expensesWaiting} of ${o.expensesThisMonth} expenses this month are waiting for approval`} />
              <p>{o.expensesWaiting === 0 ? "No expenses are waiting for approval." : `${o.expensesWaiting} ${o.expensesWaiting === 1 ? "expense is" : "expenses are"} waiting for approval, ${dollars(o.expensesWaitingCents)} in total.`}
                {o.cardWithoutReceipt > 0 && ` ${o.cardWithoutReceipt === 1 ? "One card charge has" : `${o.cardWithoutReceipt} card charges have`} no receipt.`}</p>
            </div>
            <button className="secondary wide" onClick={() => go("expenses")}>Review expenses</button>
          </Card>

          <h2 className="below-mock">Needs someone</h2>
          {attention.length === 0 ? <p className="muted">Nothing else is waiting. Bills and collections are up to date.</p> : (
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
