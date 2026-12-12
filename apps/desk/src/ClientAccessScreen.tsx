// Client access and Client roles and security (B4 slice 10), as the canvas
// draws them: number cards, the logins list with All / Invited / Inactive,
// "Invite to the portal" and "Recent sign-ins" beside it; and the role table
// with the security rules.
//
// Left out, with no dead buttons (decision 40): Invite many, Resend and the
// invite link (there are no invite links; a new login gets a starting password
// shown once), "Using the second step", the second-step, single sign-on,
// allowed-domain and Portal look rows (none exist), and the matrix rows for
// invoices and hours (a client can't see them). Role names are the build's own
// (decision 39). Manage keeps the role, Disable and Set password of the
// logins table the build had (decision 46).

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { ApiError, access, type AccessOverview, type AccessUser, type Me, type Policy, type RoleInfo } from "./api";
import { CLIENT_ABILITIES, generatePassword, feedLines, lastSignInText, loginState, peopleLine, stateLabel } from "./access-math";
import { Icon } from "./icons";
import { Avatar, Card, PageHead, Pill, StatCard } from "./kit";
import { roleLabel } from "./kit-math";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const FILTERS = [["all", "All"], ["invited", "Invited"], ["inactive", "Inactive"]] as const;
type Filter = (typeof FILTERS)[number][0];

export function ClientAccessScreen({ me, onPreview }: { me: Me; onPreview?: () => void }) {
  const [view, setView] = useState<"logins" | "security">("logins");
  const canPolicy = me.can.includes("access:manage");
  return view === "security" && canPolicy ? <ClientSecurity onBack={() => setView("logins")} {...(onPreview ? { onPreview } : {})} /> : <ClientLogins me={me} onSecurity={canPolicy ? () => setView("security") : undefined} />;
}

