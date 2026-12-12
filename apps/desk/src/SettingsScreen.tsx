// Settings (B4 slice 13) as the canvas draws it: "Cost and rates" (cost of an
// hour, default client rate, mileage rate), "Closed months" and "Company day"
// on the left, "Company holidays" on the right. The rules stay (decisions 5,
// 29, 32, B1): everyone on the team reads; partners and owners change; a
// change applies to time logged from then on; a mileage rate in force never
// changes, a new one is added from a later date.

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, settings as api, type Settings } from "./api";
import { day, dollars } from "./InvoicesScreen";
import { parseRate, rateText } from "./clientRate";
import { Icon } from "./icons";
import { Card, PageHead } from "./kit";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
/** "Thu, Nov 26" as the canvas lists holidays. */
export const holidayDay = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
/** "$0.70" from the ledger's dated rate ("0.7", "0.655"): at least two decimals. */
export function perMileText(perMile: string): string {
  const decimals = perMile.split(".")[1]?.length ?? 0;
  return `$${Number(perMile).toFixed(Math.max(2, decimals))}`;
}

/** One setting: its name and a line under it on the left, the value or its box on the right. */
function Row({ label, help, children, htmlFor }: { label: string; help: ReactNode; children: ReactNode; htmlFor?: string | undefined }) {
  return (
    <div className="set-row">
      <div className="set-text">{htmlFor ? <label htmlFor={htmlFor} className="set-label">{label}</label> : <b className="set-label">{label}</b>}<span className="set-help">{help}</span></div>
      <div className="set-control">{children}</div>
    </div>
  );
}

/** A dollar box with Save beside it once the figure changes (partners and owners), or the figure alone. */
function MoneyBox({ id, label, cents, canChange, onSave }: { id: string; label: string; cents: number; canChange: boolean; onSave: (cents: number) => Promise<boolean> }) {
  const [text, setText] = useState(String(cents / 100));
  const [busy, setBusy] = useState(false);
  useEffect(() => { setText(String(cents / 100)); }, [cents]);
  if (!canChange) return <span className="set-value">{rateText(cents)}</span>;
  const changed = parseRate(text) !== cents;
  async function submit(e: FormEvent) {
    e.preventDefault();
    const c = parseRate(text);
    setBusy(true);
    try { await onSave(c ?? -1); } finally { setBusy(false); }
  }
  return (
    <form className="money-box" onSubmit={submit} noValidate>
      <span className="money-input"><span aria-hidden="true">$</span><input id={id} aria-label={label} inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} /></span>
      {changed && <button className="primary small-btn" disabled={busy}>Save</button>}
    </form>
  );
}

