import { useCallback, useEffect, useState, type ReactNode } from "react";
import { companyDay } from "./today";
import { ApiError, statements, type AccountLines, type Statements } from "./api";
import { day, dollars } from "./InvoicesScreen";
import { download } from "./csv";
import { Icon } from "./icons";
import { Card, PageHead, Pill, Sparkline } from "./kit";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
type Tab = "pl" | "bs" | "cf";
type Period = "month" | "last_month" | "year" | "custom";

/** The browser's own calendar day (the server's "today" replaces it once loaded). */
const iso = (d: Date) => companyDay(d);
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
const monthLong = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
/** What the period is, in the canvas's words: "December so far.", "November.", "2026 so far." */
function periodLine(p: Period, from: string, to: string, today: string): string {
  if (p === "month") return `${monthLong(to)} so far.`;
  if (p === "last_month") return `${monthLong(from)}.`;
  if (p === "year") return `${to.slice(0, 4)} so far.`;
  return `${day(from)} to ${day(to)}${to === today ? ", so far" : ""}.`;
}
/** Whether a change is good news: more revenue or less spending. */
const tone = (kind: "revenue" | "expense", now: number, before: number) => {
  const d = now - before;
  if (d === 0) return "same";
  return (kind === "revenue") === d > 0 ? "good" : "bad";
};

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
            <div className="table-scroll"><table>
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
            </table></div>
          )}
        </>
      )}
    </div>
  );
}

/** One account on the profit and loss: actual, the period before, the difference, and its last six months. */
function PlRow({ kind, l, name }: { kind: "revenue" | "expense"; l: Statements["profitAndLoss"]["revenue"][number]; name: ReactNode }) {
  const t = tone(kind, l.cents, l.priorCents);
  return (
    <tr>
      <td>{name}</td>
      <td className="num">{dollars(l.cents)}</td>
      <td className="num muted">{dollars(l.priorCents)}</td>
      <td className={`num ${t}`}>{change(l.cents, l.priorCents)}</td>
      <td className="spark-col">{l.months.length > 1 && <Sparkline values={l.months} width={84} height={24} colour={t === "bad" ? "#D97706" : "#16A34A"} label={`${l.name} in each of the last six months`} />}</td>
    </tr>
  );
}

