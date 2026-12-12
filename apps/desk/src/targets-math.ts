// What the Targets screen says about its numbers (B4 slice 10): small pure
// helpers, so the wording is tested without a browser.

import type { TargetPriorityRow } from "./api";

/** "94%" or "–" with nothing counted. */
export const pct = (v: number | null): string => (v === null ? "–" : `${v}%`);

/** The card's colour: green at or above 90%, amber from 70, red below, grey with nothing counted. */
export function onTimeTone(v: number | null): "green" | "amber" | "red" | "gray" {
  if (v === null) return "gray";
  return v >= 90 ? "green" : v >= 70 ? "amber" : "red";
}

/** "Down 8 min", "Up 3 min" or "Same as before" against the 30 days before; null when either period had no reply. */
export function minutesChange(now: number | null, before: number | null): { text: string; good: boolean } | null {
  if (now === null || before === null) return null;
  const d = now - before;
  if (d === 0) return { text: "Same as the 30 days before", good: true };
  return { text: `${d < 0 ? "Down" : "Up"} ${Math.abs(d)} min`, good: d < 0 };
}

/** Minutes as the card reads them: "52 min", "3 h 5 min" from two hours up, "–" with none. */
export function minutesText(m: number | null): string {
  if (m === null) return "–";
  if (m < 120) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

/** A week's points for a sparkline: a gap carries the last value forward, and a leading gap is filled from the first value, so the line never drops to zero for a quiet week. Empty when nothing was ever counted. */
export function fillGaps(values: readonly (number | null)[]): number[] {
  const first = values.find((v): v is number => v !== null);
  if (first === undefined) return [];
  let last = first;
  return values.map((v) => { if (v !== null) last = v; return last; });
}

/** The table rows as CSV cells for Export. */
export function targetsCsv(rows: readonly TargetPriorityRow[]): string[][] {
  return [
    ["Priority", "First reply within (business hours)", "Fix within (business hours)", "First replies on time", "Fixes on time", "Tickets, last 30 days"],
    ...rows.map((r) => [r.priority, String(r.replyHours), String(r.fixHours), pct(r.replyOnTime), pct(r.fixOnTime), String(r.tickets)]),
  ];
}
