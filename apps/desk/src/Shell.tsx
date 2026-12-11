// The signed-in frame around every screen (B4 slice 0), as the canvas draws
// it: a white sidebar with the workspace header, the menu with its icons and
// counts, and the person signed in at the foot; a top bar with the screen's
// name and "+ New". Password and Sign out, which the canvas leaves out, sit in
// the account menu under the person's name.
//
// On a phone (900 px and narrower, QA round 1, P3) the sidebar is a drawer
// behind the Menu button (QA round 3, L-11), and the account menu opens from
// the avatar in the top bar.
//
// Left out on purpose (Michael, Dec 11): search and the notification bell,
// which need features the build doesn't have, and the workspace switcher's
// arrow, since a site holds one organization.

import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { readLink } from "./link";
import { setCompanyTimeZone } from "./today";
import { api, menuApi, type Me, type MenuFacts } from "./api";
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
import { Icon, LogoMark } from "./icons";
import { GoContext } from "./go";
import { Avatar } from "./kit";
import { roleLabel } from "./kit-math";
import { menuFor, newItemsFor, type CountKey } from "./nav";

const accessMode: Record<string, AccessMode> = { "client-access": "client", access: "staff", "my-people": "own" };

/** What each count means, read out after the item's name. */
const COUNT_WORDS: Record<CountKey, string> = {
  leads: "new this week", tickets: "open", ideas: "need a decision", bills: "need approval", expenses: "waiting to approve",
};


/**
 * A small menu that opens from a button: closes on Escape (focus back on the
 * button), on a click outside, or when an entry is chosen; arrow keys move
 * between entries.
 */
