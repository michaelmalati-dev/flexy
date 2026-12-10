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

/** The most one document can come to: the most one payment can be (QA round 3, L-8; MAX_CENTS on the server). */
export const MAX_DOCUMENT_CENTS = 100_000_000_00;

/**
 * What is wrong with a typed quantity or price, in the server's words, or null
 * (QA round 3, L-8): the form says so before saving instead of previewing
 * -$5.00 or a 27-digit total.
 */
export function amountProblem(text: string, what: "quantity" | "price"): string | null {
  const t = text.trim();
  if (t === "") return null; // not typed yet
  if (/^-/.test(t)) return `The ${what} must be above zero.`;
  if (t.includes(",")) return `Write the ${what} without commas, such as 1000 rather than 1,000.`;
  if (/e/i.test(t)) return `Write the ${what} out in full, such as 100 rather than 1e2.`;
  if (/^\d*\.\d{7,}$/.test(t)) return `The ${what} can have at most 6 decimal places.`;
  if (/^\d{13,}(\.\d*)?$/.test(t)) return `The ${what} is too large.`;
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(t)) return `The ${what} must be a number, such as 12.50.`;
  if (Number(t) <= 0) return `The ${what} must be above zero.`;
  return null;
}

/** The first thing wrong with a form's lines, as "Line 2: …", or null. */
export function linesProblem(lines: readonly { quantity: string; unitPrice: string }[]): string | null {
  for (const [i, l] of lines.entries()) {
    const p = amountProblem(l.quantity, "quantity") ?? amountProblem(l.unitPrice, "price");
    if (p) return `Line ${i + 1}: ${p}`;
  }
  const total = lines.reduce((t, l) => t + formLineCents(l.quantity, l.unitPrice), 0);
  if (total > MAX_DOCUMENT_CENTS) return "This comes to more than $100,000,000.00, the most one payment can be. Split it into smaller documents.";
  return null;
}

/** A form line's amount in cents: as the ledger works it out, or 0 while the line has an amount the server would refuse. */
export function formLineCents(quantity: string, price: string): number {
  return amountProblem(quantity, "quantity") || amountProblem(price, "price") ? 0 : lineCents(quantity, price);
}

/** quantity × unit price in cents, exactly as the ledger posts it; 0 while either isn't a number yet. */
export function lineCents(quantity: string, price: string): number {
  const q = parse(quantity), p = parse(price);
  if (!q || !p) return 0;
  return Number(roundDiv(q.digits * p.digits * 100n, 10n ** BigInt(q.scale + p.scale)));
}

/** A line's amount as the form shows it: the dollars, or a dash while it can't be worked out. */
export function lineShown(quantity: string, price: string, dollars: (cents: number) => string): string {
  return amountProblem(quantity, "quantity") || amountProblem(price, "price") ? "—" : dollars(formLineCents(quantity, price));
}
