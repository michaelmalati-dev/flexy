// Expense claim lines (DOC-15). A mileage line is distance times the
// entity's mileage rate in force on the trip date: the distance is the line's
// quantity and the rate its unit price, so the amount is worked exactly and
// rounded once, as quantity times unit price is on every line. A receipt is a
// reference to an attachment kept elsewhere.
//
// A draft follows the rate table: it is priced when saved, and approval
// refuses it if the rate in force has changed since. A posted claim keeps the
// rate it was approved with, and so does a correction of it for the same trip
// date and unit, so adding a rate never changes a claim. A trip is approved
// only once it has happened, so a rate not yet in force has priced nothing
// posted, and can be replaced or withdrawn.

import {
  normalizeDecimal, parseDecimal, pow10, standingMileageRates, withinAmountCap,
  type Id, type IsoDate, type LedgerSetup, type MileageRate, type MileageUnit,
} from "@flexy/ledger";
import type { DocumentError, DocumentLine, DocumentStatus, DocumentVersion, DraftLineInput } from "./model";

/** The decimals a distance may have. A mileage line posts its distance at this scale, so the balance cache adds like to like (REP-4). */
export const DISTANCE_SCALE = 2;

const UNITS: readonly MileageUnit[] = ["mi", "km"];
const RECEIPT_MAX = 500;

/** The entity's rate for a unit and currency in force on a date: the latest standing rate dated on or before it. */
export function mileageRateOn(s: LedgerSetup, entityId: Id, unit: MileageUnit, currency: string, date: IsoDate): MileageRate | undefined {
  let found: MileageRate | undefined;
  for (const r of standingMileageRates(s.mileageRates(entityId))) if (r.unit === unit && r.currency === currency && r.from <= date) found = r;
  return found;
}

type LineFail = (code: DocumentError["code"], message: string, field: string) => void;

/**
 * A mileage line's unit and trip date, and the rate it is priced at, or
 * undefined after reporting why it can't be priced. `kept` is the version a
 * correction starts from: its rate stays for the same trip date and unit.
 */
export function priceMileage(
  s: LedgerSetup, entityId: Id, currency: string, input: DraftLineInput, kept: DocumentVersion | undefined, isDate: (d: string) => boolean, fail: LineFail,
): { mileage: { unit: MileageUnit; tripDate: IsoDate }; rate: string } | undefined {
  const m = input.mileage!;
  let ok = true;
  const bad = (message: string, field: string) => { ok = false; fail("MILEAGE_INVALID", message, field); };
  if (!UNITS.includes(m.unit)) bad("A mileage line is in miles (mi) or kilometres (km)", "mileage.unit");
  if (typeof m.tripDate !== "string" || !isDate(m.tripDate)) bad("A mileage line needs its trip date, such as 2026-12-03: the rate in force that day prices it", "mileage.tripDate");
  if (distanceOf(input.quantity) === undefined) bad(`Enter the distance as the line's quantity, with at most ${DISTANCE_SCALE} decimals, such as 123.4`, "quantity");
  if (input.unitPrice !== undefined && input.unitPrice !== "") bad("A mileage line is priced at the mileage rate; leave the unit price out", "unitPrice");
  if (input.itemId) bad("A mileage line has no item", "itemId");
  if (!ok) return undefined;
  const mileage = { unit: m.unit, tripDate: m.tripDate };
  const keep = kept?.header.currency === currency
    ? kept.lines.find((l) => l.mileage?.unit === m.unit && l.mileage.tripDate === m.tripDate)?.unitPrice : undefined;
  const rate = keep ?? mileageRateOn(s, entityId, m.unit, currency, m.tripDate)?.rate;
  if (rate === undefined) {
    const entity = s.entity(entityId)?.name ?? "The entity";
    fail("MILEAGE_RATE_MISSING", `${entity} has no mileage rate per ${m.unit} in ${currency} on ${m.tripDate}; add one to its mileage rates`, "mileage");
    return undefined;
  }
  return { mileage, rate };
}

/** A distance as typed, in hundredths of its unit; undefined if it isn't a decimal with at most DISTANCE_SCALE decimals. */
export function distanceOf(quantity: string | undefined): bigint | undefined {
  if (typeof quantity !== "string" || quantity === "") return undefined;
  let d;
  try { d = parseDecimal(quantity); } catch { return undefined; }
  if (d.scale > DISTANCE_SCALE) return undefined;
  const v = d.digits * pow10(DISTANCE_SCALE - d.scale);
  return withinAmountCap(v) ? v : undefined;
}

/** What a mileage line posts as its quantity: the distance in its unit (REP-4). */
export function postedDistance(l: DocumentLine): { value: bigint; scale: number; unit: string } | undefined {
  return l.mileage ? { value: distanceOf(l.quantity)!, scale: DISTANCE_SCALE, unit: l.mileage.unit } : undefined;
}

/**
 * A trip is approved once it has happened (DOC-15): no mileage line posts
 * with a trip date after `today`, on approval or in a correction. So a rate
 * not yet in force has priced nothing posted.
 */
export function tripsAhead(lines: readonly DocumentLine[], today: IsoDate): DocumentError[] {
  return lines.flatMap((l) => (l.mileage && l.mileage.tripDate > today ? [{
    code: "MILEAGE_TRIP_AHEAD", line: l.lineNo, field: "mileage.tripDate",
    message: `The trip on ${l.mileage.tripDate} hasn't happened yet; approve the claim on or after that day`,
  }] : []));
}

/**
 * At approval, every mileage line must be priced at the rate in force now on
 * its trip date (DOC-15): a rate added since the draft was saved means saving
 * it again, so the approver approves the amount that will post. A submitted
 * claim goes back to draft first.
 */
export function staleMileage(s: LedgerSetup, entityId: Id, v: DocumentVersion, status: DocumentStatus): DocumentError[] {
  const again = status === "submitted" ? "withdraw it to draft and save it again to use it" : "save it again to use it";
  const errors: DocumentError[] = [];
  for (const l of v.lines) {
    if (!l.mileage) continue;
    const { unit, tripDate } = l.mileage;
    const now = mileageRateOn(s, entityId, unit, v.header.currency, tripDate);
    if (!now) {
      errors.push({ code: "MILEAGE_RATE_MISSING", message: `No mileage rate per ${unit} in ${v.header.currency} is in force on ${tripDate}`, line: l.lineNo, field: "mileage" });
    } else if (normalizeDecimal(now.rate!) !== normalizeDecimal(l.unitPrice)) {
      errors.push({
        code: "MILEAGE_RATE_CHANGED", line: l.lineNo, field: "mileage",
        message: `The mileage rate on ${tripDate} is now ${now.rate} ${v.header.currency} per ${unit}, not the ${l.unitPrice} this claim was priced at; ${again}`,
      });
    }
  }
  return errors;
}

/** Whether a receipt reference can be kept: at most RECEIPT_MAX characters, not all spaces, and no control characters or broken pairs. */
export function isReceiptReference(text: unknown): boolean {
  if (typeof text !== "string" || text.length > RECEIPT_MAX || text.trim() === "") return false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || (c >= 0xdc00 && c <= 0xdfff)) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    }
  }
  return true;
}
