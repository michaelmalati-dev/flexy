import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useModal } from "./modal";
import { ApiError, access, type AccessUser, type Me, type Policy, type RoleInfo } from "./api";
import { Suggestions } from "./Suggestions";
import { Icon } from "./icons";
import { Pill } from "./kit";
import { roleLabel } from "./kit-math";

export type AccessMode = "client" | "staff" | "own";

const label = (role: string) => role.replace("_", " ");
const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");

// 16 characters from an alphabet without look-alikes, from the browser's secure random source.
function generatePassword(): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "Never";
}

export function AccessScreen({ me, mode }: { me: Me; mode: AccessMode }) {
  const [tab, setTab] = useState<"people" | "security">("people");
  const title = mode === "client" ? "Client access" : mode === "staff" ? "Access" : "People";
  const canPolicy = me.can.includes("access:manage") && mode === "client";
  return (
    <>
      <h1>{title}</h1>
      <p className="muted">
        {mode === "client" && "Logins for the people at your customers. A client sees only their own company's tickets."}
        {mode === "staff" && "Logins for the team and what each role may do."}
        {mode === "own" && "The people at your company who can use the support portal."}
      </p>
      {mode === "client" && <Suggestions screen="client-access" />}
      {canPolicy && (
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === "people"} className={tab === "people" ? "tab on" : "tab"} onClick={() => setTab("people")}>People</button>
          <button role="tab" aria-selected={tab === "security"} className={tab === "security" ? "tab on" : "tab"} onClick={() => setTab("security")}>Roles and security</button>
        </div>
      )}
      {tab === "people" || !canPolicy ? <People me={me} mode={mode} /> : <Security />}
    </>
  );
}

export function People({ me, mode, companyId }: { me: Me; mode: AccessMode; companyId?: string | undefined }) {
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

  const wantKind = mode === "staff" ? "staff" : "client";
  const shown = (users ?? []).filter((u) => (mode === "own" || u.kind === wantKind) && (!companyId || u.partyId === companyId));
  const myRoles = roles.filter((r) => r.kind === wantKind);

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
  return (
    <div className="stack">
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <div><button className="primary" onClick={() => setAdding(!adding)}>{adding ? "Cancel" : "Add login"}</button></div>
      {adding && (
        <AddLogin mode={mode} companyId={companyId} roles={myRoles} companies={companies} minLength={minLength}
          onCreated={(name, password) => { setAdding(false); setNotice(`Login for ${name} created. Password: ${password} — share it securely; they should change it after signing in.`); void reload(); }}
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

const FIELDS: { key: keyof Policy; label: string; min: number; max: number; unit: string }[] = [
  { key: "minPasswordLength", label: "Shortest password", min: 8, max: 128, unit: "characters" },
  { key: "maxFailedAttempts", label: "Wrong passwords before a lockout", min: 3, max: 20, unit: "attempts" },
  { key: "lockoutMinutes", label: "Lockout lasts", min: 1, max: 1440, unit: "minutes" },
  { key: "sessionHours", label: "Team sessions last", min: 1, max: 720, unit: "hours" },
  { key: "clientSessionHours", label: "Client sessions last", min: 1, max: 720, unit: "hours" },
];

function Security() {
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [roles, setRoles] = useState<RoleInfo[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    access.roles().then((r) => { setPolicy(r.policy); setRoles(r.roles); }, (e) => setError(message(e)));
  }, []);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!policy) return;
    setError(""); setNotice("");
    try { setPolicy(await access.savePolicy(policy)); setNotice("Security rules saved. They apply from the next sign-in."); } catch (err) { setError(message(err)); }
  }

  if (!policy) return error ? <p role="alert" className="error">{error}</p> : <p className="muted">Loading…</p>;
  return (
    <div className="stack">
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <form className="inline-form" onSubmit={save}>
        {FIELDS.map((f) => (
          <label key={f.key}>{f.label} ({f.unit})
            <input type="number" required min={f.min} max={f.max} step={1} value={policy[f.key]}
              onChange={(e) => setPolicy({ ...policy, [f.key]: Number(e.target.value) })} />
          </label>
        ))}
        <button type="submit" className="primary">Save rules</button>
      </form>
      <h2 className="h2">What each role may do</h2>
      <div className="table-scroll"><table>
        <thead><tr><th>Role</th><th>Can</th></tr></thead>
        <tbody>
          {roles.map((r) => (
            <tr key={r.role}>
              <td>{label(r.role)} <span className="muted">({r.kind})</span></td>
              <td>{r.actions.map((a) => <span key={a} className="chip">{a}</span>)}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </div>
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
