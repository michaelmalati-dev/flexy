// B4 slice 13: the wording and numbers on Reports, Settings and Access.

import { describe, expect, it } from "vitest";
import { MATRIX_COLUMNS, PERMISSION_ROWS, changeText, columnHas } from "../src/access-math";
import { axisTicks, countNote, fromNote, metShare, perWeek, speedNote, targetText } from "../src/reports-math";
import { holidayDay, perMileText } from "../src/SettingsScreen";

describe("Reports notes", () => {
  it("says how a median moved against the window before", () => {
    expect(speedNote(3.2, 2.7)).toEqual({ text: "19% slower", tone: "amber" });
    expect(speedNote(2, 2.5)).toEqual({ text: "20% faster", tone: "green" });
    expect(speedNote(2, 2)).toEqual({ text: "Same as before", tone: "gray" });
    expect(speedNote(null, 2)).toBeNull();
    expect(speedNote(1, 0)).toEqual({ text: "Up from 0", tone: "amber" });
    expect(fromNote(2.1, 0.8)).toEqual({ text: "Up from 0.8", tone: "amber" });
    expect(fromNote(0.5, 0.8)).toEqual({ text: "Down from 0.8", tone: "green" });
    expect(fromNote(1, null)).toBeNull();
  });
  it("counts tickets solved per week and words the change", () => {
    expect(perWeek(60, 30)).toBe(14);
    expect(perWeek(2, 7)).toBe(2);
    expect(countNote(14, 12)).toEqual({ text: "Up 2", tone: "green" });
    expect(countNote(1.5, 3)).toEqual({ text: "Down 1.5", tone: "amber" });
    expect(countNote(3, 3)).toEqual({ text: "Same as before", tone: "gray" });
  });
  it("tones a met share and words a target in business hours (decision 34)", () => {
    expect(metShare(0, 0)).toBeNull();
    expect(metShare(9, 10)).toEqual({ pct: 90, tone: "green" });
    expect(metShare(5, 6)).toEqual({ pct: 83, tone: "amber" });
    expect(metShare(1, 2)).toEqual({ pct: 50, tone: "red" });
    expect(targetText(1)).toBe("1 business hour");
    expect(targetText(72)).toBe("72 business hours");
  });
  it("steps the burndown's axis evenly from zero", () => {
    expect(axisTicks(48)).toEqual([0, 12, 24, 36, 48]);
    expect(axisTicks(11)).toEqual([0, 4, 8, 12]);
    expect(axisTicks(0)).toEqual([0, 1]);
  });
});

describe("Settings wording", () => {
  it("writes holidays and mileage as the canvas does", () => {
    expect(holidayDay("2026-11-26")).toMatch(/Thu.*Nov.*26/);
    expect(perMileText("0.7")).toBe("$0.70");
    expect(perMileText("0.655")).toBe("$0.655");
  });
});

describe("Access: who can do what (decision 39)", () => {
  const roles = [
    { role: "owner", actions: ["work:view", "tickets:reply", "work:edit", "ideas:decide", "books:approve_bill", "books:post", "time:approve", "access:manage"] },
    { role: "partner", actions: ["work:view", "tickets:reply", "work:edit", "ideas:decide", "books:approve_bill", "books:post", "time:approve"] },
    { role: "member", actions: ["work:view", "tickets:reply", "work:edit"] },
    { role: "viewer", actions: ["work:view"] },
    { role: "client_viewer", actions: ["portal:view_own"] },
  ];
  it("reads each row from the roles' real actions, with every client role in one column", () => {
    const client = MATRIX_COLUMNS.find((c) => c.label === "Client")!;
    const partner = MATRIX_COLUMNS.find((c) => c.label === "Partner")!;
    expect(columnHas(roles, client, "portal:view_own")).toBe(true);
    expect(columnHas(roles, client, "work:view")).toBe(false);
    expect(columnHas(roles, partner, "access:manage")).toBe(false);
    expect(PERMISSION_ROWS.map((r) => r.label)).toContain("Lock a month");
    expect(MATRIX_COLUMNS.map((c) => c.label)).toEqual(["Owner", "Partner", "Member", "Viewer", "Client"]);
  });
  it("words each change to a team login", () => {
    expect(changeText({ event: "role", userName: "Sam", fromRole: "member", toRole: "partner" })).toBe("Changed Sam from member to partner");
    expect(changeText({ event: "created", userName: "Lee", fromRole: null, toRole: "viewer" })).toBe("Added Lee as viewer");
    expect(changeText({ event: "disabled", userName: "Lee", fromRole: null, toRole: null })).toBe("Turned off Lee's login");
    expect(changeText({ event: "password_set", userName: "Lee", fromRole: null, toRole: null })).toBe("Set a new password for Lee");
  });
});
