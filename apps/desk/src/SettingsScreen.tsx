import { useEffect, useState, type FormEvent } from "react";
import { ApiError, settings as api, type Settings } from "./api";
import { day, dollars } from "./InvoicesScreen";
import { parseRate, rateText } from "./clientRate";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");

export function SettingsScreen() {
  const [s, setS] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rate, setRate] = useState("");
  const [clientRate, setClientRate] = useState("");
  const [clientRateKey, setClientRateKey] = useState(() => crypto.randomUUID());
  const [holiday, setHoliday] = useState({ day: "", name: "" });
  const [mileage, setMileage] = useState({ id: crypto.randomUUID(), perMile: "", from: "" });
  const [closeTo, setCloseTo] = useState("");
  useEffect(() => { api.get().then((x) => { setS(x); setRate(String(x.costRateCents / 100)); }, (e) => setError(message(e))); }, []);

  async function run(f: () => Promise<Settings>, done: string) {
    setError(""); setNotice("");
    try { const x = await f(); setS(x); setRate(String(x.costRateCents / 100)); setNotice(done); return true; } catch (e) { setError(message(e)); return false; }
  }
  function saveRate(e: FormEvent) {
    e.preventDefault();
    const n = Number(rate);
    if (!Number.isFinite(n) || n <= 0) { setError("The rate must be a number of dollars above $0."); return; }
    void run(() => api.setCostRate(Math.round(n * 100)), "Cost rate saved. Time logged from now on uses it; earlier time keeps its cost.");
  }
  async function saveClientRate(e: FormEvent) {
    e.preventDefault();
    const cents = parseRate(clientRate);
    if (cents === null) { setError("Enter dollars an hour above $0 and at most $1,000, like 120."); return; }
    if (await run(() => api.setDefaultClientRate(clientRateKey, cents), `Default client rate saved at ${rateText(cents)} an hour. Time logged from now on uses it; earlier time keeps its rate.`)) {
      setClientRate(""); setClientRateKey(crypto.randomUUID());
    }
  }
  async function addHoliday(e: FormEvent) {
    e.preventDefault();
    if (await run(() => api.addHoliday(holiday.day, holiday.name), `${holiday.name} added.`)) setHoliday({ day: "", name: "" });
  }

  async function addMileage(e: FormEvent) {
    e.preventDefault();
    if (await run(() => api.addMileageRate(mileage.id, mileage.perMile.trim(), mileage.from), `Mileage rate of $${mileage.perMile} a mile added from ${mileage.from}.`)) {
      setMileage({ id: crypto.randomUUID(), perMile: "", from: "" });
    }
  }

  const monthName = (end: string) => new Date(`${end}T12:00:00`).toLocaleDateString([], { month: "long", year: "numeric" });
  function closeBooks(e: FormEvent) {
    e.preventDefault();
    if (!closeTo) return;
    void run(() => api.closeBooks(closeTo), `The books are closed through ${day(closeTo)}. Nothing dated on or before it can change now.`);
  }

  if (!s) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  const upcoming = s.holidays.filter((h) => h.day >= s.today), past = s.holidays.filter((h) => h.day < s.today);
  return (
    <>
      <h1>Settings</h1>
      <p className="muted">What Taper sets once for everyone. {s.canChange ? "Partners and owners change these." : "Only partners and owners change these."}</p>
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}

      <section className="panel" style={{ margin: "1rem 0" }}>
        <h2 style={{ marginTop: 0 }}>Cost of an hour</h2>
        <p className="muted small">The loaded cost of an hour of anyone's time, used for time cost in Time, Projects and Reports. It is saved on each entry when logged, so a change applies from now on and never rewrites earlier time.</p>
        {s.canChange ? (
          <form className="row" onSubmit={saveRate}>
            <label>Dollars an hour<input type="number" min="0" max="1000" step="0.01" value={rate} onChange={(e) => setRate(e.target.value)} style={{ width: "8rem" }} /></label>
            <button className="primary">Save</button>
          </form>
        ) : <p><strong>{dollars(s.costRateCents)}</strong> an hour</p>}
      </section>

      <section className="panel" style={{ margin: "1rem 0" }}>
        <h2 style={{ marginTop: 0 }}>Default client rate</h2>
        <p className="muted small">What an hour of client work is worth for customers without their own rate. A change applies to time logged from now on; hours already logged keep the rate they had.</p>
        <p><strong>{rateText(s.defaultClientRate.cents)}</strong> an hour{s.defaultClientRate.setByName && s.defaultClientRate.from ? <span className="muted"> · set by {s.defaultClientRate.setByName}, {day(s.defaultClientRate.from)}</span> : null}</p>
        {s.canChange && (
          <form className="row" onSubmit={saveClientRate} noValidate>
            <label>New rate, dollars an hour<input inputMode="decimal" value={clientRate} placeholder={String(s.defaultClientRate.cents / 100)} onChange={(e) => setClientRate(e.target.value)} style={{ width: "8rem" }} /></label>
            <button className="primary">Save rate</button>
          </form>
        )}
      </section>

      <section className="panel" style={{ margin: "1rem 0" }}>
        <h2 style={{ marginTop: 0 }}>Company holidays</h2>
        <p className="muted small">Days nobody works. Schedule skips them like a weekend, and Workload takes them out of everyone's hours.</p>
        {s.canChange && (
          <form className="row" style={{ flexWrap: "wrap" }} onSubmit={addHoliday}>
            <label>Day<input type="date" required value={holiday.day} onChange={(e) => setHoliday({ ...holiday, day: e.target.value })} /></label>
            <label>Name<input required maxLength={100} value={holiday.name} placeholder="Christmas Day" onChange={(e) => setHoliday({ ...holiday, name: e.target.value })} /></label>
            <button className="primary">Add holiday</button>
          </form>
        )}
        {upcoming.length === 0 ? <p className="muted">No holidays coming up.</p> : (
          <div className="table-scroll"><table>
            <thead><tr><th>Day</th><th>Holiday</th><th>Added by</th><th /></tr></thead>
            <tbody>{upcoming.map((h) => (
              <tr key={h.day}><td>{day(h.day)}</td><td>{h.name}</td><td className="muted">{h.byName ?? ""}</td>
                <td>{s.canChange && <button className="link" onClick={() => void run(() => api.removeHoliday(h.day), `${h.name} removed.`)}>Remove</button>}</td></tr>
            ))}</tbody>
          </table></div>
        )}
        {past.length > 0 && <p className="muted small">{past.length} past {past.length === 1 ? "holiday" : "holidays"} kept for earlier schedules.</p>}
      </section>

      {s.mileageRates && (
        <section className="panel" style={{ margin: "1rem 0" }}>
          <h2 style={{ marginTop: 0 }}>Closed months</h2>
          <p>{s.closedThrough ? <>The books are closed through <strong>{day(s.closedThrough)}</strong>.</> : "No month is closed yet."}</p>
          <p className="muted small">Close a month once its figures are reported. Nothing dated in a closed month can be added, changed, paid, voided or undone, so its profit and loss stays as reported. Months close in order; whoever closed a month reopens it.</p>
          {s.canChange && (
            <form className="row" style={{ flexWrap: "wrap" }} onSubmit={closeBooks}>
              <label>Close the books through
                <select value={closeTo} onChange={(e) => setCloseTo(e.target.value)} required>
                  <option value="">Choose a month…</option>
                  {s.monthEnds.filter((m) => !s.closedThrough || m > s.closedThrough).map((m) => <option key={m} value={m}>{monthName(m)} (through {day(m)})</option>)}
                </select>
              </label>
              <button className="primary" disabled={!closeTo}>Close</button>
              {s.closedThrough && (
                <button type="button" className="secondary" onClick={() => {
                  const back = [...s.monthEnds].reverse().find((m) => m < s.closedThrough!) ?? null;
                  if (window.confirm(`Reopen ${monthName(s.closedThrough!)}? Its figures can then change.`)) void run(() => api.reopenBooks(back), `${monthName(s.closedThrough!)} is open again.`);
                }}>Reopen {monthName(s.closedThrough)}</button>
              )}
            </form>
          )}
        </section>
      )}

      {s.mileageRates && (
        <section className="panel" style={{ margin: "1rem 0" }}>
          <h2 style={{ marginTop: 0 }}>Mileage rate</h2>
          <p className="muted small">What a mile driven for Taper is paid back at. A mileage expense uses the rate in force on its trip date. A rate in force never changes; a new one starts on a later date, so trips already paid keep their rate.</p>
          {s.mileageRates.length === 0 ? <p className="muted">No mileage rate yet, so mileage expenses can't be added.</p> : (
            <div className="table-scroll"><table>
              <thead><tr><th>From</th><th style={{ textAlign: "right" }}>Per mile</th><th /></tr></thead>
              <tbody>{s.mileageRates.map((r) => (
                <tr key={r.from}><td>{day(r.from)}</td><td style={{ textAlign: "right" }}>${Number(r.perMile).toFixed(r.perMile.split(".")[1]?.length && r.perMile.split(".")[1]!.length > 2 ? r.perMile.split(".")[1]!.length : 2)}</td>
                  <td className="muted small">{r.inForce ? "In force" : r.from > s.today ? "Starts later" : ""}</td></tr>
              ))}</tbody>
            </table></div>
          )}
          {s.canChange && (
            <form className="row" style={{ flexWrap: "wrap" }} onSubmit={addMileage}>
              <label>Dollars a mile<input required inputMode="decimal" placeholder="0.70" value={mileage.perMile} onChange={(e) => setMileage({ ...mileage, perMile: e.target.value })} style={{ width: "7rem" }} /></label>
              <label>From<input type="date" required value={mileage.from} onChange={(e) => setMileage({ ...mileage, from: e.target.value })} /></label>
              <button className="primary">Add rate</button>
            </form>
          )}
        </section>
      )}

      <section className="panel" style={{ margin: "1rem 0" }}>
        <h2 style={{ marginTop: 0 }}>Time zone</h2>
        <p>{s.timeZone} <span className="muted small">· today is {day(s.today)}</span></p>
        <p className="muted small">Desk's "today" is the day here. It is the site's DESK_TIME_ZONE setting, changed where the site is hosted.</p>
      </section>
    </>
  );
}
