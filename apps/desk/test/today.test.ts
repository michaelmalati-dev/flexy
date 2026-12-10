// QA round 2, Low: money forms defaulted their dates from the browser's clock,
// so a partner in Tokyo at 16:11 UTC on Dec 10 got Dec 11, which the server
// (on Chicago's day) refused as the future.

import { afterEach, describe, expect, it } from "vitest";
import { companyDay, setCompanyTimeZone, todayIso } from "../src/today";
import { todayIso as invoicesToday } from "../src/InvoicesScreen";

const tokyo = new Date("2026-12-10T16:11:00Z"); // Dec 11, 01:11 in Tokyo; Dec 10, 10:11 in Chicago

describe("the company's today", () => {
  afterEach(() => setCompanyTimeZone(null));

  it("is the day in the company's time zone, wherever the browser is", () => {
    setCompanyTimeZone("America/Chicago");
    expect(companyDay(tokyo)).toBe("2026-12-10");
    expect(companyDay(new Date("2026-12-11T05:59:00Z"))).toBe("2026-12-10"); // 11:59 pm in Chicago
    expect(companyDay(new Date("2026-12-11T06:00:00Z"))).toBe("2026-12-11");
    expect(companyDay(tokyo, "Asia/Tokyo")).toBe("2026-12-11");
  });

  it("is what every money form's todayIso() uses", () => {
    setCompanyTimeZone("Pacific/Kiritimati"); // UTC+14: always a day ahead of UTC late in the UTC day
    const kiritimati = companyDay(new Date(), "Pacific/Kiritimati");
    expect(todayIso()).toBe(kiritimati);
    expect(invoicesToday()).toBe(kiritimati);
  });

  it("ignores a zone the browser doesn't know", () => {
    setCompanyTimeZone("Not/AZone");
    expect(() => todayIso()).not.toThrow();
  });
});
