// Words and numbers for Reports (B4 slice 13): the change notes on the number
// cards and the burndown's forecast, from what Desk already worked out.

import type { Tone } from "./kit";

const round1 = (n: number) => Math.round(n * 10) / 10;

/** "18% slower" / "12% faster" for a median against the window before; null when either is missing. */
export function speedNote(now: number | null, before: number | null): { text: string; tone: Tone } | null {
  if (now === null || before === null) return null;
  if (before === 0) return now === 0 ? { text: "Same as before", tone: "gray" } : { text: `Up from ${round1(before)}`, tone: "amber" };
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return { text: "Same as before", tone: "gray" };
  return pct > 0 ? { text: `${pct}% slower`, tone: "amber" } : { text: `${-pct}% faster`, tone: "green" };
}

/** "Up from 0.8" / "Down from 0.8" (days waiting: up is worse). */
export function fromNote(now: number | null, before: number | null): { text: string; tone: Tone } | null {
  if (now === null || before === null) return null;
  if (round1(now) === round1(before)) return { text: "Same as before", tone: "gray" };
  return now > before ? { text: `Up from ${round1(before)}`, tone: "amber" } : { text: `Down from ${round1(before)}`, tone: "green" };
}

/** Tickets solved per week in a window of `days` days, to one decimal. */
export const perWeek = (solved: number, days: number) => round1((solved * 7) / Math.max(1, days));

/** "Up 2" / "Down 1.5" (more solved is better). */
export function countNote(now: number, before: number): { text: string; tone: Tone } {
  const d = round1(now - before);
  if (d === 0) return { text: "Same as before", tone: "gray" };
  return d > 0 ? { text: `Up ${d}`, tone: "green" } : { text: `Down ${-d}`, tone: "amber" };
}

/** A met share as a whole percent and its tone: green from 90%, amber from 70%, red below; null with nothing counted. */
export function metShare(met: number, counted: number): { pct: number; tone: Tone } | null {
  if (!counted) return null;
  const pct = Math.round((met / counted) * 100);
  return { pct, tone: pct >= 90 ? "green" : pct >= 70 ? "amber" : "red" };
}

/** "1 business hour", "24 business hours": targets count business hours (decision 34). */
export const targetText = (hours: number) => `${hours} business ${hours === 1 ? "hour" : "hours"}`;

/** Four or five even axis steps from 0 to at least `top`. */
export function axisTicks(top: number): number[] {
  const t = Math.max(1, top);
  const step = [1, 2, 4, 5, 10, 12, 20, 25, 50, 100, 200, 500].find((s) => t / s <= 4) ?? Math.ceil(t / 4);
  const out: number[] = [];
  for (let v = 0; v < t + step; v += step) out.push(v);
  return out;
}