export function SettingsScreen() {
  const [s, setS] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [clientRateKey, setClientRateKey] = useState(() => crypto.randomUUID());
  const [holiday, setHoliday] = useState({ day: "", name: "" });
  const [addingHoliday, setAddingHoliday] = useState(false);
  const [mileage, setMileage] = useState({ id: crypto.randomUUID(), perMile: "", from: "" });
  const [addingMileage, setAddingMileage] = useState(false);
  const [closeTo, setCloseTo] = useState("");
  useEffect(() => { api.get().then(setS, (e) => setError(message(e))); }, []);

  async function run(f: () => Promise<Settings>, done: string) {
    setError(""); setNotice("");
    try { setS(await f()); setNotice(done); return true; } catch (e) { setError(message(e)); return false; }
  }
  async function saveCost(cents: number) {
    if (cents <= 0) { setError("The cost must be dollars an hour above $0 and at most $1,000, like 90."); return false; }
    return run(() => api.setCostRate(cents), `Cost of an hour saved at ${rateText(cents)}. Time logged from now on uses it; earlier time keeps its cost.`);
  }
  async function saveClientRate(cents: number) {
    if (cents <= 0) { setError("Enter dollars an hour above $0 and at most $1,000, like 120."); return false; }
    const ok = await run(() => api.setDefaultClientRate(clientRateKey, cents), `Default client rate saved at ${rateText(cents)} an hour. Time logged from now on uses it; earlier time keeps its rate.`);
    if (ok) setClientRateKey(crypto.randomUUID());
    return ok;
  }
  async function addHoliday(e: FormEvent) {
    e.preventDefault();
    if (await run(() => api.addHoliday(holiday.day, holiday.name), `${holiday.name} added.`)) { setHoliday({ day: "", name: "" }); setAddingHoliday(false); }
  }
  async function addMileage(e: FormEvent) {
    e.preventDefault();
    if (await run(() => api.addMileageRate(mileage.id, mileage.perMile.trim(), mileage.from), `Mileage rate of $${mileage.perMile} a mile added from ${mileage.from}.`)) {
      setMileage({ id: crypto.randomUUID(), perMile: "", from: "" }); setAddingMileage(false);
    }
  }
  const monthName = (end: string) => new Date(`${end}T12:00:00`).toLocaleDateString([], { month: "long", year: "numeric" });
  function closeBooks(e: FormEvent) {
    e.preventDefault();
    if (!closeTo) return;
    // Closing is asked first, as reopening is (QA round 6, open question 2): it locks every month through that day.
    if (!window.confirm(`Close the books through ${day(closeTo)}? Nothing dated on or before it can be added, changed, paid, voided or undone until the month is reopened, and only you can reopen it.`)) return;
    void run(() => api.closeBooks(closeTo), `The books are closed through ${day(closeTo)}. Nothing dated on or before it can change now.`).then((ok) => { if (ok) setCloseTo(""); });
  }

  if (!s) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  const year = s.today.slice(0, 4);
  const shown = s.holidays.filter((h) => h.day.slice(0, 4) >= year);
  const older = s.holidays.length - shown.length;
  const inForce = s.mileageRates?.find((r) => r.inForce) ?? null;
  return (
    <>
      <PageHead title="Settings" subtitle="Everyone on the team can read these. Partners and owners change them." />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className="split-main settings-split">
        <div className="main-stack">
          <Card title="Cost and rates" subtitle="Partners and owners can change these. A change applies to time logged from then on." className="set-card">
            <Row label="Cost of an hour, everyone" help="Loaded cost, used for forecasts and the time report" htmlFor={s.canChange ? "cost-rate" : undefined}>
              <MoneyBox id="cost-rate" label="Cost of an hour, dollars" cents={s.costRateCents} canChange={s.canChange} onSave={saveCost} />
            </Row>
            <Row label="Default client rate per hour" htmlFor={s.canChange ? "client-rate" : undefined}
              help={<>Used for a customer with no rate of its own{s.defaultClientRate.setByName && s.defaultClientRate.from ? <> · set by {s.defaultClientRate.setByName}, {day(s.defaultClientRate.from)}</> : null}</>}>
              <MoneyBox id="client-rate" label="Default client rate, dollars an hour" cents={s.defaultClientRate.cents} canChange={s.canChange} onSave={saveClientRate} />
            </Row>
            {s.mileageRates && (
              <Row label="Mileage rate per mile"
                help={inForce ? `Dated rate from ${day(inForce.from)}. A rate in force never changes; add a new one instead.` : "No mileage rate yet, so mileage expenses can't be added. A rate in force never changes; add a new one instead."}>
                <span className="set-value">{inForce ? perMileText(inForce.perMile) : "None"}</span>
              </Row>
            )}
            {s.mileageRates && s.canChange && (addingMileage ? (
              <form className="set-inline" onSubmit={addMileage}>
                <label>Dollars a mile<input required inputMode="decimal" placeholder="0.70" value={mileage.perMile} onChange={(e) => setMileage({ ...mileage, perMile: e.target.value })} style={{ width: "7rem" }} /></label>
                <label>From<input type="date" required value={mileage.from} onChange={(e) => setMileage({ ...mileage, from: e.target.value })} /></label>
                <button className="primary">Add rate</button>
                <button type="button" className="link" onClick={() => setAddingMileage(false)}>Cancel</button>
              </form>
            ) : <div><button type="button" className="secondary small-btn" onClick={() => setAddingMileage(true)}><Icon name="plus" size={14} /> Add a mileage rate</button></div>)}
            {s.mileageRates && s.mileageRates.length > 1 && (
              <details className="set-details">
                <summary>Every mileage rate</summary>
                <div className="table-scroll"><table>
                  <thead><tr><th>From</th><th className="num">Per mile</th><th /></tr></thead>
                  <tbody>{s.mileageRates.map((r) => (
                    <tr key={r.from}><td>{day(r.from)}</td><td className="num">{perMileText(r.perMile)}</td>
                      <td className="muted small">{r.inForce ? "In force" : r.from > s.today ? "Starts later" : "Earlier"}</td></tr>
                  ))}</tbody>
                </table></div>
              </details>
            )}
          </Card>

          {s.mileageRates && (
            <Card title="Closed months" subtitle="Nothing dated in a closed month can be added, changed, paid, voided or undone" className="set-card">
              <form onSubmit={closeBooks} className="set-close">
                <Row label="Close the books through" help="Months close in order. Whoever closed a month can reopen it." htmlFor={s.canChange ? "close-through" : undefined}>
                  {s.canChange ? (
                    <select id="close-through" value={closeTo} onChange={(e) => setCloseTo(e.target.value)}>
                      <option value="">Choose a month…</option>
                      {s.monthEnds.filter((m) => !s.closedThrough || m > s.closedThrough).map((m) => <option key={m} value={m}>{monthName(m)} (through {day(m)})</option>)}
                    </select>
                  ) : <span className="set-value">{s.closedThrough ? monthName(s.closedThrough) : "None closed"}</span>}
                </Row>
                {s.canChange && (
                  <div className="row">
                    <button className="secondary small-btn" disabled={!closeTo}>Close</button>
                    {s.closedThrough && (
                      <button type="button" className="secondary small-btn" onClick={() => {
                        const back = [...s.monthEnds].reverse().find((m) => m < s.closedThrough!) ?? null;
                        if (window.confirm(`Reopen ${monthName(s.closedThrough!)}? Its figures can then change.`)) void run(() => api.reopenBooks(back), `${monthName(s.closedThrough!)} is open again.`);
                      }}>Reopen {monthName(s.closedThrough)}</button>
                    )}
                  </div>
                )}
              </form>
              <p className="muted small set-note">{s.closedThrough ? <>The books are closed through <strong>{day(s.closedThrough)}</strong>.</> : "No month is closed yet."}</p>
            </Card>
          )}

          <Card title="Company day" subtitle="One time zone for everyone" className="set-card">
            <Row label="Time zone" help={<>Set by the site. “Today” and response targets follow it. Today is {day(s.today)}.</>}>
              <span className="set-value">{s.timeZone}</span>
            </Row>
            <p className="muted small set-note">Response targets count 8 am to 5 pm, Monday to Friday, skipping company holidays. This is set by the site, not here.</p>
          </Card>
        </div>

        <div className="side-stack">
          <Card title="Company holidays" subtitle="Schedule skips these days and Workload takes them out of everyone’s hours" className="set-card">
            {shown.length === 0 ? <p className="muted" style={{ margin: 0 }}>No holidays this year or later.</p> : (
              <ul className="holiday-list">
                {shown.map((h) => (
                  <li key={h.day} className={h.day < s.today ? "past" : undefined} title={h.byName ? `Added by ${h.byName}` : undefined}>
                    <span>{holidayDay(h.day)}{h.day.slice(0, 4) !== year ? `, ${h.day.slice(0, 4)}` : ""}</span>
                    <span className="holiday-name">{h.name}</span>
                    {s.canChange && h.day >= s.today && <button className="link small" aria-label={`Remove ${h.name}`} onClick={() => void run(() => api.removeHoliday(h.day), `${h.name} removed.`)}>Remove</button>}
                  </li>
                ))}
              </ul>
            )}
            {older > 0 && <p className="muted small set-note">{older} earlier {older === 1 ? "holiday" : "holidays"} kept for earlier schedules.</p>}
            {s.canChange && (addingHoliday ? (
              <form className="set-inline" onSubmit={addHoliday}>
                <label>Day<input type="date" required value={holiday.day} onChange={(e) => setHoliday({ ...holiday, day: e.target.value })} /></label>
                <label>Name<input required maxLength={100} value={holiday.name} placeholder="Christmas Day" onChange={(e) => setHoliday({ ...holiday, name: e.target.value })} /></label>
                <button className="primary">Add holiday</button>
                <button type="button" className="link" onClick={() => setAddingHoliday(false)}>Cancel</button>
              </form>
            ) : <button type="button" className="secondary add-holiday" onClick={() => setAddingHoliday(true)}><Icon name="plus" size={16} /> Add a holiday</button>)}
          </Card>
        </div>
      </div>
      <p className="muted small">The cost of an hour is saved on each time entry when it is logged, so a change never rewrites earlier time. {dollars(s.costRateCents)} an hour is the cost in force now.</p>
    </>
  );
}
