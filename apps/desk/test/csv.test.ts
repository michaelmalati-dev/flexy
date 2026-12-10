import { describe, expect, it } from "vitest";
import { toCsv } from "../src/csv";

describe("CSV exports", () => {
  it("writes cents as dollars, quotes what needs it, and keeps formulas as text", () => {
    expect(toCsv([["Acme", 123456, -4500], ['Say "hi", ok', "-3", "1.5"], ["=HYPERLINK(\"x\")", "@SUM(A1)", "+1 call"]])).toBe(
      'Acme,1234.56,-45.00\n"Say ""hi"", ok",-3,1.5\n"\'=HYPERLINK(""x"")",\'@SUM(A1),\'+1 call');
  });
});

describe("reading a CSV of leads", () => {
  it("reads quoted cells, matches columns by name, and turns dollars into cents", async () => {
    const { parseCsv, leadsFromCsv } = await import("../src/csv");
    expect(parseCsv('a,"b, c",d\r\n"say ""hi""","line\none",\n\n')).toEqual([["a", "b, c", "d"], ['say "hi"', "line\none", ""]]);
    const r = leadsFromCsv("Company Name,Contact,Email,Monthly price,Seats,Score,Why\nPrairie Bakery,Dana,dana@prairie.example,\"$1,200\",3,72,Asked about invoices\nTulsa Tile,,,,,x,\n");
    expect(r.used.sort()).toEqual(["company", "contactEmail", "contactName", "monthly", "score", "scoreNote", "users"].sort());
    expect(r.leads[0]).toEqual({ company: "Prairie Bakery", contactName: "Dana", contactEmail: "dana@prairie.example", monthlyCents: 120000, users: 3, score: 72, scoreNote: "Asked about invoices" });
    expect(r.leads[1]).toEqual({ company: "Tulsa Tile" });
    expect(r.problems).toEqual(["Row 2: the score isn't a number."]);
    expect(leadsFromCsv("Name,Email\nx,y").problems[0]).toMatch(/Company/);
  });
});
