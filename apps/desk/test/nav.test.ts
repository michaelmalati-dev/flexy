import { describe, expect, it } from "vitest";
import { actionsOf } from "@flexy/desk";
import { CLIENT_NAV, STAFF_NAV, menuFor, newItemsFor } from "../src/nav";
import { ICONS } from "../src/icons";

const labels = (kind: "staff" | "client", role: Parameters<typeof actionsOf>[0]["role"]) =>
  menuFor(kind, actionsOf({ kind, role, partyId: kind === "client" ? "p" : null })).flatMap((g) => g.items.map((i) => i.id));

describe("Taper Desk menu", () => {
  it("shows an owner everything, including Access and Client access", () => {
    const ids = labels("staff", "owner");
    expect(ids).toContain("access");
    expect(ids).toContain("client-access");
    expect(ids).toContain("client-view");
    expect(ids).toContain("bills");
  });

  it("hides Access and Client access from a member, who still gets work, time and books", () => {
    const ids = labels("staff", "member");
    expect(ids).not.toContain("access");
    expect(ids).not.toContain("client-access");
    expect(ids).toEqual(expect.arrayContaining(["board", "time", "tickets", "books"]));
  });

  it("shows a client only their own tickets, and none of the team's screens", () => {
    for (const role of ["client_user", "client_viewer"] as const) {
      expect(labels("client", role)).toEqual(["my-tickets"]);
    }
  });

  it("gives a client admin the People screen for their own company, and no team screens", () => {
    expect(labels("client", "client_admin")).toEqual(["my-tickets", "my-people"]);
  });
});

describe("Taper Desk menu, B4 slice 0", () => {
  it("follows the canvas order: More ends Reports, Access, Settings, Outbox", () => {
    expect(labels("staff", "owner").slice(-4)).toEqual(["reports", "access", "settings", "outbox"]);
  });

  it("gives every item an icon, and counts only to the five items the canvas counts", () => {
    const all = [...STAFF_NAV, ...CLIENT_NAV].flatMap((g) => g.items);
    expect(all.every((i) => i.icon in ICONS)).toBe(true);
    expect(all.filter((i) => i.count).map((i) => i.id)).toEqual(["leads", "tickets", "ideas", "bills", "expenses"]);
  });

  it("offers + New only for what the role may create, on screens it can open", () => {
    const of = (kind: "staff" | "client", role: Parameters<typeof actionsOf>[0]["role"]) =>
      newItemsFor(kind, actionsOf({ kind, role, partyId: kind === "client" ? "p" : null })).map((n) => n.label);
    expect(of("staff", "owner")).toEqual(["New ticket", "New work item", "New project", "Add lead", "New customer", "Add idea", "New invoice", "Enter a bill", "Add an expense"]);
    expect(of("staff", "partner")).toContain("New customer");
    expect(of("staff", "member")).not.toContain("New customer");
    expect(of("staff", "member")).toContain("New ticket");
    expect(of("staff", "viewer")).toEqual([]);
    expect(of("client", "client_admin")).toEqual([]);
  });
});
