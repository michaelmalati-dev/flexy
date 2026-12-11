// Client hourly rates on screen (B1): showing a rate, reading one typed in, and
// working out which rate an entry will get before it is saved. The server works
// out the real value on every read; these only show it.

import type { RateFrom, TimeChoices } from "./api";

/** "$140" for whole dollars, "$142.50" otherwise. */
export function rateText(cents: number): string {
  const d = cents / 100;
  return `$${d.toLocaleString(undefined, { minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

/** Money as "$1,245", or "$1,245.50" when there are cents. */
export function wholeMoney(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  return sign + rateText(Math.abs(cents));
}

/** Dollars typed for a rate, to whole cents: above $0, at most $1,000, at most two decimals. Null when it isn't one. */
export function parseRate(text: string): number | null {
  const t = text.trim().replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(t)) return null;
  const cents = Math.round(Number(t) * 100);
  return cents >= 1 && cents <= 100_000 ? cents : null;
}

/** Minutes at a rate, to the nearest cent: the server's rounding. */
export function valueOf(minutes: number, perHour: number): number {
  return Math.floor((minutes * perHour + 30) / 60);
}

const latest = (rates: RateFrom[], at: string) => rates.filter((r) => r.at <= at).at(-1)?.cents;

/** The rate a customer's time logged at a moment gets: its own, else the default then, else $120. Null for no customer. */
export function rateAt(choices: TimeChoices | null, partyId: string | null, at: string): number | null {
  if (!partyId || !choices) return null;
  const own = choices.customers.find((c) => c.id === partyId)?.rates ?? [];
  return latest(own, at) ?? latest(choices.defaultRates, at) ?? choices.baseRateCents;
}

/** "12 h", "2.5 h" or "1.25 h". */
export function hoursText(minutes: number): string {
  return `${Number((minutes / 60).toFixed(2)).toLocaleString()} h`;
}

/** "at $90 an hour", or, when the hours were logged at different cost rates (QA round 4, L-11), "at the rates when logged ($90 to $95 an hour)". */
export function costRatesText(rates: number[], today: number): string {
  if (rates.length <= 1) return `at ${rateText(rates[0] ?? today)} an hour`;
  return `at the rates when logged (${rateText(rates[0]!)} to ${rateText(rates.at(-1)!)} an hour)`;
}
