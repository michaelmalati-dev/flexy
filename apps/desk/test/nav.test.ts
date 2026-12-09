import { describe, expect, it } from "vitest";
import { actionsOf } from "@flexy/desk";
import { menuFor } from "../src/nav";

const labels = (kind: "staff" | "client", role: Parameters<typeof actionsOf>[0]["role"]) =>
  menuFor(kind, actionsOf({ kind, role, partyId: kind === "client" ? "p" : null })).flatMap((g) => g.items.map((i) => i.id));

describe("Taper Desk menu", () => {
  it("shows an owner everything, including Access and Client access", () => {
    const ids = labels("staff", "owner");
    expect(ids).toContain("access");
    expect(ids).toContain("client-access");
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