export function StatementsScreen({ openFirst = null }: { openFirst?: string | null } = {}) {
  const [tab, setTab] = useState<Tab>("pl");
  const [period, setPeriod] = useState<Period>("month");
  const [today, setToday] = useState(iso(new Date()));
  const [custom, setCustom] = useState({ from: `${iso(new Date()).slice(0, 7)}-01`, to: iso(new Date()) });
  const [data, setData] = useState<Statements | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(openFirst);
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
      <PageHead title="Statements for Taper" subtitle={`${periodLine(period, from, to, today)} From the ledger's posted journals, worked out when you open it.`}
        actions={data && <button className="secondary" onClick={exportTab}><Icon name="download" size={16} />Export CSV</button>} />
      <div className="row period-row" style={{ flexWrap: "wrap", gap: ".5rem", margin: "0 0 .5rem" }}>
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
      {data && <Suggestions screen="statements" q={{ from, to }} onOpen={(id) => { setTab("pl"); setOpen(id); }} />}
      {open && <Lines key={open + from + to} accountId={open} from={tab === "bs" ? `${to.slice(0, 4)}-01-01` : from} to={to} onClose={() => setOpen(null)} />}

      {tab === "pl" && pl && (
        <div className="pl-split">
          <div>
            <div className="kit-card flush pl-card"><div className="table-scroll"><table className="pl-table">
              <thead><tr><th>Account</th><th className="num">Actual</th><th className="num">{period === "month" || period === "last_month" ? "Last month" : "Period before"}</th><th className="num">Difference</th><th className="spark-col">Last 6 months</th></tr></thead>
              <tbody>
                {pl.revenue.map((l) => <PlRow key={l.accountId} kind="revenue" l={l} name={link(l.accountId, l.name)} />)}
                <tr className="total"><td>Revenue</td><td className="num">{dollars(pl.revenueCents)}</td><td className="num muted">{dollars(pl.priorRevenueCents)}</td><td className={`num ${tone("revenue", pl.revenueCents, pl.priorRevenueCents)}`}>{change(pl.revenueCents, pl.priorRevenueCents)}</td><td /></tr>
                {pl.expenses.map((l) => <PlRow key={l.accountId} kind="expense" l={l} name={link(l.accountId, l.name)} />)}
                <tr className="total"><td>Spending</td><td className="num">{dollars(pl.expenseCents)}</td><td className="num muted">{dollars(pl.priorExpenseCents)}</td><td className={`num ${tone("expense", pl.expenseCents, pl.priorExpenseCents)}`}>{change(pl.expenseCents, pl.priorExpenseCents)}</td><td /></tr>
                <tr className="total"><td>Profit</td><td className="num">{dollars(pl.profitCents)}</td><td className="num muted">{dollars(pl.priorProfitCents)}</td><td className={`num ${tone("revenue", pl.profitCents, pl.priorProfitCents)}`}>{change(pl.profitCents, pl.priorProfitCents)}</td><td /></tr>
              </tbody>
            </table></div></div>
            <p className="muted small pl-period">Compared with {day(pl.priorFrom)} to {day(pl.priorTo)}. Last 6 months runs to {day(pl.to)}.</p>
          </div>
          {bs && (
            <Card title={bs.asOf === today ? "Balance sheet, today" : `Balance sheet, ${day(bs.asOf)}`} className="bs-today">
              <dl className="bs-lines">
                {bs.assets.map((l) => <div key={l.accountId}><dt>{l.name}</dt><dd>{dollars(l.cents)}</dd></div>)}
                <div className="total"><dt>Total assets</dt><dd>{dollars(bs.totalAssetsCents)}</dd></div>
                {bs.liabilities.map((l) => <div key={l.accountId}><dt>{l.name}</dt><dd>{dollars(l.cents)}</dd></div>)}
                <div><dt>Owner's equity</dt><dd>{dollars(bs.totalEquityCents)}</dd></div>
                <div className="total"><dt>Liabilities and equity</dt><dd>{dollars(bs.totalLiabilitiesCents + bs.totalEquityCents)}</dd></div>
              </dl>
              {bs.balanced ? <span><Pill tone="green">Balanced</Pill></span> : <span><Pill tone="red">Out of balance by {dollars(bs.totalAssetsCents - bs.totalLiabilitiesCents - bs.totalEquityCents)}</Pill></span>}
            </Card>
          )}
        </div>
      )}

      {tab === "bs" && bs && (
        <>
          <p>As of {day(bs.asOf)}. <span className={bs.balanced ? "" : "error"}>{bs.balanced ? "Balanced: assets equal liabilities and equity." : `Out of balance by ${dollars(bs.totalAssetsCents - bs.totalLiabilitiesCents - bs.totalEquityCents)}.`}</span></p>
          <div className="table-scroll"><table>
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
          </table></div>
        </>
      )}

      {tab === "cf" && cf && (
        <>
          <p>Cash went from {dollars(cf.openingCents)} to {dollars(cf.closingCents)}. <span className={cf.ties ? "muted small" : "error"}>{cf.ties ? "It ties to the operating account." : "It doesn't tie to the operating account; tell the team."}</span></p>
          <div className="table-scroll"><table>
            <thead><tr><th></th><th style={{ textAlign: "right" }}>In</th><th style={{ textAlign: "right" }}>Out</th></tr></thead>
            <tbody>
              <tr><td>Cash at the start</td><td style={{ textAlign: "right" }}>{dollars(cf.openingCents)}</td><td /></tr>
              {cf.groups.length === 0 && <tr><td className="muted">No money moved in this period.</td><td /><td /></tr>}
              {cf.groups.map((g) => <tr key={g.id}><td>{g.label}</td><td style={{ textAlign: "right" }}>{g.inCents ? dollars(g.inCents) : ""}</td><td style={{ textAlign: "right" }}>{g.outCents ? dollars(g.outCents) : ""}</td></tr>)}
              <tr><td><strong>Cash at the end</strong></td><td style={{ textAlign: "right" }}><strong>{dollars(cf.closingCents)}</strong></td><td /></tr>
            </tbody>
          </table></div>
          <p className="small">{link(cf.accountId, "See every line on the operating account")}</p>
        </>
      )}
      {data && <p className="muted small statements-foot">Every number opens the journals behind it. Posted journals can only be reversed, never changed.</p>}
    </>
  );
}
