// Client access (B4 slice 10): how a login's state reads and how the screen's
// small facts are worded. Pure, so it is tested without a browser.

import type { AccessUser, SignInEvent } from "./api";
import type { Tone } from "./kit";

export const DAY_MS = 86_400_000;

/** 16 characters from an alphabet without look-alikes, from the browser's secure random source. */
export function generatePassword(): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

export type LoginState = "disabled" | "invited" | "inactive" | "active";

/**
 * A client login's state as the canvas's tabs and pills read it: disabled by
 * hand; "invited" until the first sign-in; "inactive" when the last sign-in is
 * more than 30 days ago; otherwise active.
 */
export function loginState(u: Pick<AccessUser, "status" | "lastSignIn">, now: number): LoginState {
  if (u.status === "disabled") return "disabled";
  if (!u.lastSignIn) return "invited";
  return now - new Date(u.lastSignIn).getTime() > 30 * DAY_MS ? "inactive" : "active";
}

const month = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
const clock = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).toLowerCase();
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** The pill's words: "Active", "Invited Dec 8", "Inactive", "Disabled". */
export function stateLabel(u: Pick<AccessUser, "status" | "lastSignIn" | "createdAt">, now: number): { text: string; tone: Tone } {
  switch (loginState(u, now)) {
    case "disabled": return { text: "Disabled", tone: "gray" };
    case "invited": return { text: u.createdAt ? `Invited ${month(new Date(u.createdAt))}` : "Invited", tone: "indigo" };
    case "inactive": return { text: "Inactive", tone: "amber" };
    default: return { text: "Active", tone: "green" };
  }
}

/** "Today, 8:12 am", "Dec 3", or "Never". */
export function lastSignInText(iso: string | null, now: number): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  return sameDay(d, new Date(now)) ? `Today, ${clock(d)}` : month(d);
}

/** "today 8:12 am" for today, "Dec 8, 11:40 pm" otherwise: the feed's second line. */
export function feedWhen(iso: string, now: number): string {
  const d = new Date(iso);
  return sameDay(d, new Date(now)) ? `today ${clock(d)}` : `${month(d)}, ${clock(d)}`;
}

/** The feed's two lines for an event. */
export function feedLines(e: SignInEvent, now: number): { title: string; detail: string } {
  const at = feedWhen(e.at, now);
  const where = e.companyName ? `${e.companyName}, ${at}` : at;
  if (e.kind === "signed_in") return { title: `${e.who} signed in`, detail: where };
  if (e.kind === "failed") return { title: `${e.count} failed attempt${e.count === 1 ? "" : "s"} for ${e.email}`, detail: where };
  return { title: `${e.who} was given a login`, detail: where };
}

/** The subtitle: "8 people at 5 of 12 companies." */
export function peopleLine(people: number, withLogins: number, companies: number): string {
  return `${people} ${people === 1 ? "person" : "people"} at ${withLogins} of ${companies} compan${companies === 1 ? "y" : "ies"}.`;
}

/** What each client action means in the Roles matrix, in the order the canvas lists them. */
export const CLIENT_ABILITIES: readonly { action: string; label: string }[] = [
  { action: "portal:view_own", label: "See their tickets" },
  { action: "portal:create_ticket", label: "Open tickets" },
  { action: "portal:reply", label: "Reply to tickets" },
  { action: "portal:manage_users", label: "Manage their company's logins" },
];

// ---- B4 slice 13: Access, "Who can do what" ----

/**
 * The canvas's permission rows, each read from a real action of the build's
 * roles (decision 39): a role has the permission exactly when it holds the
 * action. "Approve bills over $500", "Create and send invoices" and "Reverse a
 * posted journal" are partners' and owners' ledger actions (decisions 20, 21);
 * "Lock a month" is closing the books, which Settings gives to partners and
 * owners. The canvas's Contractor column and its two-approval and owner-only
 * rows are not rules here.
 */
export const PERMISSION_ROWS: readonly { label: string; action: string }[] = [
  { label: "See projects and the board", action: "work:view" },
  { label: "Reply to client tickets", action: "tickets:reply" },
  { label: "Move work on the board", action: "work:edit" },
  { label: "Approve ideas into development", action: "ideas:decide" },
  { label: "Approve bills over $500", action: "books:approve_bill" },
  { label: "Create and send invoices", action: "books:post" },
  { label: "Reverse a posted journal", action: "books:post" },
  { label: "Lock a month", action: "time:approve" },
  { label: "Invite or remove people", action: "access:manage" },
  { label: "See their own tickets only", action: "portal:view_own" },
];
export const MATRIX_COLUMNS: readonly { label: string; roles: readonly string[] }[] = [
  { label: "Owner", roles: ["owner"] }, { label: "Partner", roles: ["partner"] }, { label: "Member", roles: ["member"] },
  { label: "Viewer", roles: ["viewer"] }, { label: "Client", roles: ["client_admin", "client_user", "client_viewer"] },
];

/** Whether a column (one role, or every client role) holds an action. Client: any client role. */
export function columnHas(roles: readonly { role: string; actions: readonly string[] }[], column: { roles: readonly string[] }, action: string): boolean {
  return roles.some((r) => column.roles.includes(r.role) && r.actions.includes(action));
}

const roleWord = (r: string | null) => (r ? r.replace("_", " ") : "?");
/** "Changed Sam Member from member to partner", "Added Val Viewer as viewer", … */
export function changeText(c: { event: string; userName: string; fromRole: string | null; toRole: string | null }): string {
  switch (c.event) {
    case "created": return `Added ${c.userName} as ${roleWord(c.toRole)}`;
    case "role": return `Changed ${c.userName} from ${roleWord(c.fromRole)} to ${roleWord(c.toRole)}`;
    case "disabled": return `Turned off ${c.userName}'s login`;
    case "enabled": return `Turned ${c.userName}'s login back on`;
    case "password_set": return `Set a new password for ${c.userName}`;
    default: return c.userName;
  }
}

/** "Dec 4, 3:12 pm" as the canvas writes when. */
export function changeWhen(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).toLowerCase()}`;
}
