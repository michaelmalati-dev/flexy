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

describe("a carriage return in a cell (QA round 4, M-7)", () => {
  it("is quoted, so no row starts part-way through a cell with a formula", () => {
    const csv = toCsv([["qa_test_cr\r=1+1", 0], ["ok", 100]]);
    expect(csv).toBe('"qa_test_cr\r=1+1",0.00\nok,1.00');
    // Read back as a spreadsheet would, the cell is still one cell and nothing starts a row with "=".
    const rows = csv.split(/\n(?=(?:[^"]*"[^"]*")*[^"]*$)/);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => !/^[=+\-@]/.test(r))).toBe(true);
  });
});
