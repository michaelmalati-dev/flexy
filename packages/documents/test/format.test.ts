// Amounts in plain words (L1): minor units shown with the currency's own decimals.

import { describe, expect, it } from "vitest";
import { formatMinor } from "../src/payments";

describe("formatMinor", () => {
  it("uses the scale it is given, groups thousands and keeps the sign", () => {
    expect([
      formatMinor(0n, 2), formatMinor(-1n, 2), formatMinor(123456789n, 2), formatMinor(-100000n, 2),
      formatMinor(1234567n, 0), formatMinor(-1234567n, 0), formatMinor(0n, 0),
      formatMinor(1500n, 3), formatMinor(-1500n, 3), formatMinor(1n, 3), formatMinor(-1234567890n, 3),
    ]).toEqual([
      "0.00", "-0.01", "1,234,567.89", "-1,000.00",
      "1,234,567", "-1,234,567", "0",
      "1.500", "-1.500", "0.001", "-1,234,567.890",
    ]);
  });
});
