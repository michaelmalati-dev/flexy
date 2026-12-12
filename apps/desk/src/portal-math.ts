// What a client reads about their requests (B4 slice 11): the four steps, the
// status words, times and urgency. Pure functions, tested without a browser.
// Nothing here names a person on the team, a target or a note: a client sees
// only these words (decisions 33 and 45).

import type { Priority, Ticket } from "./api";
import type { Tone } from "./kit";

export const STEPS = ["Received", "We are on it", "Fix in progress", "Done"] as const;

type Stage = Pick<Ticket, "status" | "inProgress">;

/** Which of the four steps a request has reached (0 to 3). */
export function stepOf(t: Stage): number {
  if (t.status === "resolved" || t.status === "closed") return 3;
  if (t.inProgress) return 2;
  return t.status === "new" ? 0 : 1;
}

/** The pill beside a request. "Waiting on you" is the one a client acts on. */
export function portalStatus(t: Stage): { text: string; tone: Tone } {
  if (t.status === "waiting_on_client") return { text: "Waiting on you", tone: "amber" };
  switch (stepOf(t)) {
    case 3: return { text: "Done", tone: "green" };
    case 2: return { text: "Fix in progress", tone: "indigo" };
    case 1: return { text: "We are on it", tone: "indigo" };
    default: return { text: "Received", tone: "gray" };
  }
}

/** One plain line for the phone card; empty when there is nothing to add. */
export function portalHint(t: Stage): string {
  if (t.status === "waiting_on_client") return "We need something from you. Reply to continue.";
  return stepOf(t) === 3 ? "" : stepOf(t) === 0 ? "We have it and will look at it soon." : "";
}

/** How urgent, in the client's words, and the build priority each stands for. */
export const URGENCY: readonly { priority: Priority; label: string }[] = [
  { priority: "low", label: "It can wait a few days" },
  { priority: "medium", label: "This week" },
  { priority: "high", label: "Today, if possible" },
  { priority: "highest", label: "It is stopping our work" },
];
export const urgencyLabel = (p: Priority): string => URGENCY.find((u) => u.priority === p)?.label ?? p;

const month = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
const clock = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).toLowerCase();

/** "Updated 12 minutes ago", "Updated 3 hours ago", "Updated yesterday", "Updated Nov 28". */
export function updatedText(iso: string, now: number): string {
  const d = new Date(iso);
  const min = Math.max(0, Math.floor((now - d.getTime()) / 60_000));
  if (min < 1) return "Updated just now";
  if (min < 60) return `Updated ${min} ${min === 1 ? "minute" : "minutes"} ago`;
  if (d.toDateString() === new Date(now).toDateString()) { const h = Math.round(min / 60); return `Updated ${h} ${h === 1 ? "hour" : "hours"} ago`; }
  if (d.toDateString() === new Date(now - 86_400_000).toDateString()) return "Updated yesterday";
  return `Updated ${month(d)}`;
}

/** "Today, 9:04 am" or "Nov 28, 9:04 am". */
export function stamp(iso: string, now: number): string {
  const d = new Date(iso);
  return d.toDateString() === new Date(now).toDateString() ? `Today, ${clock(d)}` : `${month(d)}, ${clock(d)}`;
}

/** The time on a message: "9:04 am" today, "Nov 28" otherwise; "Just now" under a minute. */
export function messageTime(iso: string, now: number): string {
  const d = new Date(iso);
  if (now - d.getTime() < 60_000) return "Just now";
  return d.toDateString() === new Date(now).toDateString() ? clock(d) : month(d);
}

/** The person's first name and company for the header: "Dana, Acme Supply". */
export const headerName = (name: string, company: string): string => `${name.split(/\s+/)[0] ?? name}, ${company}`;

/** A team ticket as the client's portal shows it (staff Client view, QA round 6, R6-12): the company's own number and the client's last update, never the team's. */
export function asClientSees<T extends { number: number; clientNumber?: number; updatedAt: string; clientUpdatedAt?: string }>(t: T): T {
  return { ...t, number: t.clientNumber ?? t.number, updatedAt: t.clientUpdatedAt ?? t.updatedAt };
}
