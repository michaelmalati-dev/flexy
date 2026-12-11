import { useEffect, useRef, useState, type FormEvent } from "react";
import { readLink } from "./link";
import { setCompanyTimeZone } from "./today";
import { ApiError, api, type Me } from "./api";
import { AccessScreen, AccountDialog, type AccessMode } from "./AccessScreen";
import { CustomersScreen } from "./CustomersScreen";
import { ProjectsScreen } from "./ProjectsScreen";
import { ScheduleScreen } from "./ScheduleScreen";
import { IdeasScreen } from "./IdeasScreen";
import { InvoicesScreen } from "./InvoicesScreen";
import { ApproveBillsScreen, BillsScreen } from "./BillsScreen";
import { ExpensesScreen } from "./ExpensesScreen";
import { BooksScreen } from "./BooksScreen";
import { StatementsScreen } from "./StatementsScreen";
import { ReportsScreen } from "./ReportsScreen";
import { SettingsScreen } from "./SettingsScreen";
import { OutboxScreen } from "./OutboxScreen";
import { SuppliersScreen } from "./SuppliersScreen";
import { OverviewScreen } from "./OverviewScreen";
import { CollectionsScreen } from "./CollectionsScreen";
import { MyTasksScreen } from "./MyTasksScreen";
import { LeadsScreen, PipelineScreen } from "./CrmScreens";
import { RoadmapScreen } from "./RoadmapScreen";
import { UpdatesScreen } from "./UpdatesScreen";
import { WorkloadScreen } from "./WorkloadScreen";
import { TargetsScreen, TicketsScreen } from "./TicketsScreen";
import { TimeReportScreen, TimeScreen, TimesheetsScreen } from "./TimeScreen";
import { BacklogScreen, BoardScreen } from "./WorkScreen";
import { menuFor } from "./nav";

