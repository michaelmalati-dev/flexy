// QA round 2, Medium: the invoice and bill forms showed totals a cent off what
// the ledger posted, because they multiplied in floating point.

import { describe, expect, it } from "vitest";
import { parseDecimal, pow10, roundDiv } from "@flexy/ledger";
import { lineCents } from "../src/money";

/** What the ledger posts for a line (packages/documents service.ts). */
const posted = (q: string, p: string) => {
  const a = parseDecimal(q), b = parseDecimal(p);
  return Number(roundDiv(a.digits * b.digits * pow10(2), pow10(a.scale + b.scale)));
};

describe("form line totals", () => {
  it("match the ledger on the lines QA found a cent out", () => {
    // The old float formula gave 100, 267 and 85 for these.
    expect(Math.round(1 * 1.005 * 100)).toBe(100);
    expect(lineCents("1", "1.005")).toBe(101);
    expect(lineCents("1", "2.675")).toBe(268);
    expect(lineCents("3", "0.285")).toBe(86);
    expect(lineCents("1", "1.005") + lineCents("1", "2.675") + lineCents("3", "0.285")).toBe(455); // INV-000018 posted $4.55
    expect(lineCents("1.1", "1.15")).toBe(127);
  });

  it("match the ledger on thousands of awkward lines, negative ones included", () => {
    let seed = 7;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let i = 0; i < 5000; i++) {
      const q = `${rand(2) ? "-" : ""}${rand(1000)}.${String(rand(10000)).padStart(4, "0")}`;
      const p = `${rand(100000)}.${String(rand(1000000)).padStart(6, "0")}`;
      expect(lineCents(q, p), `${q} × ${p}`).toBe(posted(q, p));
    }
  });

  it("is 0 while a field isn't a number yet", () => {
    for (const [q, p] of [["", "1"], ["1", ""], ["abc", "2"], ["1.", "2"], ["1e3", "2"], [" 2 ", "3"]]) {
      expect(lineCents(q!, p!)).toBe(q === " 2 " ? 600 : 0);
    }
  });
});

describe("amounts the server would refuse (QA round 3, L-8)", () => {
  it("previews no figure for them, and says what is wrong", async () => {
    const m = await import("../src/money");
    const dollars = (c: number) => `$${(c / 100).toFixed(2)}`;
    expect(m.lineShown("-1", "5", dollars)).toBe("—"); // the form showed -$5.00
    expect(m.formLineCents("-1", "5")).toBe(0);
    expect(m.lineShown("1", "1,000", dollars)).toBe("—");
    expect(m.lineShown("2", "3.50", dollars)).toBe("$7.00");
    expect(m.linesProblem([{ quantity: "-1", unitPrice: "5" }])).toMatch(/^Line 1: .*above zero/);
    expect(m.linesProblem([{ quantity: "1", unitPrice: "0.0000001" }])).toMatch(/6 decimal places/);
    expect(m.linesProblem([{ quantity: "1e2", unitPrice: "5" }])).toMatch(/out in full/);
    expect(m.linesProblem([{ quantity: "999999999999", unitPrice: "999999999999" }])).toMatch(/more than \$100,000,000\.00/);
    expect(m.linesProblem([{ quantity: "1", unitPrice: "100000000.00" }])).toBeNull();
    expect(m.linesProblem([{ quantity: "1", unitPrice: "" }])).toBeNull(); // not typed yet
  });
});
