import { describe, expect, it } from "vitest";
import type { TimeEntry } from "../src/api";
import { bucketOf, gridRows, hoursFigure, pctOf, whereWent } from "../src/time-grid";

let n = 0;
const entry = (o: Partial<TimeEntry>): TimeEntry => ({
  id: `e${n++}`, userId: "u", userName: "Michael", workDate: "2026-11-30", minutes: 60, partyId: null, companyName: null,
  workItemId: null, workItemNumber: null, workItemTitle: null, ticketId: null, ticketNumber: null, description: null,
  costMinor: 9000, currency: "USD", costRateCents: 9000, loggedAt: "2026-11-30T15:00:00Z", clientRateCents: null, valueMinor: null,
  internalKind: null, ticketSubject: null, projectName: null, ...o,
});
const W = "2026-11-30";

describe("Time screen grid (B4 slice 1)", () => {
  const week = [
    entry({ workItemId: "w28", workItemNumber: 28, workItemTitle: "Approve a bill and post it", projectName: "Documents and payments", minutes: 120 }),
    entry({ workItemId: "w28", workItemNumber: 28, workItemTitle: "Approve a bill and post it", projectName: "Documents and payments", workDate: "2026-12-01", minutes: 180 }),
    entry({ workItemId: "w28", workItemNumber: 28, workItemTitle: "Approve a bill and post it", projectName: "Documents and payments", workDate: "2026-12-01", minutes: 30 }),
    entry({ ticketId: "t2", ticketNumber: 2, ticketSubject: "Sales tax fix for Acme", partyId: "acme", companyName: "Acme Supply", workDate: "2026-12-02", minutes: 90 }),
    entry({ internalKind: "meetings", description: "Standup", minutes: 60 }),
    entry({ internalKind: "admin", workDate: "2026-12-06", minutes: 30 }),
    entry({ description: "Partner pilot setup", workDate: "2026-12-03", minutes: 60 }),
    entry({ description: "partner pilot setup ", workDate: "2026-12-04", minutes: 60 }),
    entry({ partyId: "acme", companyName: "Acme Supply", minutes: 45 }),
    entry({ workDate: "2026-12-07", minutes: 600 }), // next week: not in this grid
  ];

  it("makes one row per task, in the canvas order, with its key line and tag", () => {
    const rows = gridRows(week, W);
    expect(rows.map((r) => [r.label, r.keyLine, r.tag])).toEqual([
      ["Approve a bill and post it", "TD-28 · Documents and payments", "Product"],
      ["Sales tax fix for Acme", "HELP-2 · Acme Supply", "Product"],
      ["Acme Supply", "Client work", "Client work"],
      ["Meetings", "MTG · Meetings", "Internal"],
      ["Admin", "ADM · Admin", "Internal"],
      ["Partner pilot setup", "Internal", "Internal"],
    ]);
  });

  it("adds each cell and the row, Monday first, Sunday included", () => {
    const [bill, , , , admin, pilot] = gridRows(week, W);
    expect(bill!.days).toEqual([120, 210, 0, 0, 0, 0, 0]);
    expect(bill!.minutes).toBe(330);
    expect(bill!.cells[1]).toHaveLength(2);
    expect(admin!.days[6]).toBe(30); // Sunday stays (decision 9)
    expect(pilot!.minutes).toBe(120); // the same words, however written, are one row
  });

  it("knows what a new entry on a row is tied to", () => {
    const rows = gridRows(week, W);
    expect(rows[0]!.target).toEqual({ partyId: null, workItemId: "w28", ticketId: null, internalKind: null, description: null });
    expect(rows[1]!.target).toMatchObject({ ticketId: "t2", partyId: "acme" });
    expect(rows[3]!.target.internalKind).toBe("meetings");
    expect(rows[5]!.target.description).toBe("Partner pilot setup");
    expect(rows[0]!.short).toBe("TD-28");
  });

  it("splits the week without overlap", () => {
    const w = whereWent(week.filter((e) => e.workDate < "2026-12-07"));
    expect(w).toEqual({ product: 330, support: 90, client: 45, meetings: 60, admin: 30, other: 120, total: 675 });
    expect(bucketOf({ workItemId: "w", ticketId: "t", partyId: "p", internalKind: null })).toBe("product");
  });

  it("writes hours and shares the canvas way", () => {
    expect(hoursFigure(150)).toBe("2.5");
    expect(hoursFigure(120)).toBe("2");
    expect(hoursFigure(15)).toBe("0.25");
    expect(hoursFigure(2010)).toBe("33.5");
    expect(pctOf(1230, 2010)).toBe(61);
    expect(pctOf(5, 0)).toBe(0);
  });
});
