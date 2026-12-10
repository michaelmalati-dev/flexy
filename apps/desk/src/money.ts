// Exact money math for the forms' running totals (QA round 2, Medium): the same
// calculation the ledger makes (packages/documents service.ts, quantity × unit
// price in exact decimals, rounded half away from zero to cents), so what a
// form previews is what posts. No floating point: 1 × 1.005 is $1.01, as posted.

const DECIMAL = /^(-)?(\d+)(?:\.(\d+))?$/;

function parse(text: string): { digits: bigint; scale: number } | null {
  const m = DECIMAL.exec(text.trim());
  if (!m) return null;
  const [, sign, whole, frac = ""] = m;
  const digits = BigInt(`${whole}${frac}`);
  return { digits: sign ? -digits : digits, scale: frac.length };
}

/** n / d rounded half away from zero; d > 0. */
function roundDiv(n: bigint, d: bigint): bigint {
  const q = n / d, rem = n % d;
  if ((rem < 0n ? -rem : rem) * 2n >= d) return n < 0n ? q - 1n : q + 1n;
  return q;
}

/** quantity × unit price in cents, exactly as the ledger posts it; 0 while either isn't a number yet. */
export function lineCents(quantity: string, price: string): number {
  const q = parse(quantity), p = parse(price);
  if (!q || !p) return 0;
  return Number(roundDiv(q.digits * p.digits * 100n, 10n ** BigInt(q.scale + p.scale)));
}
