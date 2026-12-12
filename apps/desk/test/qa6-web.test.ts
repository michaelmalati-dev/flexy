// QA round 6 in the web app's pure code:
//   R6-04  CSV exports write whole-number counts as whole numbers, not divided by 100;
//   R6-12  the staff Client view shows the client's number and "Updated" time, not the team's.

import { describe, expect, it } from "vitest";
import type { CustomerBoardRow, ReportPerson, ReportRow } from "../src/api";
import { toCsv } from "../src/csv";
import { count, customersCsvRows, timeReportCsvRows } from "../src/export-rows";
import { asClientSees } from "../src/portal-math";

const customer = (over: Partial<CustomerBoardRow>): CustomerBoardRow => ({
  id: "c1", name: "Acme Corp", plan: { name: "Growth", monthlyCents: 75000 } as CustomerBoardRow["plan"], hourlyRate: { cents: 14000, isDefault: false } as CustomerBoardRow["hourlyRate"],
  since: "2026-12-12", openTickets: 3, health: "at_risk", healthNote: null, note: null, weeks: [], lastContact: null, ...over,
} as CustomerBoardRow);

describe("CSV counts (R6-04)", () => {
  it("writes a count as it is", () => {
    expect(toCsv([[count(3), count(0), count(120)]])).toBe("3,0,120");
  });

  it("Customers: 3 open tickets export as 3, and none as 0", () => {
    const csv = toCsv(customersCsvRows([customer({}), customer({ name: "Cyberdyne", openTickets: 0, health: "good", plan: null })], (h) => ({ good: "Good", watch: "Watch", at_risk: "At risk" })[h]));
    const [head, acme, cyberdyne] = csv.split("\n");
    expect(head).toBe("Customer,Plan,Monthly,Hourly rate,Since,Open tickets,Health,Last contact");
    expect(acme).toBe("Acme Corp,Growth,750.00,140.00,2026-12-12,3,At risk,");
    expect(cyberdyne!.split(",")[5]).toBe("0");
  });

  it("Time report: entries and weeks not submitted export as whole numbers; cost stays in dollars", () => {
    const rows: ReportRow[] = [{ key: "a", label: "Acme Corp", minutes: 90, approvedMinutes: 60, costMinor: 13500, entries: 3, productMinutes: 0 }];
    const people: ReportPerson[] = [{ userId: "u", name: "Sam", role: "member", minutes: 600, productMinutes: 300, otherMinutes: 300, overMinutes: 0, missingWeeks: 2 }];
    expect(toCsv(timeReportCsvRows("Customer", { rows, people }, false))).toBe("Customer,Logged (h),Approved (h),Cost,Entries\nAcme Corp,1.5,1,135.00,3");
    expect(toCsv(timeReportCsvRows("Person", { rows, people }, true)).split("\n")[1]).toBe("Sam,10,5,5,0,2");
  });
});

describe("the staff Client view (R6-12)", () => {
  it("shows the company's own number and when the client last saw a change", () => {
    const t = { number: 41, clientNumber: 3, updatedAt: "2026-12-12T15:00:00.000Z", clientUpdatedAt: "2026-12-10T09:00:00.000Z", subject: "x" };
    expect(asClientSees(t)).toEqual({ ...t, number: 3, updatedAt: "2026-12-10T09:00:00.000Z" });
    // A client's own ticket already has both.
    expect(asClientSees({ number: 3, updatedAt: "2026-12-10T09:00:00.000Z" })).toEqual({ number: 3, updatedAt: "2026-12-10T09:00:00.000Z" });
  });
});
