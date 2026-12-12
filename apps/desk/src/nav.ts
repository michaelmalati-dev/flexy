// The menu, from the Taper Desk mockups. Each item names the action a login
// needs to see it, so a client sees only their own portal. Icons and order
// follow the canvas (B4 slice 0); the count beside an item comes from
// /api/menu and names which count it shows.

import type { IconName } from "./icons";
import type { MenuFacts } from "./api";

export type CountKey = keyof MenuFacts["counts"];
export interface NavItem { id: string; label: string; needs: string; icon: IconName; count?: CountKey }
export interface NavGroup { label: string; items: NavItem[] }

export const STAFF_NAV: NavGroup[] = [
  // The canvas draws Overview on its own, with no group heading.
  { label: "Overview", items: [{ id: "overview", label: "Overview", needs: "work:view", icon: "overview" }] },
  { label: "Work", items: [
    { id: "my-tasks", label: "My tasks", needs: "work:view", icon: "check" },
    { id: "board", label: "Board", needs: "work:view", icon: "board" },
    { id: "backlog", label: "Backlog", needs: "work:view", icon: "list" },
  ] },
  { label: "CRM", items: [
    { id: "pipeline", label: "Pipeline", needs: "plan:view", icon: "map" },
    { id: "leads", label: "Leads", needs: "plan:view", icon: "bulb", count: "leads" },
    { id: "customers", label: "Customers", needs: "plan:view", icon: "people" },
  ] },
  { label: "Support", items: [
    { id: "tickets", label: "Tickets", needs: "tickets:view_all", icon: "ticket", count: "tickets" },
    { id: "targets", label: "Targets", needs: "tickets:view_all", icon: "chart" },
    { id: "client-access", label: "Client access", needs: "access:manage", icon: "shield" },
    { id: "client-view", label: "Client view", needs: "tickets:view_all", icon: "globe" },
  ] },
  { label: "Plan", items: [
    { id: "projects", label: "Projects", needs: "plan:view", icon: "folder" },
    { id: "schedule", label: "Schedule", needs: "plan:view", icon: "calendar" },
    { id: "workload", label: "Workload", needs: "plan:view", icon: "people" },
    { id: "time", label: "Time", needs: "time:track", icon: "clock" },
    { id: "timesheets", label: "Timesheets", needs: "time:approve", icon: "check" },
    { id: "time-report", label: "Time report", needs: "time:track", icon: "chart" },
    { id: "updates", label: "Updates", needs: "plan:view", icon: "doc" },
  ] },
  { label: "Product", items: [
    { id: "ideas", label: "Ideas", needs: "plan:view", icon: "bulb", count: "ideas" },
    { id: "roadmap", label: "Roadmap", needs: "plan:view", icon: "map" },
  ] },
  { label: "Books", items: [
    { id: "books", label: "Books", needs: "books:view", icon: "book" },
    { id: "invoices", label: "Invoices", needs: "books:view", icon: "invoice" },
    { id: "collections", label: "Collections", needs: "books:view", icon: "clock" },
    { id: "bills", label: "Bills", needs: "books:view", icon: "receipt", count: "bills" },
    // Goes in B4 slice 7, when Bills takes the phone approval layout (Michael, Dec 11, decision 6).
    { id: "suppliers", label: "Suppliers", needs: "books:view", icon: "people" },
    { id: "expenses", label: "Expenses", needs: "books:view", icon: "doc", count: "expenses" },
    { id: "statements", label: "Statements", needs: "books:view", icon: "table" },
  ] },
  { label: "More", items: [
    { id: "reports", label: "Reports", needs: "books:view", icon: "chart" },
    { id: "access", label: "Access", needs: "access:manage", icon: "shield" },
    { id: "settings", label: "Settings", needs: "plan:view", icon: "table" },
    { id: "outbox", label: "Outbox", needs: "customers:edit", icon: "mail" },
  ] },
];

export const CLIENT_NAV: NavGroup[] = [
  { label: "Support", items: [{ id: "my-tickets", label: "Your requests", needs: "portal:view_own", icon: "ticket" }] },
  { label: "Company", items: [{ id: "my-people", label: "People", needs: "portal:manage_users", icon: "people" }] },
];

export function menuFor(kind: "staff" | "client", can: string[]): NavGroup[] {
  return (kind === "staff" ? STAFF_NAV : CLIENT_NAV)
    .map((g) => ({ ...g, items: g.items.filter((i) => can.includes(i.needs)) }))
    .filter((g) => g.items.length > 0);
}

/** "+ New": each entry opens a screen's own create form, in that screen's own words. */
export interface NewItem { page: string; label: string; needs: string }
export const NEW_ITEMS: NewItem[] = [
  { page: "tickets", label: "New ticket", needs: "tickets:reply" },
  { page: "backlog", label: "New work item", needs: "work:edit" },
  { page: "projects", label: "New project", needs: "plan:edit" },
  { page: "leads", label: "Add lead", needs: "plan:edit" },
  { page: "customers", label: "New customer", needs: "customers:edit" },
  { page: "ideas", label: "Add idea", needs: "plan:edit" },
  { page: "invoices", label: "New invoice", needs: "books:draft" },
  { page: "bills", label: "Enter a bill", needs: "books:draft" },
  { page: "expenses", label: "Add an expense", needs: "books:draft" },
];

/** The "+ New" entries a staff login may use, on screens its menu shows. A client gets none. */
export function newItemsFor(kind: "staff" | "client", can: string[]): NewItem[] {
  if (kind !== "staff") return [];
  const pages = new Set(menuFor(kind, can).flatMap((g) => g.items.map((i) => i.id)));
  return NEW_ITEMS.filter((n) => can.includes(n.needs) && pages.has(n.page));
}
