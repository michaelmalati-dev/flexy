// Mileage rates (DOC-15). Every rate recorded stays: a rate not yet in force
// is replaced or withdrawn by the date's next revision, never edited.

import type { MileageRate } from "./model";

/**
 * The rates that stand among an entity's recorded revisions: for each unit,
 * currency and date, the highest revision, unless it withdrew the rate. Oldest
 * first, then by unit and currency.
 */
export function standingMileageRates(rows: readonly MileageRate[]): MileageRate[] {
  const last = new Map<string, MileageRate>();
  for (const r of rows) {
    const key = `${r.entityId}|${r.unit}|${r.currency}|${r.from}`;
    const seen = last.get(key);
    if (!seen || r.revision > seen.revision) last.set(key, r);
  }
  return [...last.values()].filter((r) => r.rate !== undefined).sort(byDateUnitCurrency);
}

/** Oldest first, then by unit, currency and revision: the order both stores list an entity's rates in. */
export function byDateUnitCurrency(a: MileageRate, b: MileageRate): number {
  const ka = `${a.from}|${a.unit}|${a.currency}`, kb = `${b.from}|${b.unit}|${b.currency}`;
  return ka < kb ? -1 : ka > kb ? 1 : a.revision - b.revision;
}
