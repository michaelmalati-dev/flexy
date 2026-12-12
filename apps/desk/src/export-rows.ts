// The rows behind the Customers and Time report CSV exports. toCsv writes a
// JS number as cents (dollars with two places), so a whole-number count goes
// in as text (QA round 6, R6-04: 3 open tickets used to export as "0.03").

import type { CustomerBoardRow, ReportPerson, ReportRow } from "./api";
import { hoursFigure } from "./time-grid";

/** A whole-number count for a CSV cell: written as it is, never as cents. */
export const count = (n: number): string => String(Math.trunc(n));

export function customersCsvRows(rows: readonly CustomerBoardRow[], healthLabel: (h: CustomerBoardRow["health"]) => string): (string | number)[][] {
  return [
    ["Customer", "Plan", "Monthly", "Hourly rate", "Since", "Open tickets", "Health", "Last contact"],
    ...rows.map((c) => [c.name, c.plan?.name ?? "", c.plan ? (c.plan.monthlyCents / 100).toFixed(2) : "", (c.hourlyRate.cents / 100).toFixed(2) + (c.hourlyRate.isDefault ? " default" : ""),
      c.since ?? "", count(c.openTickets), healthLabel(c.health), c.lastContact ? c.lastContact.slice(0, 10) : ""]),
  ];
}

/** The Time report export: per person (with weeks not submitted) or per customer, project or work item (with entries). */
export function timeReportCsvRows(groupLabel: string, report: { people: readonly ReportPerson[]; rows: readonly ReportRow[] }, byPerson: boolean): (string | number)[][] {
  if (byPerson) {
    return [
      ["Person", "Logged (h)", "Product (h)", "Other (h)", "Over weekly hours (h)", "Weeks not submitted"],
      ...report.people.map((p) => [p.name, hoursFigure(p.minutes), hoursFigure(p.productMinutes), hoursFigure(p.otherMinutes), hoursFigure(p.overMinutes), count(p.missingWeeks)]),
    ];
  }
  return [
    [groupLabel, "Logged (h)", "Approved (h)", "Cost", "Entries"],
    ...report.rows.map((x) => [x.label, hoursFigure(x.minutes), hoursFigure(x.approvedMinutes), (x.costMinor / 100).toFixed(2), count(x.entries)]),
  ];
}
