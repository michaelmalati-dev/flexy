// B4 slice 12: the wording on Workload, Ideas and the Roadmap.

import { describe, expect, it } from "vitest";
import { demandText, mayDecide } from "../src/IdeasScreen";
import { roadmapSubtitle } from "../src/RoadmapScreen";
import { personLine, rangeLabel } from "../src/WorkloadScreen";

describe("Workload wording", () => {
  it("names the months the four weeks run across", () => {
    expect(rangeLabel(["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"])).toBe("Dec to Jan");
    expect(rangeLabel(["2027-02-01", "2027-02-08", "2027-02-15", "2027-02-22"])).toBe("Feb");
    expect(rangeLabel([])).toBe("");
  });
  it("shows a person's skills, or their role when none are set (decisions 39 and 41)", () => {
    expect(personLine({ skills: ["Billing", "ledger"], role: "member" })).toBe("Billing, ledger");
    expect(personLine({ skills: [], role: "owner" })).toBe("Owner");
  });
});

describe("Ideas wording and who decides (decision 16)", () => {
  it("words demand as the canvas does", () => {
    expect(demandText({ demand: { tickets: 6, clients: 3 } })).toBe("6 tickets, 3 clients");
    expect(demandText({ demand: { tickets: 2, clients: 1 } })).toBe("2 tickets, 1 client");
    expect(demandText({ demand: { tickets: 1, clients: 1 } })).toBe("1 ticket");
    expect(demandText({ demand: { tickets: 0, clients: 0 } })).toBe("None yet");
  });
  it("lets a partner or owner decide an open idea that isn't their own", () => {
    const partner = { can: ["ideas:decide"], user: { id: "u-p" } } as never;
    const member = { can: ["plan:edit"], user: { id: "u-m" } } as never;
    expect(mayDecide({ status: "needs_decision", submittedBy: "u-m" }, partner)).toBe(true);
    expect(mayDecide({ status: "parked", submittedBy: "u-m" }, partner)).toBe(true);
    expect(mayDecide({ status: "needs_decision", submittedBy: "u-p" }, partner)).toBe(false);
    expect(mayDecide({ status: "approved", submittedBy: "u-m" }, partner)).toBe(false);
    expect(mayDecide({ status: "declined", submittedBy: "u-m" }, partner)).toBe(false);
    expect(mayDecide({ status: "needs_decision", submittedBy: "u-p" }, member)).toBe(false);
  });
});

describe("Roadmap wording", () => {
  it("names the last target, or says only where the forecast comes from", () => {
    expect(roadmapSubtitle("2027-06-30")).toMatch(/^Forecast from the schedule, shown against the Jun 30, 2027 target$/);
    expect(roadmapSubtitle(null)).toBe("Forecast from the schedule");
  });
});
