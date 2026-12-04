import { describe, expect, it } from "vitest";
import { AMOUNT_MAX, buildMonthlyCalendar, convert, dimensionSetId, parseDecimal, roundDiv, withinAmountCap } from "../src";

describe("money (LED-9)", () => {
  it("parses exact decimals without floating point", () => {
    expect(parseDecimal("0.8350")).toEqual({ digits: 8350n, scale: 4 });
    expect(parseDecimal("-12.5")).toEqual({ digits: -125n, scale: 1 });
    expect(() => parseDecimal("1e3")).toThrow();
  });

  it("rounds half away from zero", () => {
    expect(roundDiv(5n, 2n)).toBe(3n);
    expect(roundDiv(-5n, 2n)).toBe(-3n);
    expect(roundDiv(4n, 3n)).toBe(1n);
    expect(roundDiv(-4n, 3n)).toBe(-1n);
  });

  it("converts across scales", () => {
    expect(convert(120000n, 2, "0.8350", 2)).toBe(100200n); // EUR 1,200.00 → GBP 1,002.00
    expect(convert(100000n, 0, "0.0066", 2)).toBe(66000n);  // JPY 100,000 → USD 660.00
    expect(convert(12345n, 2, "1", 3)).toBe(123450n);       // USD → KWD-style scale 3
  });

  it("does the arithmetic exactly beyond 2^53, but stores nothing above the cap", () => {
    // The arithmetic never loses precision, whatever the size.
    const big = 9_000_000_000_000_000_000n;
    expect(convert(big, 2, "1.5", 2)).toBe(13_500_000_000_000_000_000n);
    // What may be stored is capped at 10^15 minor units either way (LED-9).
    // The engine refuses anything more: see amount-caps.test.ts.
    expect(AMOUNT_MAX).toBe(1_000_000_000_000_000n);
    expect(withinAmountCap(AMOUNT_MAX)).toBe(true);
    expect(withinAmountCap(-AMOUNT_MAX)).toBe(true);
    expect(withinAmountCap(AMOUNT_MAX + 1n)).toBe(false);
    expect(withinAmountCap(-AMOUNT_MAX - 1n)).toBe(false);
    expect(withinAmountCap(big)).toBe(false);
  });
});

describe("fiscal calendar (CLS-1)", () => {
  it("builds twelve months and an adjustment period sharing the year-end date", () => {
    const ps = buildMonthlyCalendar("c", 2026);
    expect(ps).toHaveLength(13);
    expect(ps[1]).toMatchObject({ number: 2, start: "2026-02-01", end: "2026-02-28" });
    expect(ps[12]).toMatchObject({ number: 13, kind: "adjustment", start: "2026-12-31", end: "2026-12-31" });
  });

  it("handles a fiscal year starting in July", () => {
    const ps = buildMonthlyCalendar("c", 2027, 7);
    expect(ps[0]).toMatchObject({ start: "2026-07-01", end: "2026-07-31" });
    expect(ps[11]).toMatchObject({ start: "2027-06-01", end: "2027-06-30" });
  });
});

describe("dimension sets (DIM-1)", () => {
  it("derives the same ID from the same pairs in any order", () => {
    expect(dimensionSetId({ a: "1", b: "2" })).toBe(dimensionSetId({ b: "2", a: "1" }));
    expect(dimensionSetId({})).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});
