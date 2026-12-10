// Business hours for ticket response targets (decision 34 in the status doc):
// 8 am to 5 pm, Monday to Friday, in the company's time zone, skipping company
// holidays. A target of 4 hours given at 4 pm on a Friday falls due at 11 am on
// Monday. Daylight saving changes are handled by working in the zone's wall
// clock and turning each opening and closing time into an instant.

import { deskTimeZone } from "./clock";

export const OPENS_AT = 8;
export const CLOSES_AT = 17;
const MINUTE = 60_000;

const partFormats = new Map<string, Intl.DateTimeFormat>();
/** The wall-clock date, hour and minute of an instant in a time zone. */
function wall(t: number, tz: string): { day: string; minutes: number } {
  let f = partFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    partFormats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** The instant a wall-clock time on a day falls at in a time zone (the earlier one if a clock change repeats it). */
export function zonedInstant(day: string, hour: number, tz: string): number {
  const target = Date.parse(`${day}T00:00:00Z`) + hour * 60 * MINUTE;
  // Guess the zone's offset, then correct once or twice for it (a clock change can move it).
  let t = target;
  for (let i = 0; i < 3; i++) {
    const w = wall(t, tz);
    const seen = Date.parse(`${w.day}T00:00:00Z`) + w.minutes * MINUTE;
    if (seen === target) break;
    t += target - seen;
  }
  return t;
}

const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const weekend = (day: string) => { const d = new Date(`${day}T00:00:00Z`).getUTCDay(); return d === 0 || d === 6; };

/**
 * The instant `hours` business hours after `start`, counting only 8 to 5 on
 * weekdays that aren't holidays, in the time zone. Time before opening or after
 * closing starts counting at the next opening.
 */
export function addBusinessHours(start: Date, hours: number, holidays: readonly string[] = [], tz: string = deskTimeZone()): Date {
  const off = new Set(holidays);
  let left = Math.round(hours * 60) * MINUTE;
  let t = start.getTime();
  let day = wall(t, tz).day;
  for (let guard = 0; guard < 3660; guard++) {
    if (weekend(day) || off.has(day)) { day = nextDay(day); t = zonedInstant(day, OPENS_AT, tz); continue; }
    const open = zonedInstant(day, OPENS_AT, tz), close = zonedInstant(day, CLOSES_AT, tz);
    if (t < open) t = open;
    if (t >= close) { day = nextDay(day); t = zonedInstant(day, OPENS_AT, tz); continue; }
    if (left <= close - t) return new Date(t + left);
    left -= close - t;
    day = nextDay(day);
    t = zonedInstant(day, OPENS_AT, tz);
  }
  throw new Error("No business hours found within ten years.");
}
