import { useEffect, useState, type FormEvent } from "react";
import { ApiError, api, type Me } from "./api";
import { LogoMark } from "./icons";
import { Shell } from "./Shell";
import { ClientPortal } from "./ClientPortal";

/** Logo 7 and the wordmark, for the sign-in card. */
function Logo() {
  return (
    <div className="logo" aria-label="Taper">
      <LogoMark size={36} />
      <span aria-hidden="true">TAPER</span>
      <span className="logo-sub" aria-hidden="true">Support</span>
    </div>
  );
}

function SignIn({ onSignedIn }: { onSignedIn: (me: Me) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      onSignedIn(await api.signIn(email, password));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Can't reach the server. Try again.");
      setPassword("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="center login">
      <form className="card" onSubmit={submit}>
        <Logo />
        <div><h1>Sign in</h1><p className="muted small login-sub">Use the email your company gave us.</p></div>
        <label>Email
          <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>Password
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <p role="alert" className="error">{error}</p>}
        <button type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        <p className="muted small login-note">You will only see your own company's tickets.</p>
      </form>
      <p className="muted small login-staff">Taper staff sign in here too.</p>
    </main>
  );
}

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);

  useEffect(() => {
    api.me().then(setMe, () => setMe(null));
  }, []);

  if (me === undefined) return <main className="center"><p className="muted">Loading…</p></main>;
  if (me === null) return <SignIn onSignedIn={setMe} />;
  if (me.user.kind === "client") return <ClientPortal me={me} onSignedOut={() => setMe(null)} signOut={async () => { try { await api.signOut(); } finally { setMe(null); } }} />;
  return <Shell me={me} onSignedOut={() => setMe(null)} />;
}
