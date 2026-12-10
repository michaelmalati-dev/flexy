// Business hours for response targets: 8 to 5, Monday to Friday, Tulsa time, no holidays.

import { describe, expect, it } from "vitest";
import { addBusinessHours, zonedInstant } from "../src/business-hours";

const at = (s: string) => new Date(s);
const tz = "America/Chicago";

describe("business hours", () => {
  it("counts within a day, and carries over the evening and the weekend", () => {
    expect(addBusinessHours(at("2026-12-09T15:00:00Z"), 4, [], tz).toISOString()).toBe("2026-12-09T19:00:00.000Z"); // Wed 9 am + 4 = 1 pm
    expect(addBusinessHours(at("2026-12-11T22:00:00Z"), 4, [], tz).toISOString()).toBe("2026-12-14T17:00:00.000Z"); // Fri 4 pm + 1, then Mon 8 am + 3 = 11 am
    expect(addBusinessHours(at("2026-12-12T18:00:00Z"), 1, [], tz).toISOString()).toBe("2026-12-14T15:00:00.000Z"); // Saturday: Mon 9 am
    expect(addBusinessHours(at("2026-12-10T09:00:00Z"), 1, [], tz).toISOString()).toBe("2026-12-10T15:00:00.000Z"); // 3 am: opens at 8, due 9
    expect(addBusinessHours(at("2026-12-10T23:30:00Z"), 1, [], tz).toISOString()).toBe("2026-12-11T15:00:00.000Z"); // 5:30 pm: next morning
  });
  it("skips holidays", () => {
    expect(addBusinessHours(at("2026-12-24T22:00:00Z"), 2, ["2026-12-25"], tz).toISOString()).toBe("2026-12-28T15:00:00.000Z"); // Thu 4 pm, Fri off: Mon 9 am
  });
  it("keeps the wall clock across a daylight saving change", () => {
    expect(new Date(zonedInstant("2027-03-12", 8, tz)).toISOString()).toBe("2027-03-12T14:00:00.000Z"); // CST, UTC-6
    expect(new Date(zonedInstant("2027-03-15", 8, tz)).toISOString()).toBe("2027-03-15T13:00:00.000Z"); // CDT, UTC-5
    expect(addBusinessHours(at("2027-03-12T22:00:00Z"), 2, [], tz).toISOString()).toBe("2027-03-15T14:00:00.000Z"); // Fri 4 pm CST + 2 = Mon 9 am CDT
  });
});
