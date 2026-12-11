// B1 on screen: reading a rate typed in, showing one, and which rate an entry gets before it is saved.

import { describe, expect, it } from "vitest";
import { costRatesText, hoursText, parseRate, rateAt, rateText, valueOf } from "../src/clientRate";
import type { TimeChoices } from "../src/api";

describe("parseRate", () => {
  it("reads dollars an hour as whole cents", () => {
    expect(parseRate("140")).toBe(14000);
    expect(parseRate(" $142.50 ")).toBe(14250);
    expect(parseRate("1,000")).toBe(100000);
    expect(parseRate("0.01")).toBe(1);
  });
  it("refuses what isn't a rate", () => {
    for (const t of ["", "0", "0.00", "-5", "1000.01", "abc", "12.345", "1e3", "١٤٠"]) expect(parseRate(t), t).toBeNull();
  });
});

describe("rateText and hoursText", () => {
  it("shows whole dollars without cents", () => {
    expect(rateText(14000)).toBe("$140");
    expect(rateText(14250)).toBe("$142.50");
    expect(hoursText(150)).toBe("2.5 h");
    expect(hoursText(720)).toBe("12 h");
    expect(valueOf(150, 14000)).toBe(35000);
  });
});

describe("rateAt", () => {
  const choices: TimeChoices = {
    customers: [{ id: "a", name: "Acme", rates: [{ at: "2026-12-01T10:00:00.000Z", cents: 14000 }, { at: "2026-12-09T10:00:00.000Z", cents: 15000 }] }, { id: "g", name: "Globex", rates: [] }],
    workItems: [], tickets: [], defaultRates: [{ at: "2026-12-05T10:00:00.000Z", cents: 13000 }], baseRateCents: 12000, costRateCents: 9000, currency: "USD",
  };
  it("uses the customer's own rate in force when the entry was logged", () => {
    expect(rateAt(choices, "a", "2026-12-08T00:00:00.000Z")).toBe(14000);
    expect(rateAt(choices, "a", "2026-12-10T00:00:00.000Z")).toBe(15000);
  });
  it("falls back to the default then in force, then to $120", () => {
    expect(rateAt(choices, "a", "2026-11-30T00:00:00.000Z")).toBe(12000);
    expect(rateAt(choices, "g", "2026-12-06T00:00:00.000Z")).toBe(13000);
    expect(rateAt(choices, "g", "2026-12-04T00:00:00.000Z")).toBe(12000);
  });
  it("gives no rate for internal time", () => {
    expect(rateAt(choices, null, "2026-12-10T00:00:00.000Z")).toBeNull();
    expect(rateAt(null, "a", "2026-12-10T00:00:00.000Z")).toBeNull();
  });
});

describe("the cost sentence (QA round 4, L-11)", () => {
  it("names one rate, or says the hours were logged at different rates", () => {
    expect(costRatesText([9000], 9000)).toBe("at $90 an hour");
    expect(costRatesText([9500], 9000)).toBe("at $95 an hour");
    expect(costRatesText([], 9000)).toBe("at $90 an hour");
    expect(costRatesText([9000, 9500], 9000)).toBe("at the rates when logged ($90 to $95 an hour)");
  });
});
