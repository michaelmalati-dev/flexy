// The company's time zone, so "today" in Desk is Tulsa's today and not UTC's
// (decision 27 in the status doc). Desk serves one organization per site, so
// the zone is a site setting like DESK_ORG_ID: DESK_TIME_ZONE, an IANA name
// such as "America/Chicago", which is also the default.
//
// Two things use it:
//   localDay(t)   the calendar day a moment falls on in the company's zone, for
//                 "today" and for turning a timestamp (done, created, a timer's
//                 start) into a day. Date columns are already days and are not
//                 converted again.
//   the session   every Desk transaction sets Postgres's TimeZone to the zone,
//                 so comparing a timestamp with a day in SQL uses local
//                 midnight. Ledger transactions are not touched.

export const DEFAULT_TIME_ZONE = "America/Chicago";

/** Whether Intl knows the zone name. */
export function isTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

/** The site's zone: DESK_TIME_ZONE when set, else the default. An unknown name is refused, not ignored. */
export function deskTimeZone(): string {
  const tz = (typeof process !== "undefined" ? process.env.DESK_TIME_ZONE : undefined)?.trim() || DEFAULT_TIME_ZONE;
  if (!isTimeZone(tz)) throw new Error(`DESK_TIME_ZONE "${tz}" isn't a time zone Desk knows. Use a name like America/Chicago.`);
  return tz;
}

const formats = new Map<string, Intl.DateTimeFormat>();
/** The calendar day (YYYY-MM-DD) a moment falls on in a time zone, the company's by default. */
export function localDay(t: Date | number | string, tz: string = deskTimeZone()): string {
  let f = formats.get(tz);
  if (!f) { f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }); formats.set(tz, f); }
  return f.format(t instanceof Date ? t : new Date(t));
}

/**
 * A real calendar day written YYYY-MM-DD, from 1900 to 2999: "2026-02-30" and
 * "0000-01-01" are not. Checked here so the database never sees a day it refuses (QA M12).
 */
export function realDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const y = Number(v.slice(0, 4));
  if (y < 1900 || y > 2999) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}
