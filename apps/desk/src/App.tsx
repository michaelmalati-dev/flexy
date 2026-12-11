import { useEffect, useState, type FormEvent } from "react";
import { ApiError, api, type Me } from "./api";
import { LogoMark } from "./icons";
import { Shell } from "./Shell";

/** Logo 7 and the wordmark, for the sign-in card. */
function Logo() {
  return (
    <div className="logo" aria-label="Taper">
      <LogoMark size={36} />
      <span aria-hidden="true">TAPER</span>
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
    <main className="center">
      <form className="card" onSubmit={submit}>
        <Logo />
        <h1>Sign in</h1>
        <label>Email
          <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>Password
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <p role="alert" className="error">{error}</p>}
        <button type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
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
  return <Shell me={me} onSignedOut={() => setMe(null)} />;
}