function Logo() {
  return (
    <div className="logo" aria-label="Taper">
      <svg width="22" height="20" viewBox="0 0 22 20" aria-hidden="true"><path d="M11 1 21 19H1z" fill="currentColor" /></svg>
      <span>TAPER</span>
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

const accessMode: Record<string, AccessMode> = { "client-access": "client", access: "staff", "my-people": "own" };

function Shell({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  setCompanyTimeZone(me.timeZone); // before any screen works out "today"
  const groups = menuFor(me.user.kind, me.can);
  const first = groups[0]?.items[0];
  // An email's link opens a screen, and maybe a ticket or update on it: /?go=tickets&id=...
  const [link] = useState(() => readLink(new Set(groups.flatMap((g) => g.items.map((i) => i.id)))));
  const [page, setPage] = useState(link?.page ?? first?.id ?? "");
  // Once opened, the link leaves the address bar, so a reload starts fresh.
  useEffect(() => { if (window.location.search.includes("go=")) window.history.replaceState(null, "", window.location.pathname); }, []);
  const [account, setAccount] = useState(false);
  const [menu, setMenu] = useState(false);
  // The phone menu is a modal drawer (QA round 3, L-11): focus moves into it, Escape closes it, the page behind
  // can't be reached with Tab, and closing it puts focus back on Menu.
  const menuButton = useRef<HTMLButtonElement>(null);
  const drawerClose = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (menu) {
      drawerClose.current?.focus();
      const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(false); };
      window.addEventListener("keydown", onKey);
      wasOpen.current = true;
      return () => window.removeEventListener("keydown", onKey);
    }
    if (wasOpen.current) { wasOpen.current = false; menuButton.current?.focus(); }
    return undefined;
  }, [menu]);
  const current = groups.flatMap((g) => g.items).find((i) => i.id === page);
  const visible = new Set(groups.flatMap((g) => g.items.map((i) => i.id)));

  async function signOut() {
    try { await api.signOut(); } finally { onSignedOut(); }
  }

  return (
    <div className="shell">
      <nav className={menu ? "sidebar open" : "sidebar"} aria-label="Main" {...(menu ? { role: "dialog", "aria-modal": true } : {})}>
        {menu && <div className="menu-close"><button ref={drawerClose} className="menu-btn" aria-label="Close menu" onClick={() => setMenu(false)}>Close</button></div>}
        <Logo />
        {groups.map((g) => (
          <div key={g.label} className="group">
            <h2>{g.label}</h2>
            {g.items.map((i) => (
              <button key={i.id} className={i.id === page ? "item active" : "item"} onClick={() => { setPage(i.id); setMenu(false); }}>{i.label}</button>
            ))}
          </div>
        ))}
      </nav>
      <div className="main" inert={menu || undefined}>
        <header className="topbar">
          <button ref={menuButton} className="menu-btn" aria-expanded={menu} onClick={() => setMenu(!menu)}>{menu ? "Close" : "Menu"}</button>
          <span>{me.user.kind === "client" ? "Support portal" : "Taper Desk"}</span>
          <span className="who"><span className="who-name" title={me.user.name}>{me.user.name}</span><span className="who-role">· {me.user.role.replace("_", " ")}</span>
            <button className="link" onClick={() => setAccount(true)}>Password</button>
            <button className="link" onClick={signOut}>Sign out</button>
          </span>
        </header>
        <section className="content">
          {accessMode[page] ? <AccessScreen key={page} me={me} mode={accessMode[page]!} /> : page === "customers" ? <CustomersScreen key={page} me={me} />
            : page === "tickets" || page === "my-tickets" ? <TicketsScreen key={page} me={me} openFirst={link?.page === page ? link.id : null} />
            : page === "my-tasks" ? <MyTasksScreen key={page} me={me} />
            : page === "board" ? <BoardScreen key={page} me={me} />
            : page === "backlog" ? <BacklogScreen key={page} me={me} />
            : page === "projects" ? <ProjectsScreen key={page} me={me} />
            : page === "schedule" ? <ScheduleScreen key={page} me={me} />
            : page === "workload" ? <WorkloadScreen key={page} me={me} />
            : page === "roadmap" ? <RoadmapScreen key={page} />
            : page === "overview" ? <OverviewScreen key={page} go={(p) => { if (!visible.has(p)) return false; setPage(p); return true; }} />
            : page === "books" ? <BooksScreen key={page} me={me} go={(p) => { if (visible.has(p)) setPage(p); }} />
            : page === "statements" ? <StatementsScreen key={page} />
            : page === "reports" ? <ReportsScreen key={page} />
            : page === "settings" ? <SettingsScreen key={page} />
            : page === "outbox" ? <OutboxScreen key={page} />
            : page === "collections" ? <CollectionsScreen key={page} me={me} />
            : page === "suppliers" ? <SuppliersScreen key={page} me={me} />
            : page === "expenses" ? <ExpensesScreen key={page} me={me} />
            : page === "bills" ? <BillsScreen key={page} me={me} />
            : page === "approve-bills" ? <ApproveBillsScreen key={page} me={me} />
            : page === "invoices" ? <InvoicesScreen key={page} me={me} />
            : page === "pipeline" ? <PipelineScreen key={page} me={me} />
            : page === "leads" ? <LeadsScreen key={page} me={me} />
            : page === "ideas" ? <IdeasScreen key={page} me={me} />
            : page === "updates" ? <UpdatesScreen key={page} me={me} openFirst={link?.page === page ? link.id : null} />
            : page === "time" ? <TimeScreen key={page} me={me} />
            : page === "timesheets" ? <TimesheetsScreen key={page} me={me} />
            : page === "time-report" ? <TimeReportScreen key={page} />
            : page === "targets" ? <TargetsScreen key={page} /> : (
            <>
              <h1>{current?.label ?? "Welcome"}</h1>
              <p className="muted">This screen is not built yet. It arrives in a later slice of the plan.</p>
            </>
          )}
        </section>
        {account && <AccountDialog onClose={() => setAccount(false)} />}
      </div>
    </div>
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
