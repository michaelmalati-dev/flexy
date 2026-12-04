// Money is bigint minor units with a scale (LED-9). Rates are exact decimal
// strings. Nothing in this file touches floating point.

export interface Decimal {
  /** value = digits / 10^scale */
  digits: bigint;
  scale: number;
}

const DECIMAL = /^(-)?(\d+)(?:\.(\d+))?$/;

export function parseDecimal(text: string): Decimal {
  const m = DECIMAL.exec(text.trim());
  if (!m) throw new Error(`Not an exact decimal: "${text}"`);
  const [, sign, whole, frac = ""] = m;
  const digits = BigInt(`${whole}${frac}`);
  return { digits: sign ? -digits : digits, scale: frac.length };
}

export function pow10(n: number): bigint {
  if (n < 0 || !Number.isInteger(n)) throw new Error(`Bad scale ${n}`);
  return 10n ** BigInt(n);
}

/** n / d rounded half away from zero. d must be positive. */
export function roundDiv(n: bigint, d: bigint): bigint {
  if (d <= 0n) throw new Error("Divisor must be positive");
  const q = n / d;
  const rem = n % d;
  const absRem = rem < 0n ? -rem : rem;
  if (absRem * 2n >= d) return n < 0n ? q - 1n : q + 1n;
  return q;
}

/**
 * Converts an amount in minor units at `fromScale` by an exact decimal rate
 * into minor units at `toScale`, rounding half away from zero.
 * Example: EUR 1,200.00 (120000, scale 2) at 0.8350 into GBP scale 2 = 100200.
 */
export function convert(amount: bigint, fromScale: number, rate: string, toScale: number): bigint {
  const r = parseDecimal(rate);
  if (r.digits <= 0n) throw new Error(`Rate must be positive: ${rate}`);
  return roundDiv(amount * r.digits * pow10(toScale), pow10(fromScale + r.scale));
}

/** `amount` × `n` / `d`, rounded half away from zero, whatever the sign of `d` (which must not be 0). */
export function ratio(amount: bigint, n: bigint, d: bigint): bigint {
  return d < 0n ? roundDiv(-amount * n, -d) : roundDiv(amount * n, d);
}

export function sum(values: Iterable<bigint>): bigint {
  let total = 0n;
  for (const v of values) total += v;
  return total;
}

export function abs(v: bigint): bigint {
  return v < 0n ? -v : v;
}

/**
 * The most one stored amount or quantity may be, either way: 10^15 minor
 * units (LED-9). The database holds amounts and their running totals in
 * 64-bit columns, so the engine refuses anything larger rather than let a
 * commit fail on overflow.
 */
export const AMOUNT_MAX = 10n ** 15n;
/** The most a balance-cache total may reach: what a 64-bit column holds (LED-14). */
export const BALANCE_MAX = 2n ** 63n - 1n;
/** The least a balance-cache total may reach. Only the quantity total, a net figure, goes below zero. */
export const BALANCE_MIN = -(2n ** 63n);
/**
 * The most decimals a quantity may have (LED-9). The scale lives in a
 * smallint column, and a quantity is capped like an amount, so at 12 decimals
 * it is already at most 1,000 units.
 */
export const QUANTITY_MAX_SCALE = 12;

export function withinAmountCap(v: bigint): boolean {
  return v <= AMOUNT_MAX && v >= -AMOUNT_MAX;
}

/**
 * The shortest form of an exact decimal: no trailing fractional zeros and no
 * bare point. "0.835000000000" and "0.8350" both become "0.835", so a rate
 * read back from a numeric column hashes the same as the rate that was used.
 */
export function normalizeDecimal(text: string): string {
  const d = parseDecimal(text);
  let { digits, scale } = d;
  while (scale > 0 && digits % 10n === 0n) {
    digits /= 10n;
    scale--;
  }
  const neg = digits < 0n;
  const s = (neg ? -digits : digits).toString().padStart(scale + 1, "0");
  const body = scale === 0 ? s : `${s.slice(0, s.length - scale)}.${s.slice(s.length - scale)}`;
  return neg ? `-${body}` : body;
}

/**
 * Rate limits shared by every store (LED-9). Rates live in numeric(30, 12)
 * columns: a rate with more decimals would be rounded on insert, so the
 * journal Postgres holds would differ from the one the engine converted and
 * hashed, and a rate of 10^18 or more overflows. Rates beyond these limits
 * are refused, never rounded.
 */
export const RATE_MAX_SCALE = 12;
export const RATE_MAX_INTEGER_DIGITS = 17;

/** Why a rate can't be used, or undefined if it is a positive exact decimal within the limits. */
export function rateProblem(text: string): string | undefined {
  if (!/^\d+(\.\d+)?$/.test(text)) return "A rate is a positive exact decimal, such as 0.8350";
  const { digits, scale } = parseDecimal(normalizeDecimal(text));
  if (digits <= 0n) return "A rate is a positive exact decimal, such as 0.8350";
  if (scale > RATE_MAX_SCALE) return `A rate has at most ${RATE_MAX_SCALE} decimals`;
  const integerDigits = (digits / pow10(scale)).toString().length;
  if (digits >= pow10(scale) && integerDigits > RATE_MAX_INTEGER_DIGITS) return `A rate has at most ${RATE_MAX_INTEGER_DIGITS} digits before the point`;
  return undefined;
}

/**
 * A decimal fraction from 0 to 1, such as "0.0625": digits only, no
 * whitespace, and at most RATE_MAX_SCALE decimals once trailing zeros go, the
 * same limit as exchange rates. Tax codes' rates and recoverable shares are held
 * to it, and so is the rate a tax entry records.
 */
export function isFraction(text: string): boolean {
  if (!/^\d+(\.\d+)?$/.test(text)) return false;
  const d = parseDecimal(normalizeDecimal(text));
  return d.scale <= RATE_MAX_SCALE && d.digits <= pow10(d.scale);
}