function ClientLogins({ me, onSecurity }: { me: Me; onSecurity: (() => void) | undefined }) {
  const [users, setUsers] = useState<AccessUser[] | null>(null);
  const [roles, setRoles] = useState<RoleInfo[]>([]);
  const [companies, setCompanies] = useState<{ id: string; name: string }[]>([]);
  const [overview, setOverview] = useState<AccessOverview | null>(null);
  const [minLength, setMinLength] = useState(12);
  const [filter, setFilter] = useState<Filter>("all");
  const [managing, setManaging] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const now = Date.now();

  const reload = useCallback(async () => {
    try {
      const [u, r, c, o] = await Promise.all([access.users(), access.roles(), access.companies(), access.overview()]);
      setUsers(u); setRoles(r.roles); setCompanies(c); setOverview(o);
      if (r.policy) setMinLength(r.policy.minPasswordLength);
    } catch (e) { setError(message(e)); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);

  const clients = useMemo(() => (users ?? []).filter((u) => u.kind === "client"), [users]);
  const counts = { all: clients.length, invited: clients.filter((u) => loginState(u, now) === "invited").length, inactive: clients.filter((u) => loginState(u, now) === "inactive").length };
  const shown = clients.filter((u) => filter === "all" || loginState(u, now) === filter);
  const clientRoles = roles.filter((r) => r.kind === "client");

  async function act(work: () => Promise<unknown>, done: string) {
    setError(""); setNotice("");
    try { await work(); setNotice(done); await reload(); } catch (e) { setError(message(e)); }
  }
  async function reset(u: AccessUser) {
    const password = generatePassword();
    if (!window.confirm(`Set a new password for ${u.name}? Their sessions end now.`)) return;
    await act(() => access.resetPassword(u.id, password), `New password for ${u.name}: ${password} — share it securely; they should change it after signing in.`);
  }

  if (users === null && !error) return <p className="muted">Loading…</p>;
  const o = overview;
  return (
    <>
      <PageHead title="Client access" subtitle={o ? peopleLine(o.clientLogins, o.companiesWithLogins, companies.length) : ""}
        actions={onSecurity && <button type="button" className="secondary" onClick={onSecurity}><Icon name="shield" size={16} /> Roles and security</button>} />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {o && (
        <div className="stat-grid">
          <StatCard label="Client logins" value={o.clientLogins} note={`${o.neverSignedIn} invited, not yet in`} noteTone="indigo" />
          <StatCard label="Active in 30 days" value={o.activeIn30} note={`Of ${o.clientLogins} logins`}
            {...(o.activeByWeek.length >= 2 ? { spark: { values: o.activeByWeek, label: "Client logins that signed in each week, last eight weeks", colour: "#16A34A" } } : {})} />
          <StatCard label="Failed sign-ins" value={o.failed30} note={o.failed30 ? (o.lastFailedCompany ?? "Unknown address") : "None in 30 days"} noteTone={o.failed30 ? "red" : "green"} />
        </div>
      )}
      <Suggestions screen="client-access" onChanged={() => void reload()} />
      <div className="split-side">
        <div className="split-side-main">
          <div className="chips" role="tablist" aria-label="Show">
            {FILTERS.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={filter === id} className={filter === id ? "fchip on" : "fchip"} onClick={() => setFilter(id)}>{label} {counts[id]}</button>)}
          </div>
          <div className="kit-card flush">
            <div className="table-scroll"><table className="logins-table">
              <thead><tr><th>Person</th><th>Company</th><th>Role</th><th>Status</th><th>Last sign-in</th><th><span className="sr">Actions</span></th></tr></thead>
              <tbody>
                {shown.map((u) => {
                  const st = stateLabel(u, now);
                  const locked = u.lockedUntil && new Date(u.lockedUntil).getTime() > now;
                  return (
                    <tr key={u.id} className={u.status === "disabled" ? "off" : ""}>
                      <td>
                        <span className="person"><Avatar name={u.name} size={32} /><span><strong>{u.name}</strong><span className="muted small block">{u.email}</span></span></span>
                        {managing === u.id && (
                          <div className="login-manage">
                            <label>Role
                              <select aria-label={`Role for ${u.name}`} value={u.role} onChange={(e) => void act(() => access.setRole(u.id, e.target.value), `${u.name} is now ${roleLabel(e.target.value)}.`)}>
                                {clientRoles.map((r) => <option key={r.role} value={r.role}>{roleLabel(r.role)}</option>)}
                              </select>
                            </label>
                            <span className="row">
                              {u.status === "disabled"
                                ? <button type="button" className="secondary" onClick={() => void act(() => access.setStatus(u.id, "active"), `${u.name} is active again.`)}>Enable</button>
                                : <button type="button" className="secondary" onClick={() => void act(() => access.setStatus(u.id, "disabled"), `${u.name} is disabled.`)}>Disable</button>}
                              <button type="button" className="secondary" onClick={() => void reset(u)}>Set password</button>
                            </span>
                          </div>
                        )}
                      </td>
                      <td>{u.companyName ?? ""}</td>
                      <td>{roleLabel(u.role)}</td>
                      <td><Pill tone={st.tone}>{st.text}</Pill>{locked && <Pill tone="amber">Locked</Pill>}</td>
                      <td>{lastSignInText(u.lastSignIn, now)}</td>
                      <td className="actions"><button type="button" className="secondary small-btn" aria-expanded={managing === u.id} aria-label={`Manage ${u.name}`} onClick={() => setManaging(managing === u.id ? null : u.id)}>Manage</button></td>
                    </tr>
                  );
                })}
                {shown.length === 0 && <tr><td colSpan={6} className="muted">{clients.length === 0 ? "No client logins yet." : "No logins here."}</td></tr>}
              </tbody>
            </table></div>
          </div>
        </div>
        <div className="split-side-aside">
          <InviteCard roles={clientRoles} companies={companies} minLength={minLength} onError={setError}
            onCreated={(name, password) => { setNotice(`Login for ${name} created. Starting password: ${password} — share it securely; they should change it after signing in.`); void reload(); }} />
          <Card title="Recent sign-ins">
            {o && o.recent.length === 0 && <p className="muted small">Nothing yet.</p>}
            <ul className="feed">
              {(o?.recent ?? []).map((e) => {
                const l = feedLines(e, now);
                return (
                  <li key={`${e.kind}-${e.email}-${e.at}`}>
                    <Icon name="clock" size={16} />
                    <span><strong>{l.title}</strong><span className="muted small block">{l.detail}</span></span>
                  </li>
                );
              })}
            </ul>
          </Card>
        </div>
      </div>
      <p className="muted small">Clients never see this screen. Staff use it. Each client sees only the Client view for their own company.{me.can.includes("access:manage") ? "" : ""}</p>
    </>
  );
}

function InviteCard({ roles, companies, minLength, onCreated, onError }: {
  roles: RoleInfo[]; companies: { id: string; name: string }[]; minLength: number;
  onCreated: (name: string, password: string) => void; onError: (m: string) => void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [partyId, setPartyId] = useState("");
  const [role, setRole] = useState("");
  const [password, setPassword] = useState(generatePassword);
  const [busy, setBusy] = useState(false);
  const company = partyId || companies[0]?.id || "";
  const chosenRole = role || roles.find((r) => r.role === "client_user")?.role || roles[0]?.role || "";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); onError("");
    try {
      await access.create({ name, email, role: chosenRole, password, partyId: company });
      onCreated(name, password);
      setName(""); setEmail(""); setPassword(generatePassword());
    } catch (err) { onError(message(err)); } finally { setBusy(false); }
  }
  return (
    <Card title="Invite to the portal">
      <form className="stack-form" onSubmit={submit}>
        <label>Name<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>Email<input type="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label>Company
          <select required value={company} onChange={(e) => setPartyId(e.target.value)}>{companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        </label>
        <label>Role
          <select value={chosenRole} onChange={(e) => setRole(e.target.value)}>{roles.map((r) => <option key={r.role} value={r.role}>{roleLabel(r.role)}</option>)}</select>
        </label>
        <label>Starting password (at least {minLength})
          <span className="row">
            <input required minLength={minLength} value={password} onChange={(e) => setPassword(e.target.value)} />
            <button type="button" className="link" onClick={() => setPassword(generatePassword())}>Generate</button>
          </span>
        </label>
        <button type="submit" className="primary" disabled={busy}><Icon name="mail" size={16} /> {busy ? "Creating…" : "Create login"}</button>
        <p className="muted small">The starting password is shown once for you to pass on. Desk emails the person that a login exists, never the password.</p>
      </form>
    </Card>
  );
}

const RULES: { key: keyof Policy; label: string; sub: string; min: number; max: number; unit: string }[] = [
  { key: "minPasswordLength", label: "Shortest password", sub: "Passwords shorter than this are refused", min: 8, max: 128, unit: "characters" },
  { key: "maxFailedAttempts", label: "Wrong passwords before a lockout", sub: "Then the login is locked for a while", min: 3, max: 20, unit: "attempts" },
  { key: "lockoutMinutes", label: "Lockout lasts", sub: "A locked login refuses even the right password", min: 1, max: 1440, unit: "minutes" },
  { key: "sessionHours", label: "Team sessions last", sub: "Signed out after this long", min: 1, max: 720, unit: "hours" },
  { key: "clientSessionHours", label: "Client sessions last", sub: "Signed out after this long", min: 1, max: 720, unit: "hours" },
];

function ClientSecurity({ onBack, onPreview }: { onBack: () => void; onPreview?: () => void }) {
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [roles, setRoles] = useState<RoleInfo[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => { access.roles().then((r) => { setPolicy(r.policy); setRoles(r.roles); }, (e) => setError(message(e))); }, []);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!policy) return;
    setError(""); setNotice("");
    try { setPolicy(await access.savePolicy(policy)); setNotice("Security rules saved. They apply from the next sign-in."); } catch (err) { setError(message(err)); }
  }
  const clientRoles = ["client_admin", "client_user", "client_viewer"].map((r) => roles.find((x) => x.role === r)).filter((r): r is RoleInfo => !!r);
  return (
    <>
      <PageHead crumb={<button type="button" className="link" onClick={onBack}>Client access</button>} title="Roles and security" subtitle="Applies to every client login."
        actions={<button type="button" className="secondary" onClick={onBack}><Icon name="undo" size={16} /> Back to logins</button>} />
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div className="split-side">
        <div className="split-side-main">
          <Card title="What each client role can do" subtitle="Staff set these once. They apply to every company." className="flush-card">
            <div className="table-scroll"><table className="matrix">
              <thead><tr><th>Can</th>{clientRoles.map((r) => <th key={r.role}>{roleLabel(r.role)}</th>)}</tr></thead>
              <tbody>
                {CLIENT_ABILITIES.map((a) => (
                  <tr key={a.action}>
                    <td>{a.label}</td>
                    {clientRoles.map((r) => (
                      <td key={r.role}>{r.actions.includes(a.action)
                        ? <span className="yes" role="img" aria-label="Yes"><Icon name="check" size={16} /></span>
                        : <span className="no" role="img" aria-label="No">–</span>}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table></div>
          </Card>
          <p className="muted small">A client sees only their own company's tickets. Invoices, project status and hours are not in the portal.</p>
        </div>
        <div className="split-side-aside">
          {policy && (
            <Card title="Security rules">
              <form className="rules" onSubmit={save}>
                {RULES.map((f) => (
                  <label key={f.key} className="rule-row">
                    <span><b>{f.label}</b><span className="muted small block">{f.sub}</span></span>
                    <span className="rule-input">
                      <input type="number" aria-label={f.label} required min={f.min} max={f.max} step={1} value={policy[f.key]}
                        onChange={(e) => setPolicy({ ...policy, [f.key]: Number(e.target.value) })} />
                      <span className="muted small">{f.unit}</span>
                    </span>
                  </label>
                ))}
                <div className="rule-row">
                  <span><b>End a login immediately</b><span className="muted small block">Removes access in seconds, from the Manage button</span></span>
                  <Pill tone="green">Always on</Pill>
                </div>
                <button type="submit" className="primary">Save rules</button>
              </form>
            </Card>
          )}
          {onPreview && <button type="button" className="secondary wide" onClick={onPreview}><Icon name="globe" size={16} /> Preview the client view</button>}
        </div>
      </div>
    </>
  );
}
