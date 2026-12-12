// Outbox (B4 slice 10): how a row's time and status read, as pure functions.

import type { OutboxRow } from "./api";
import type { Tone } from "./kit";

export const MAX_TRIES = 5;

const clock = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const month = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** "Today 9:12 am", "Yesterday", "Dec 7": the When column. */
export function whenText(iso: string, now: number): string {
  const d = new Date(iso), today = new Date(now);
  if (d.toDateString() === today.toDateString()) return `Today ${clock(d).toLowerCase()}`;
  const yesterday = new Date(now - 86_400_000);
  return d.toDateString() === yesterday.toDateString() ? "Yesterday" : month(d);
}

/** "now", "in 5 min", "in 2 h", or a day: when the next try is. */
export function nextTry(iso: string | null, now: number): string {
  if (!iso) return "soon";
  const mins = Math.round((new Date(iso).getTime() - now) / 60_000);
  if (mins <= 0) return "now";
  if (mins < 90) return `in ${mins} min`;
  if (mins < 48 * 60) return `in ${Math.round(mins / 60)} h`;
  return `on ${month(new Date(iso))}`;
}

/** The Status column's pill. `configured` is whether the site can send at all. */
export function statusPill(r: Pick<OutboxRow, "status" | "attempts" | "nextAttemptAt">, configured: boolean, now: number): { text: string; tone: Tone } {
  if (r.status === "sent") return { text: "Sent", tone: "green" };
  if (r.status === "failed") return { text: "Failed", tone: "red" };
  if (r.attempts > 0) return { text: `Tried ${r.attempts} of ${MAX_TRIES}, next try ${nextTry(r.nextAttemptAt, now)}`, tone: "amber" };
  return { text: configured ? "Waiting for the next send" : "Waiting, no sending key yet", tone: "gray" };
}
