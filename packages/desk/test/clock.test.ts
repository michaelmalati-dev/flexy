// The company's time zone: "today" is Tulsa's today, and a bad setting is refused.

import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_TIME_ZONE, deskTimeZone, isTimeZone, localDay } from "../src";

describe("the company's day", () => {
  const before = process.env.DESK_TIME_ZONE;
  afterEach(() => { if (before === undefined) delete process.env.DESK_TIME_ZONE; else process.env.DESK_TIME_ZONE = before; });

  it("puts an evening in Tulsa on that day, not UTC's next one", () => {
    delete process.env.DESK_TIME_ZONE;
    expect(deskTimeZone()).toBe(DEFAULT_TIME_ZONE);
    expect(localDay(new Date("2026-12-10T02:30:00Z"))).toBe("2026-12-09");
    expect(localDay(new Date("2026-12-10T06:00:00Z"))).toBe("2026-12-10");
    expect(localDay(Date.parse("2026-07-01T04:59:00Z"))).toBe("2026-06-30"); // daylight time: UTC-5
    expect(localDay("2026-12-10T02:30:00Z", "UTC")).toBe("2026-12-10");
  });

  it("takes DESK_TIME_ZONE and refuses a name it doesn't know", () => {
    process.env.DESK_TIME_ZONE = "Europe/London";
    expect(localDay(new Date("2026-12-10T02:30:00Z"))).toBe("2026-12-10");
    process.env.DESK_TIME_ZONE = "Tulsa";
    expect(isTimeZone("Tulsa")).toBe(false);
    expect(() => deskTimeZone()).toThrow(/isn't a time zone/);
  });
});
