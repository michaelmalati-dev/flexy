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

export function sum(values: Iterable<bigint>): bigint {
  let total = 0n;
  for (const v of values) total += v;
  return total;
}

export function abs(v: bigint): bigint {
  return v < 0n ? -v : v;
}
