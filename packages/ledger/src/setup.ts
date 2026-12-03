import { sha256Hex } from "./canonical";
import type { FiscalPeriod, Id, IsoDate } from "./model";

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
