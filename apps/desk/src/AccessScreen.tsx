import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useModal } from "./modal";
import { ApiError, access, type AccessChange, type AccessUser, type Me, type RoleInfo, type TeamCheck } from "./api";
import { Icon } from "./icons";
import { Avatar, Card, PageHead, Pill } from "./kit";
import { roleLabel } from "./kit-math";
import { ClientAccessScreen } from "./ClientAccessScreen";
import { MATRIX_COLUMNS, PERMISSION_ROWS, changeText, changeWhen, columnHas, generatePassword } from "./access-math";
import { useGo } from "./go";

export type AccessMode = "client" | "staff" | "own";

const label = (role: string) => role.replace("_", " ");
const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "Never";
}

/**
 * The approval rules the build enforces (decisions 9, 16, 21, 22, 24 and the
 * period close), shown as always on: none of them can be switched off. The
 * canvas's "Bills over $5,000: two approvals" and "Only an owner can lock or
 * reopen a month" are not rules here.
 */
export const APPROVAL_RULES: readonly { name: string; rule: string }[] = [
  { name: "Ideas", rule: "One owner or partner approves. Nobody approves their own idea." },
  { name: "Bills over $500", rule: "One owner or partner approves. The person who entered it cannot." },
  { name: "Expenses over $500", rule: "One owner or partner approves. Nobody approves their own expense or one they entered." },
  { name: "Timesheets", rule: "A partner or owner approves. Nobody approves their own hours." },
  { name: "Posted journals", rule: "Cannot be edited or deleted. Mistakes are reversed with a new journal." },
  { name: "Month locks", rule: "Partners and owners close months, in order. Whoever closed a month can reopen it." },
];