function PopMenu({ label, button, className, align, children }: {
  label: string; button: ReactNode; className: string; align: "up" | "down"; children: (close: (refocus?: boolean) => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const close = useCallback((refocus = true) => { setOpen(false); if (refocus) trigger.current?.focus(); }, []);
  useEffect(() => {
    if (!open) return undefined;
    box.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const outside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !trigger.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  function keys(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") { e.stopPropagation(); close(); return; }
    if (e.key === "Tab") { setOpen(false); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const items = [...(box.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
      : (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }
  return (
    <div className={`popmenu ${className}`}>
      <button ref={trigger} type="button" className="popmenu-button" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{button}</button>
      {open && <div ref={box} role="menu" aria-label={label} className={`popmenu-list ${align}`} onKeyDown={keys}>{children(close)}</div>}
    </div>
  );
}

export function Shell({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  setCompanyTimeZone(me.timeZone); // before any screen works out "today"
  const groups = menuFor(me.user.kind, me.can);
  const newItems = newItemsFor(me.user.kind, me.can);
  const first = groups[0]?.items[0];
  // An email's link opens a screen, and maybe a ticket or update on it: /?go=tickets&id=...
  const [link] = useState(() => readLink(new Set(groups.flatMap((g) => g.items.map((i) => i.id)))));
  const [page, setPage] = useState(link?.page ?? first?.id ?? "");
  // "+ New" opens a screen with its create form open; the count makes a fresh screen each time it's chosen.
  const [fresh, setFresh] = useState<{ page: string; n: number } | null>(null);
  // A screen opened at one thing on it (a project, from a suggestion card), and maybe its edit form.
  const [focus, setFocus] = useState<{ page: string; id: string; edit: boolean; n: number } | null>(null);
  // Once opened, the link leaves the address bar, so a reload starts fresh.
  useEffect(() => { if (window.location.search.includes("go=")) window.history.replaceState(null, "", window.location.pathname); }, []);
  const [account, setAccount] = useState(false);
  const [menu, setMenu] = useState(false);
  const [facts, setFacts] = useState<MenuFacts | null>(null);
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
  // The counts follow what was just done on the screen before, so they are fetched again on each move.
  useEffect(() => {
    let live = true;
    menuApi.facts().then((f) => { if (live) setFacts(f); }, () => { if (live) setFacts(null); });
    return () => { live = false; };
  }, [page]);
  const current = groups.flatMap((g) => g.items).find((i) => i.id === page);
  const visible = new Set(groups.flatMap((g) => g.items.map((i) => i.id)));
  const staff = me.user.kind === "staff";
  const workspaceLine = staff ? (facts?.people != null ? `Internal · ${facts.people} ${facts.people === 1 ? "person" : "people"}` : "Internal") : "Support portal";

  async function signOut() {
    try { await api.signOut(); } finally { onSignedOut(); }
  }
  const go = (p: string) => { setPage(p); setFresh(null); setFocus(null); setMenu(false); };
  /** Opens a screen at one thing on it: a screen that can't takes the page alone. */
  const goTo = (p: string, id?: string, edit = false) => {
    if (!visible.has(p)) return;
    go(p);
    if (id) setFocus((f) => ({ page: p, id, edit, n: (f?.n ?? 0) + 1 }));
  };
  const startNew = (p: string) => { setPage(p); setFocus(null); setFresh((f) => ({ page: p, n: (f?.n ?? 0) + 1 })); setMenu(false); };
  const isNew = fresh?.page === page;
  const focused = focus?.page === page ? focus : null;
  const screenKey = isNew ? `${page}-new-${fresh!.n}` : focused ? `${page}-at-${focused.n}` : page;

  const accountItems = (close: (refocus?: boolean) => void) => (
    <>
      <div className="popmenu-who" role="presentation"><b>{me.user.name}</b><span>{me.user.email}</span></div>
      {/* Focus goes back to the account button first, so the dialog returns it there when it closes. */}
      <button type="button" role="menuitem" onClick={() => { close(true); setAccount(true); }}><Icon name="key" size={16} />Password</button>
      <button type="button" role="menuitem" onClick={() => { close(false); void signOut(); }}><Icon name="signOut" size={16} />Sign out</button>
    </>
  );
  const accountLabel = `Account: ${me.user.name}, ${roleLabel(me.user.role)}`;

  return (
    <div className="shell">
      <nav className={menu ? "sidebar open" : "sidebar"} aria-label="Main" {...(menu ? { role: "dialog", "aria-modal": true } : {})}>
        {menu && <div className="menu-close"><button ref={drawerClose} className="menu-btn" aria-label="Close menu" onClick={() => setMenu(false)}>Close</button></div>}
        <div className="workspace">
          <LogoMark />
          <span className="workspace-text"><span className="workspace-name">Taper Desk</span><span className="workspace-line">{workspaceLine}</span></span>
        </div>
        {groups.map((g) => (
          <div key={g.label} className="group">
            {g.label !== "Overview" && <h2>{g.label}</h2>}
            {g.items.map((i) => {
              const n = i.count ? facts?.counts[i.count] : undefined;
              const describe = n !== undefined && n > 0 ? `count-${i.id}` : undefined;
              // The count's words sit outside the button, so they describe it without changing its name.
              return (
                <Fragment key={i.id}>
                  <button className={i.id === page ? "item active" : "item"} aria-current={i.id === page ? "page" : undefined}
                    aria-describedby={describe} onClick={() => go(i.id)}>
                    <Icon name={i.icon} />
                    <span className="item-label">{i.label}</span>
                    {describe && <span className="nav-count" aria-hidden="true">{n}</span>}
                  </button>
                  {describe && <span id={describe} className="sr-only">{n} {COUNT_WORDS[i.count!]}</span>}
                </Fragment>
              );
            })}
          </div>
        ))}
        <div className="account-foot">
          <PopMenu label={accountLabel} className="foot-menu" align="up" button={(
            <>
              <Avatar name={me.user.name} soft size={28} />
              <span className="foot-text"><span className="who-name" title={me.user.name}>{me.user.name}</span><span className="who-role">{roleLabel(me.user.role)}</span></span>
            </>
          )}>{accountItems}</PopMenu>
        </div>
      </nav>
      <div className="main" inert={menu || undefined}>
        <header className="topbar">
          <button ref={menuButton} className="menu-btn" aria-expanded={menu} onClick={() => setMenu(!menu)}><Icon name="menu" size={16} />{menu ? "Close" : "Menu"}</button>
          <span className="topbar-title">{current?.label ?? (staff ? "Taper Desk" : "Support portal")}</span>
          {/* A phone's top bar shows the app's name, as the canvas's phone screens do; the screen's own heading names the screen. */}
          <span className="topbar-brand" aria-hidden="true">{staff ? "Taper Desk" : "Taper Support"}</span>
          <span className="topbar-actions">
            {newItems.length > 0 && (
              <PopMenu label="New" className="new-menu" align="down" button={<span className="new-button">+ New <Icon name="chevronDown" size={14} /></span>}>
                {(close) => newItems.map((n) => (
                  <button key={n.page} type="button" role="menuitem" onClick={() => { close(false); startNew(n.page); }}><Icon name="plus" size={16} />{n.label}</button>
                ))}
              </PopMenu>
            )}
            <span className="who">
              <PopMenu label={accountLabel} className="top-account" align="down" button={<Avatar name={me.user.name} seed={me.user.id} max={1} size={30} />}>{accountItems}</PopMenu>
            </span>
          </span>
        </header>
        <section className="content"><GoContext.Provider value={goTo}>
          {accessMode[page] ? <AccessScreen key={page} me={me} mode={accessMode[page]!} /> : page === "customers" ? <CustomersScreen key={screenKey} me={me} startNew={isNew} openFirst={focused?.id ?? null} />
            : page === "tickets" || page === "my-tickets" ? <TicketsScreen key={screenKey} me={me} startNew={isNew} openFirst={focused?.id ?? (link?.page === page ? link.id : null)} />
            : page === "my-tasks" ? <MyTasksScreen key={page} me={me} />
            : page === "board" ? <BoardScreen key={page} me={me} />
            : page === "backlog" ? <BacklogScreen key={screenKey} me={me} startNew={isNew} />
            : page === "projects" ? <ProjectsScreen key={screenKey} me={me} startNew={isNew} openFirst={focused?.id ?? null} editFirst={focused?.edit ?? false} />
            : page === "schedule" ? <ScheduleScreen key={screenKey} me={me} openFirst={focused?.id ?? null} />
            : page === "workload" ? <WorkloadScreen key={page} me={me} />
            : page === "roadmap" ? <RoadmapScreen key={page} />
            : page === "overview" ? <OverviewScreen key={page} go={(p) => { if (!visible.has(p)) return false; go(p); return true; }} />
            : page === "books" ? <BooksScreen key={page} me={me} go={(p) => { if (visible.has(p)) go(p); }} />
            : page === "statements" ? <StatementsScreen key={screenKey} openFirst={focused?.id ?? null} />
            : page === "reports" ? <ReportsScreen key={page} />
            : page === "settings" ? <SettingsScreen key={page} />
            : page === "outbox" ? <OutboxScreen key={page} />
            : page === "collections" ? <CollectionsScreen key={page} me={me} />
            : page === "suppliers" ? <SuppliersScreen key={page} me={me} />
            : page === "expenses" ? <ExpensesScreen key={screenKey} me={me} startNew={isNew} openFirst={focused?.id ?? null} />
            : page === "bills" ? <BillsScreen key={screenKey} me={me} startNew={isNew} openFirst={focused?.id ?? null} />
            : page === "approve-bills" ? <ApproveBillsScreen key={page} me={me} />
            : page === "invoices" ? <InvoicesScreen key={screenKey} me={me} startNew={isNew} openFirst={focused?.id ?? null} />
            : page === "pipeline" ? <PipelineScreen key={screenKey} me={me} openFirst={focused?.id ?? null} />
            : page === "leads" ? <LeadsScreen key={screenKey} me={me} startNew={isNew} />
            : page === "ideas" ? <IdeasScreen key={screenKey} me={me} startNew={isNew} openFirst={focused?.id ?? null} />
            : page === "updates" ? <UpdatesScreen key={page} me={me} openFirst={link?.page === page ? link.id : null} />
            : page === "time" ? <TimeScreen key={page} me={me} go={goTo} />
            : page === "timesheets" ? <TimesheetsScreen key={page} me={me} go={goTo} />
            : page === "time-report" ? <TimeReportScreen key={page} me={me} go={goTo} />
            : page === "targets" ? <TargetsScreen key={page} /> : (
            <>
              <h1>{current?.label ?? "Welcome"}</h1>
              <p className="muted">This screen is not built yet. It arrives in a later slice of the plan.</p>
            </>
          )}
        </GoContext.Provider></section>
        {account && <AccountDialog onClose={() => setAccount(false)} />}
      </div>
    </div>
  );
}
