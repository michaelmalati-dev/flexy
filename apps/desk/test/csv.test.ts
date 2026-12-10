import { describe, expect, it } from "vitest";
import { toCsv } from "../src/csv";

describe("CSV exports", () => {
  it("writes cents as dollars, quotes what needs it, and keeps formulas as text", () => {
    expect(toCsv([["Acme", 123456, -4500], ['Say "hi", ok', "-3", "1.5"], ["=HYPERLINK(\"x\")", "@SUM(A1)", "+1 call"]])).toBe(
      'Acme,1234.56,-45.00\n"Say ""hi"", ok",-3,1.5\n"\'=HYPERLINK(""x"")",\'@SUM(A1),\'+1 call');
  });
});
