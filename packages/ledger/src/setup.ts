import { sha256Hex } from "./canonical";
import type { CalendarKind, FiscalPeriod, Id, IsoDate, WeekYear } from "./model";

/**
 * A dimension set's ID is the SHA-256 of its sorted "dimensionId=valueId"
 * pairs, so the same combination always gets the same ID and adding a
 * dimension never touches an existing set (DIM-1). The empty set is the hash
 * of the empty string.
 */
export function dimensionSetId(pairs: Readonly<Record<Id, Id>>): string {
  const text = Object.keys(pairs)
    .sort()
    .map((d) => `${d}=${pairs[d]}`)
    .join(";");
  return sha256Hex(text);
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function iso(year: number, month: number, day: number): IsoDate {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Twelve monthly periods plus an adjustment period 13 that shares the
 * year-end date and takes audit entries (CLS-1). `startMonth` 1 = calendar year.
 * The fiscal year is named for the calendar year it ends in.
 */
export function buildMonthlyCalendar(calendarId: Id, fiscalYear: number, startMonth = 1): FiscalPeriod[] {
  const periods: FiscalPeriod[] = [];
  let year = startMonth === 1 ? fiscalYear : fiscalYear - 1;
  let month = startMonth;
  for (let n = 1; n <= 12; n++) {
    periods.push({
      id: `${calendarId}:${fiscalYear}:${n}`,
      calendarId,
      fiscalYear,
      number: n,
      kind: "normal",
      start: iso(year, month, 1),
      end: iso(year, month, lastDayOfMonth(year, month)),
    });
    month++;
    if (month > 12) {
      month = 1;
      year++;
    }
  }
  const yearEnd = periods[11]!.end;
  periods.push({
    id: `${calendarId}:${fiscalYear}:13`,
    calendarId,
    fiscalYear,
    number: 13,
    kind: "adjustment",
    start: yearEnd,
    end: yearEnd,
  });
  return periods;
}

export function isActiveOn(date: IsoDate, from: IsoDate, to?: IsoDate): boolean {
  return date >= from && (to === undefined || date <= to);
}

const WEEK_PATTERNS: Record<Exclude<CalendarKind, "monthly">, number[]> = {
  "4-4-5": [4, 4, 5, 4, 4, 5, 4, 4, 5, 4, 4, 5],
  "4-5-4": [4, 5, 4, 4, 5, 4, 4, 5, 4, 4, 5, 4],
  "5-4-4": [5, 4, 4, 5, 4, 4, 5, 4, 4, 5, 4, 4],
  "13x4": [4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4],
};

/**
 * A week-based fiscal year: periods of whole weeks in the calendar's pattern,
 * with a 53rd week added to the last period, then an adjustment period that
 * shares the year-end date (CLS-1).
 */
export function buildWeekCalendar(calendarId: Id, kind: Exclude<CalendarKind, "monthly">, year: WeekYear): FiscalPeriod[] {
  const weeks = [...WEEK_PATTERNS[kind]];
  if (year.weeks === 53) weeks[weeks.length - 1]! += 1;
  const periods: FiscalPeriod[] = [];
  let start = year.start;
  weeks.forEach((w, i) => {
    const end = shift(start, w * 7 - 1);
    periods.push({ id: `${calendarId}:${year.fiscalYear}:${i + 1}`, calendarId, fiscalYear: year.fiscalYear, number: i + 1, kind: "normal", start, end });
    start = shift(end, 1);
  });
  const yearEnd = periods.at(-1)!.end;
  periods.push({
    id: `${calendarId}:${year.fiscalYear}:${weeks.length + 1}`, calendarId, fiscalYear: year.fiscalYear,
    number: weeks.length + 1, kind: "adjustment", start: yearEnd, end: yearEnd,
  });
  return periods;
}

/**
 * Whether a value is a real calendar date written YYYY-MM-DD, from 0001 to
 * 9999: exactly what Postgres's date type writes back (LED-11). Postgres reads
 * "2026-12-3" or "2026-12-03T10:00:00Z" as 2026-12-03, so a date in any other
 * form would come back changed.
 */
export function isIsoDate(value: unknown): value is IsoDate {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function shift(date: IsoDate, days: number): IsoDate {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
