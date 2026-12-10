// The menu, from the Taper Desk mockups. Each item names the action a login
// needs to see it, so a client sees only their own portal.

export interface NavItem { id: string; label: string; needs: string }
export interface NavGroup { label: string; items: NavItem[] }

export const STAFF_NAV: NavGroup[] = [
  { label: "Overview", items: [{ id: "overview", label: "Overview", needs: "work:view" }] },
  { label: "Work", items: [
    { id: "my-tasks", label: "My tasks", needs: "work:view" },
    { id: "board", label: "Board", needs: "work:view" },
    { id: "backlog", label: "Backlog", needs: "work:view" },
  ] },
  { label: "CRM", items: [
    { id: "pipeline", label: "Pipeline", needs: "plan:view" },
    { id: "leads", label: "Leads", needs: "plan:view" },
    { id: "customers", label: "Customers", needs: "plan:view" },
  ] },
  { label: "Support", items: [
    { id: "tickets", label: "Tickets", needs: "tickets:view_all" },
    { id: "targets", label: "Targets", needs: "tickets:view_all" },
    { id: "client-access", label: "Client access", needs: "access:manage" },
  ] },
  { label: "Plan", items: [
    { id: "projects", label: "Projects", needs: "plan:view" },
    { id: "schedule", label: "Schedule", needs: "plan:view" },
    { id: "workload", label: "Workload", needs: "plan:view" },
    { id: "time", label: "Time", needs: "time:track" },
    { id: "timesheets", label: "Timesheets", needs: "time:approve" },
    { id: "time-report", label: "Time report", needs: "time:track" },
    { id: "updates", label: "Updates", needs: "plan:view" },
  ] },
  { label: "Product", items: [
    { id: "ideas", label: "Ideas", needs: "plan:view" },
    { id: "roadmap", label: "Roadmap", needs: "plan:view" },
  ] },
  { label: "Books", items: [
    { id: "books", label: "Books", needs: "books:view" },
    { id: "invoices", label: "Invoices", needs: "books:view" },
    { id: "collections", label: "Collections", needs: "books:view" },
    { id: "bills", label: "Bills", needs: "books:view" },
    { id: "approve-bills", label: "Approve bills", needs: "books:draft" },
    { id: "suppliers", label: "Suppliers", needs: "books:view" },
    { id: "expenses", label: "Expenses", needs: "books:view" },
    { id: "statements", label: "Statements", needs: "books:view" },
  ] },
  { label: "More", items: [
    { id: "reports", label: "Reports", needs: "books:view" },
    { id: "settings", label: "Settings", needs: "plan:view" },
    { id: "outbox", label: "Outbox", needs: "customers:edit" },
    { id: "access", label: "Access", needs: "access:manage" },
  ] },
];

export const CLIENT_NAV: NavGroup[] = [
  { label: "Support", items: [{ id: "my-tickets", label: "My tickets", needs: "portal:view_own" }] },
  { label: "Company", items: [{ id: "my-people", label: "People", needs: "portal:manage_users" }] },
];

export function menuFor(kind: "staff" | "client", can: string[]): NavGroup[] {
  return (kind === "staff" ? STAFF_NAV : CLIENT_NAV)
    .map((g) => ({ ...g, items: g.items.filter((i) => can.includes(i.needs)) }))
    .filter((g) => g.items.length > 0);
}
