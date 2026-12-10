import { useCallback, useEffect, useState } from "react";
import { ApiError, statements, type AccountLines, type Statements } from "./api";
import { day, dollars } from "./InvoicesScreen";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
type Tab = "pl" | "bs" | "cf";
type Period = "month" | "last_month" | "year" | "custom";

/** The browser's own calendar day (the server's "today" replaces it once loaded). */
const iso = (d: Date) => d.toLocaleDateString("en-CA");
/** A date built with Date.UTC, as its own calendar day. */
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
function rangeOf(p: Period, today: string, custom: { from: string; to: string }): { from: string; to: string } {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)) - 1;
  if (p === "month") return { from: `${today.slice(0, 7)}-01`, to: today };
  if (p === "last_month") return { from: utcDay(Date.UTC(y, m - 1, 1)), to: utcDay(Date.UTC(y, m, 0)) };
  if (p === "year") return { from: `${y}-01-01`, to: today };
  return custom;
}
const change = (now: number, before: number) => {
  const d = now - before;
  return d === 0 ? "–" : `${d > 0 ? "+" : ""}${dollars(d)}`;
};

/** A CSV file of the tab in view, made in the browser from what is on screen. */
function download(name: string, rows: (string | number)[][]) {
  const cell = (v: string | number) => (typeof v === "number" ? (v / 100).toFixed(2) : /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const blob = new Blob([rows.map((r) => r.map(cell).join(",")).join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

function Lines({ accountId, from, to, onClose }: { accountId: string; from: string; to: string; onClose: () => void }) {
  const [data, setData] = useState<AccountLines | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { statements.lines(accountId, from, to).then(setData, (e) => setError(message(e))); }, [accountId, from, to]);
  return (
    <div className="panel" style={{ margin: "1rem 0" }}>
      <div className="row"><h2 style={{ margin: 0 }}>{data ? `${data.code} ${data.name}` : "Journal lines"}</h2><span className="grow" /><button className="link" onClick={onClose}>Close</button></div>
      {error && <p role="alert" className="error">{error}</p>}
      {data && (
        <>
          <p className="muted small">{day(data.from)} to {day(data.to)}. {data.kind === "revenue" || data.kind === "expense" ? "Totals from the start of the range." : `Balance before: ${dollars(data.openingCents)}.`} Posted journals are never changed; a mistake is reversed.</p>
          {data.cut && <p className="muted small">Only the latest 500 lines are shown. Pick a shorter range to see the rest.</p>}
          {data.lines.length === 0 ? <p className="muted">Nothing posted to this account in the range.</p> : (
            <table>
              <thead><tr><th>Date</th><th>Journal</th><th>What</th><th>Who</th><th style={{ textAlign: "right" }}>Debit</th><th style={{ textAlign: "right" }}>Credit</th><th style={{ textAlign: "right" }}>Balance</th></tr></thead>
              <tbody>{data.lines.map((l, i) => (
                <tr key={i}>
                  <td>{day(l.date)}</td><td>#{l.journalNo}</td>
                  <td>{l.what}{l.reversal && <span className="badge" style={{ marginLeft: ".4rem" }}>Reversal</span>}{l.description ? <div className="muted small">{l.description}</div> : null}</td>
                  <td>{l.partyName ?? ""}</td>
                  <td style={{ textAlign: "right" }}>{l.debitCents ? dollars(l.debitCents) : ""}</td>
                  <td style={{ textAlign: "right" }}>{l.creditCents ? dollars(l.creditCents) : ""}</td>
                  <td style={{ textAlign: "right" }}>{dollars(l.balanceCents)}</td>
                </tr>
              ))}</tbody>
              <tfoot><tr><td colSpan={6}><strong>Closing balance</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(data.closingCents)}</strong></td></tr></tfoot>
            </table>
          )}
        </>
      )}
    </div>
  );
}

export function StatementsScreen() {
  const [tab, setTab] = useState<Tab>("pl");
  const [period, setPeriod] = useState<Period>("month");
  const [today, setToday] = useState(iso(new Date()));
  const [custom, setCustom] = useState({ from: `${iso(new Date()).slice(0, 7)}-01`, to: iso(new Date()) });
  const [data, setData] = useState<Statements | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const { from, to } = rangeOf(period, today, custom);

  const load = useCallback(async () => {
    setError("");
    try {
      const s = await statements.get(from, to);
      setData(s);
      setToday(s.today);
    } catch (e) { setError(message(e)); }
  }, [from, to]);
  useEffect(() => { void load(); }, [load]);

  const link = (accountId: string, label: string) => (
    <button className="link" style={{ padding: 0, textAlign: "left" }} onClick={() => setOpen(accountId)}>{label}</button>
  );
  const pl = data?.profitAndLoss, bs = data?.balanceSheet, cf = data?.cashFlow;

  function exportTab() {
    if (!data) return;
    if (tab === "pl" && pl) download(`profit-and-loss-${pl.from}-to-${pl.to}.csv`, [
      ["Account", `${pl.from} to ${pl.to}`, `${pl.priorFrom} to ${pl.priorTo}`],
      ...pl.revenue.map((l) => [`${l.code} ${l.name}`, l.cents, l.priorCents]), ["Revenue", pl.revenueCents, pl.priorRevenueCents],
      ...pl.expenses.map((l) => [`${l.code} ${l.name}`, l.cents, l.priorCents]), ["Spending", pl.expenseCents, pl.priorExpenseCents],
      ["Profit", pl.profitCents, pl.priorProfitCents],
    ]);
    if (tab === "bs" && bs) download(`balance-sheet-${bs.asOf}.csv`, [
      ["Account", bs.asOf], ...bs.assets.map((l) => [`${l.code} ${l.name}`, l.cents]), ["Total assets", bs.totalAssetsCents],
      ...bs.liabilities.map((l) => [`${l.code} ${l.name}`, l.cents]), ["Total liabilities", bs.totalLiabilitiesCents],
      ...bs.equity.map((l) => [`${l.code} ${l.name}`, l.cents]), ["Profit in earlier years", bs.profitEarlierCents], ["Profit this year", bs.profitThisYearCents],
      ["Total equity", bs.totalEquityCents],
    ]);
    if (tab === "cf" && cf) download(`cash-flow-${cf.from}-to-${cf.to}.csv`, [
      ["", "In", "Out"], ["Cash at the start", cf.openingCents, ""], ...cf.groups.map((g) => [g.label, g.inCents, g.outCents]), ["Cash at the end", cf.closingCents, ""],
    ]);
  }

  return (
    <>
      <div className="row"><h1 style={{ margin: 0 }}>Statements</h1><span className="grow" />{data && <button className="secondary" onClick={exportTab}>Export</button>}</div>
      <p className="muted">From the ledger's posted journals, worked out when you open it. Click an account to see the journals behind it.</p>
      <div className="row" style={{ flexWrap: "wrap", gap: ".5rem", margin: ".5rem 0" }}>
        <label className="small">Period{" "}
          <select value={period} onChange={(e) => { setPeriod(e.target.value as Period); setOpen(null); }}>
            <option value="month">This month so far</option><option value="last_month">Last month</option><option value="year">This year so far</option><option value="custom">Pick dates</option>
          </select>
        </label>
        {period === "custom" && (
          <>
            <label className="small">From <input type="date" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} /></label>
            <label className="small">To <input type="date" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} /></label>
          </>
        )}
        <span className="muted small">{day(from)} to {day(to)}</span>
      </div>
      <div className="tabs" role="tablist">
        {([["pl", "Profit and loss"], ["bs", "Balance sheet"], ["cf", "Cash flow"]] as [Tab, string][]).map(([id, label]) => (
          <button key={id} role="tab" className={`tab${tab === id ? " on" : ""}`} onClick={() => { setTab(id); setOpen(null); }}>{label}</button>
        ))}
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {open && <Lines key={open + from + to} accountId={open} from={tab === "bs" ? `${to.slice(0, 4)}-01-01` : from} to={to} onClose={() => setOpen(null)} />}

      {tab === "pl" && pl && (
        <>
          <p>{pl.profitCents >= 0 ? `Profit of ${dollars(pl.profitCents)}` : `A loss of ${dollars(-pl.profitCents)}`}, against {dollars(pl.priorProfitCents)} for {day(pl.priorFrom)} to {day(pl.priorTo)}.</p>
          <table>
            <thead><tr><th>Account</th><th style={{ textAlign: "right" }}>This period</th><th style={{ textAlign: "right" }}>Period before</th><th style={{ textAlign: "right" }}>Change</th></tr></thead>
            <tbody>
              {pl.revenue.map((l) => <tr key={l.accountId}><td>{link(l.accountId, l.name)}</td><td style={{ textAlign: "right" }}>{dollars(l.cents)}</td><td style={{ textAlign: "right" }}>{dollars(l.priorCents)}</td><td style={{ textAlign: "right" }}>{change(l.cents, l.priorCents)}</td></tr>)}
              <tr><td><strong>Revenue</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(pl.revenueCents)}</strong></td><td style={{ textAlign: "right" }}>{dollars(pl.priorRevenueCents)}</td><td style={{ textAlign: "right" }}>{change(pl.revenueCents, pl.priorRevenueCents)}</td></tr>
              {pl.expenses.map((l) => <tr key={l.accountId}><td>{link(l.accountId, l.name)}</td><td style={{ textAlign: "right" }}>{dollars(l.cents)}</td><td style={{ textAlign: "right" }}>{dollars(l.priorCents)}</td><td style={{ textAlign: "right" }}>{change(l.cents, l.priorCents)}</td></tr>)}
              <tr><td><strong>Spending</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(pl.expenseCents)}</strong></td><td style={{ textAlign: "right" }}>{dollars(pl.priorExpenseCents)}</td><td style={{ textAlign: "right" }}>{change(pl.expenseCents, pl.priorExpenseCents)}</td></tr>
              <tr><td><strong>Profit</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(pl.profitCents)}</strong></td><td style={{ textAlign: "right" }}>{dollars(pl.priorProfitCents)}</td><td style={{ textAlign: "right" }}>{change(pl.profitCents, pl.priorProfitCents)}</td></tr>
            </tbody>
          </table>
        </>
      )}

      {tab === "bs" && bs && (
        <>
          <p>As of {day(bs.asOf)}. <span className={bs.balanced ? "" : "error"}>{bs.balanced ? "Balanced: assets equal liabilities and equity." : `Out of balance by ${dollars(bs.totalAssetsCents - bs.totalLiabilitiesCents - bs.totalEquityCents)}.`}</span></p>
          <table>
            <tbody>
              {bs.assets.map((l) => <tr key={l.accountId}><td>{link(l.accountId, l.name)}</td><td style={{ textAlign: "right" }}>{dollars(l.cents)}</td></tr>)}
              <tr><td><strong>Total assets</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(bs.totalAssetsCents)}</strong></td></tr>
              {bs.liabilities.map((l) => <tr key={l.accountId}><td>{link(l.accountId, l.name)}</td><td style={{ textAlign: "right" }}>{dollars(l.cents)}</td></tr>)}
              <tr><td><strong>Total liabilities</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(bs.totalLiabilitiesCents)}</strong></td></tr>
              {bs.equity.map((l) => <tr key={l.accountId}><td>{link(l.accountId, l.name)}</td><td style={{ textAlign: "right" }}>{dollars(l.cents)}</td></tr>)}
              {bs.profitEarlierCents !== 0 && <tr><td>Profit in earlier years</td><td style={{ textAlign: "right" }}>{dollars(bs.profitEarlierCents)}</td></tr>}
              <tr><td>Profit this year <span className="muted small">(see Profit and loss)</span></td><td style={{ textAlign: "right" }}>{dollars(bs.profitThisYearCents)}</td></tr>
              <tr><td><strong>Total equity</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(bs.totalEquityCents)}</strong></td></tr>
              <tr><td><strong>Liabilities and equity</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(bs.totalLiabilitiesCents + bs.totalEquityCents)}</strong></td></tr>
            </tbody>
          </table>
        </>
      )}

      {tab === "cf" && cf && (
        <>
          <p>Cash went from {dollars(cf.openingCents)} to {dollars(cf.closingCents)}. <span className={cf.ties ? "muted small" : "error"}>{cf.ties ? "It ties to the operating account." : "It doesn't tie to the operating account; tell the team."}</span></p>
          <table>
            <thead><tr><th></th><th style={{ textAlign: "right" }}>In</th><th style={{ textAlign: "right" }}>Out</th></tr></thead>
            <tbody>
              <tr><td>Cash at the start</td><td style={{ textAlign: "right" }}>{dollars(cf.openingCents)}</td><td /></tr>
              {cf.groups.length === 0 && <tr><td className="muted">No money moved in this period.</td><td /><td /></tr>}
              {cf.groups.map((g) => <tr key={g.id}><td>{g.label}</td><td style={{ textAlign: "right" }}>{g.inCents ? dollars(g.inCents) : ""}</td><td style={{ textAlign: "right" }}>{g.outCents ? dollars(g.outCents) : ""}</td></tr>)}
              <tr><td><strong>Cash at the end</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(cf.closingCents)}</strong></td><td /></tr>
            </tbody>
          </table>
          <p className="small">{link(cf.accountId, "See every line on the operating account")}</p>
        </>
      )}
    </>
  );
}
