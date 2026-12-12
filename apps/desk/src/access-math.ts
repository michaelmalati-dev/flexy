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