/** Access for the team (B4 slice 13): "Who can do what" as the canvas draws it, with the team's logins below (decision 46). */
function TeamAccess({ me }: { me: Me }) {
  const go = useGo();
  const [roles, setRoles] = useState<RoleInfo[]>([]);
  const [changes, setChanges] = useState<AccessChange[] | null>(null);
  const [checks, setChecks] = useState<TeamCheck[] | null>(null);
  const [invite, setInvite] = useState(0);
  const [error, setError] = useState("");
  const loadSide = useCallback(async () => {
    try {
      const [r, c, k] = await Promise.all([access.roles(), access.changes(), access.checks()]);
      setRoles(r.roles); setChanges(c); setChecks(k);
    } catch (e) { setError(message(e)); }
  }, []);
  useEffect(() => { void loadSide(); }, [loadSide]);
  return (
    <>
      <PageHead title="Who can do what" subtitle="Roles, approval rules and a check on who can approve their own work"
        actions={<button className="primary" onClick={() => { setInvite((n) => n + 1); setTimeout(() => document.getElementById("team-logins")?.scrollIntoView({ block: "start" }), 50); }}>
          <Icon name="plus" size={16} color="#fff" />Invite someone</button>} />
      {error && <p role="alert" className="error">{error}</p>}
      <div className="split-main access-split">
        <div className="main-stack">
          <section aria-labelledby="roles-h" className="access-section">
            <h2 id="roles-h" className="section-h">Roles</h2>
            <div className="kit-card flush"><div className="table-scroll"><table className="matrix team-matrix">
              <thead><tr><th>Permission</th>{MATRIX_COLUMNS.map((c) => <th key={c.label}>{c.label}</th>)}</tr></thead>
              <tbody>
                {PERMISSION_ROWS.map((row) => (
                  <tr key={row.label}>
                    <td>{row.label}</td>
                    {MATRIX_COLUMNS.map((c) => (
                      <td key={c.label}>{columnHas(roles, c, row.action)
                        ? <span className="yes" role="img" aria-label={`${c.label}: yes`}><Icon name="check" size={16} /></span>
                        : <span className="none-word">None</span>}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table></div></div>
            <p className="muted small">Read from what each role can really do. The build's roles are owner, partner, member and viewer for the team, and client admin, client user and client viewer for clients.</p>
          </section>
          <section aria-labelledby="changes-h" className="access-section">
            <h2 id="changes-h" className="section-h">Recent changes</h2>
            {changes && changes.length === 0 ? <p className="muted">No changes to team logins yet.</p> : (
              <div className="kit-card flush"><div className="table-scroll"><table className="changes-table">
                <thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead>
                <tbody>{(changes ?? []).map((c, i) => (
                  <tr key={`${c.at}-${i}`}>
                    <td className="nowrap">{changeWhen(c.at)}</td>
                    <td>{c.byName ? <span className="who-cell"><Avatar name={c.byName} seed={c.byId ?? c.byName} size={24} /><span className="sr-only">{c.byName}</span></span> : <span className="muted">Setup</span>}</td>
                    <td>{changeText(c)}</td>
                  </tr>
                ))}</tbody>
              </table></div></div>
            )}
          </section>
        </div>
        <div className="side-stack">
          <Card title="Approval rules" className="set-card">
            {APPROVAL_RULES.map((r) => (
              <div key={r.name} className="set-row">
                <div className="set-text"><b className="set-label">{r.name}</b><span className="set-help">{r.rule}</span></div>
                <Pill tone="green">On</Pill>
              </div>
            ))}
          </Card>
          <Card title="Checks Taper ran today" subtitle="Separation of duties and access" className="set-card">
            {(checks ?? []).map((k) => (
              <div key={k.kind} className="check-row">
                <span className={k.found ? "check-icon warn" : "check-icon ok"} aria-hidden="true"><Icon name={k.found ? "alert" : "check"} size={16} /></span>
                <span className="check-text">{k.label}</span>
                {k.found > 0 && go && <button type="button" className="secondary small-btn" onClick={() => go(k.screen)}>Open</button>}
              </div>
            ))}
            {checks === null && <p className="muted">Checking…</p>}
          </Card>
        </div>
      </div>
      <div id="team-logins" className="below-mock">
        <Card title="Team logins" subtitle="Each person signs in with their own email. Role, Disable and Set password are here.">
          <People me={me} mode="staff" openAdd={invite} hideAddButton onChanged={() => void loadSide()} />
        </Card>
      </div>
    </>
  );
}

export function AccessScreen({ me, mode, onGo }: { me: Me; mode: AccessMode; onGo?: (page: string) => void }) {
  if (mode === "client") return <ClientAccessScreen me={me} {...(onGo ? { onPreview: () => onGo("client-view") } : {})} />;
  if (mode === "staff") return <TeamAccess me={me} />;
  return (
    <>
      <h1>People</h1>
      <p className="muted">The people at your company who can use the support portal.</p>
      <People me={me} mode={mode} />
    </>
  );
}

export function People({ me, mode, companyId, openAdd = 0, hideAddButton = false, onChanged }: {
  me: Me; mode: AccessMode; companyId?: string | undefined;
  /** Opens the add form each time it goes up (Access's "Invite someone" in the page header, B4 slice 13). */
  openAdd?: number; hideAddButton?: boolean; onChanged?: () => void;
}) {
  const [users, setUsers] = useState<AccessUser[] | null>(null);
  const [roles, setRoles] = useState<RoleInfo[]>([]);
  const [companies, setCompanies] = useState<{ id: string; name: string }[]>([]);
  const [minLength, setMinLength] = useState(12);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [adding, setAdding] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [u, r, c] = await Promise.all([access.users(), access.roles(), access.companies()]);
      setUsers(u); setRoles(r.roles); setCompanies(c);
      if (r.policy) setMinLength(r.policy.minPasswordLength);
    } catch (e) { setError(message(e)); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => { if (openAdd > 0) setAdding(true); }, [openAdd]);

  const wantKind = mode === "staff" ? "staff" : "client";
  const shown = (users ?? []).filter((u) => (mode === "own" || u.kind === wantKind) && (!companyId || u.partyId === companyId));
  const myRoles = roles.filter((r) => r.kind === wantKind);

  async function act(work: () => Promise<unknown>, done: string) {
    setError(""); setNotice("");
    try { await work(); setNotice(done); await reload(); onChanged?.(); } catch (e) { setError(message(e)); }
  }

  async function reset(u: AccessUser) {
    const password = generatePassword();
    if (!window.confirm(`Set a new password for ${u.name}? Their sessions end now.`)) return;
    await act(() => access.resetPassword(u.id, password), `New password for ${u.name}: ${password} — share it securely; they should change it after signing in.`);
  }

  if (users === null && !error) return <p className="muted">Loading…</p>;
  return (
    <div className="stack">
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {(!hideAddButton || adding) && <div><button className={hideAddButton ? "secondary" : "primary"} onClick={() => setAdding(!adding)}>{adding ? "Cancel" : "Add login"}</button></div>}
      {adding && (
        <AddLogin mode={mode} companyId={companyId} roles={myRoles} companies={companies} minLength={minLength}
          onCreated={(name, password) => { setAdding(false); setNotice(`Login for ${name} created. Password: ${password} — share it securely; they should change it after signing in.`); void reload(); onChanged?.(); }}
          onError={setError} />
      )}
      <div className="table-scroll"><table>
        <thead><tr><th>Name</th><th>Email</th>{mode !== "staff" && !companyId && <th>Company</th>}<th>Role</th><th>Status</th><th>Last sign-in</th><th><span className="sr">Actions</span></th></tr></thead>
        <tbody>
          {shown.map((u) => {
            const self = u.id === me.user.id;
            const locked = u.lockedUntil && new Date(u.lockedUntil) > new Date();
            const sameKindRoles = roles.filter((r) => r.kind === u.kind);
            return (
              <tr key={u.id} className={u.status === "disabled" ? "off" : ""}>
                <td>{u.name}{self && <span className="muted"> (you)</span>}</td>
                <td>{u.email}</td>
                {mode !== "staff" && !companyId && <td>{u.companyName ?? "Taper"}</td>}
                <td>
                  <select aria-label={`Role for ${u.name}`} value={u.role} disabled={self || !sameKindRoles.some((r) => r.role === u.role)}
                    onChange={(e) => void act(() => access.setRole(u.id, e.target.value), `${u.name} is now ${label(e.target.value)}.`)}>
                    {sameKindRoles.map((r) => <option key={r.role} value={r.role}>{label(r.role)}</option>)}
                    {!sameKindRoles.some((r) => r.role === u.role) && <option value={u.role}>{label(u.role)}</option>}
                  </select>
                </td>
                <td><span className={`badge ${u.status}`}>{u.status}</span>{locked && <span className="badge locked">locked</span>}</td>
                <td>{when(u.lastSignIn)}</td>
                <td className="actions">
                  {!self && (u.status === "active"
                    ? <button className="link" onClick={() => void act(() => access.setStatus(u.id, "disabled"), `${u.name} is disabled.`)}>Disable</button>
                    : <button className="link" onClick={() => void act(() => access.setStatus(u.id, "active"), `${u.name} is active again.`)}>Enable</button>)}
                  {!self && <button className="link" onClick={() => void reset(u)}>Set password</button>}
                </td>
              </tr>
            );
          })}
          {shown.length === 0 && <tr><td colSpan={7} className="muted">No logins yet.</td></tr>}
        </tbody>
      </table></div>
    </div>
  );
}

/** "Today, 8:12 am", "Dec 3", "Never signed in": the canvas's Portal logins card. */
function lastIn(iso: string | null): string {
  if (!iso) return "Never signed in";
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return `Today, ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).toLowerCase()}`;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
}

/**
 * A customer's portal logins as the canvas's Customer page lists them (B4
 * slice 4): each person with their role, last sign-in and status. Role,
 * Disable and Set password sit behind each row's Manage button; "Invite
 * someone" makes a login with a starting password shown once, since Desk sends
 * no invite links (decision 40).
 */
export function PortalLoginsCard({ me, companyId, companyName }: { me: Me; companyId: string; companyName: string }) {
  const [users, setUsers] = useState<AccessUser[] | null>(null);
  const [roles, setRoles] = useState<RoleInfo[]>([]);
  const [minLength, setMinLength] = useState(12);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [adding, setAdding] = useState(false);
  const [managing, setManaging] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const [u, r] = await Promise.all([access.users(), access.roles()]);
      setUsers(u); setRoles(r.roles);
      if (r.policy) setMinLength(r.policy.minPasswordLength);
    } catch (e) { setError(message(e)); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  const shown = (users ?? []).filter((u) => u.kind === "client" && u.partyId === companyId);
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
  return (
    <section className="kit-card logins-card" aria-labelledby="logins-h">
      <div className="kit-card-head"><div><h3 id="logins-h">Portal logins</h3><p className="kit-sub">Each person signs in with their own email</p></div></div>
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {users === null && !error && <p className="muted">Loading…</p>}
      <ul className="login-list">
        {shown.map((u) => {
          const locked = u.lockedUntil && new Date(u.lockedUntil) > new Date();
          return (
            <li key={u.id} className={u.status === "disabled" ? "off" : ""}>
              <div className="login-row">
                <div className="login-who"><strong>{u.name}</strong><span className="muted small">{roleLabel(u.role)} · {lastIn(u.lastSignIn)}</span>
                  <button type="button" className="link manage-link" aria-expanded={managing === u.id} aria-label={`Manage ${u.name}`} onClick={() => setManaging(managing === u.id ? null : u.id)}>Manage</button>
                </div>
                <span className="login-state">
                  <Pill tone={u.status === "active" ? "green" : u.status === "invited" ? "indigo" : "gray"}>{u.status === "active" ? "Active" : u.status === "invited" ? "Invited" : "Disabled"}</Pill>
                  {locked && <Pill tone="amber">Locked</Pill>}
                </span>
              </div>
              {managing === u.id && (
                <div className="login-manage">
                  <label>Role
                    <select value={u.role} onChange={(e) => void act(() => access.setRole(u.id, e.target.value), `${u.name} is now ${label(e.target.value)}.`)}>
                      {clientRoles.map((r) => <option key={r.role} value={r.role}>{roleLabel(r.role)}</option>)}
                    </select>
                  </label>
                  <span className="row">
                    {u.status === "active"
                      ? <button type="button" className="secondary" onClick={() => void act(() => access.setStatus(u.id, "disabled"), `${u.name} is disabled.`)}>Disable</button>
                      : <button type="button" className="secondary" onClick={() => void act(() => access.setStatus(u.id, "active"), `${u.name} is active again.`)}>Enable</button>}
                    <button type="button" className="secondary" onClick={() => void reset(u)}>Set password</button>
                  </span>
                </div>
              )}
            </li>
          );
        })}
        {users !== null && shown.length === 0 && <li className="muted small">No logins yet.</li>}
      </ul>
      <button type="button" className="secondary wide-btn" aria-expanded={adding} onClick={() => setAdding(!adding)}><Icon name="plus" size={16} />{adding ? "Cancel" : "Invite someone"}</button>
      {adding && (
        <AddLogin mode="client" companyId={companyId} roles={clientRoles} companies={[{ id: companyId, name: companyName }]} minLength={minLength}
          onCreated={(name, password) => { setAdding(false); setNotice(`Login for ${name} created. Password: ${password} — share it securely; they should change it after signing in.`); void reload(); }}
          onError={setError} />
      )}
      <p className="muted small" style={{ margin: 0 }}>They see only {companyName} tickets. Ending a login takes effect right away.</p>
    </section>
  );
}

function AddLogin({ mode, companyId, roles, companies, minLength, onCreated, onError }: {
  mode: AccessMode; companyId?: string | undefined; roles: RoleInfo[]; companies: { id: string; name: string }[]; minLength: number;
  onCreated: (name: string, password: string) => void; onError: (m: string) => void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState(roles[0]?.role ?? "");
  const [partyId, setPartyId] = useState(companyId ?? companies[0]?.id ?? "");
  const [password, setPassword] = useState(generatePassword);
  const [busy, setBusy] = useState(false);
  const needsCompany = mode === "client";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); onError("");
    try {
      await access.create({ name, email, role, password, ...(needsCompany ? { partyId } : {}) });
      onCreated(name, password);
    } catch (err) { onError(message(err)); } finally { setBusy(false); }
  }

  return (
    <form className="inline-form" onSubmit={submit}>
      <label>Name<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label>Email<input type="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      <label>Role
        <select value={role} onChange={(e) => setRole(e.target.value)}>{roles.map((r) => <option key={r.role} value={r.role}>{label(r.role)}</option>)}</select>
      </label>
      {needsCompany && (
        <label>Company
          <select required value={partyId} onChange={(e) => setPartyId(e.target.value)}>{companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        </label>
      )}
      <label>Starting password (at least {minLength})
        <span className="row">
          <input required minLength={minLength} value={password} onChange={(e) => setPassword(e.target.value)} />
          <button type="button" className="link" onClick={() => setPassword(generatePassword())}>Generate</button>
        </span>
      </label>
      <button type="submit" className="primary" disabled={busy}>{busy ? "Creating…" : "Create login"}</button>
    </form>
  );
}

export function AccountDialog({ onClose }: { onClose: () => void }) {
  const [oldPassword, setOld] = useState("");
  const [newPassword, setNew] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    try { await access.changeMyPassword(oldPassword, newPassword); setDone(true); } catch (err) { setError(message(err)); }
  }
  // Focus moves in, Tab stays inside, Escape closes it (QA round 3, L-12; round 4, M-12).
  const box = useRef<HTMLDivElement>(null);
  useModal(box, onClose);
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Change password" ref={box}>
      <form className="card" onSubmit={submit}>
        <h1>Change password</h1>
        {done ? <p role="status" className="notice">Password changed. Your other sessions have ended.</p> : (
          <>
            <label>Current password<input type="password" autoComplete="current-password" required value={oldPassword} onChange={(e) => setOld(e.target.value)} /></label>
            <label>New password<input type="password" autoComplete="new-password" required value={newPassword} onChange={(e) => setNew(e.target.value)} /></label>
            {error && <p role="alert" className="error">{error}</p>}
            <button type="submit" className="primary">Change password</button>
          </>
        )}
        <button type="button" className="link" onClick={onClose}>{done ? "Close" : "Cancel"}</button>
      </form>
    </div>
  );
}
