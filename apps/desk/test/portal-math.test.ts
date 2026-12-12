import { describe, expect, it } from "vitest";
import { STEPS, URGENCY, headerName, messageTime, portalHint, portalStatus, stamp, stepOf, updatedText, urgencyLabel } from "../src/portal-math";

const NOW = new Date("2026-12-11T20:00:00Z").getTime();
const min = 60_000, day = 86_400_000;

describe("what a client reads about a request (B4 slice 11)", () => {
  it("places a request on the four steps", () => {
    expect(STEPS).toEqual(["Received", "We are on it", "Fix in progress", "Done"]);
    expect(stepOf({ status: "new" })).toBe(0);
    expect(stepOf({ status: "open" })).toBe(1);
    expect(stepOf({ status: "waiting_on_client" })).toBe(1);
    expect(stepOf({ status: "open", inProgress: true })).toBe(2);
    expect(stepOf({ status: "resolved", inProgress: true })).toBe(3);
    expect(stepOf({ status: "closed" })).toBe(3);
  });
  it("words the status pill, with Waiting on you winning over the step", () => {
    expect(portalStatus({ status: "waiting_on_client", inProgress: true })).toEqual({ text: "Waiting on you", tone: "amber" });
    expect(portalStatus({ status: "new" }).text).toBe("Received");
    expect(portalStatus({ status: "open" }).text).toBe("We are on it");
    expect(portalStatus({ status: "open", inProgress: true }).text).toBe("Fix in progress");
    expect(portalStatus({ status: "resolved" })).toEqual({ text: "Done", tone: "green" });
    expect(portalHint({ status: "waiting_on_client" })).toMatch(/Reply to continue/);
    expect(portalHint({ status: "closed" })).toBe("");
  });
  it("maps urgency to the build's priorities and never shows a priority word to a client", () => {
    expect(URGENCY.map((u) => u.priority)).toEqual(["low", "medium", "high", "highest"]);
    expect(urgencyLabel("highest")).toBe("It is stopping our work");
    expect(urgencyLabel("low")).toBe("It can wait a few days");
  });
  it("words times", () => {
    expect(updatedText(new Date(NOW - 12 * min).toISOString(), NOW)).toBe("Updated 12 minutes ago");
    expect(updatedText(new Date(NOW - 1 * min).toISOString(), NOW)).toBe("Updated 1 minute ago");
    expect(updatedText(new Date(NOW - 30_000).toISOString(), NOW)).toBe("Updated just now");
    expect(updatedText(new Date(NOW - day).toISOString(), NOW)).toBe("Updated yesterday");
    expect(updatedText("2026-11-28T15:00:00Z", NOW)).toBe("Updated Nov 28");
    expect(stamp(new Date(NOW - 5 * min).toISOString(), NOW)).toMatch(/^Today, /);
    expect(stamp("2026-11-28T15:04:00Z", NOW)).toMatch(/^Nov 28, /);
    expect(messageTime(new Date(NOW - 10_000).toISOString(), NOW)).toBe("Just now");
    expect(messageTime("2026-11-28T15:04:00Z", NOW)).toBe("Nov 28");
    expect(headerName("Dana Reyes", "Acme Supply")).toBe("Dana, Acme Supply");
  });
});
