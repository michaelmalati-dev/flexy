import { describe, expect, it } from "vitest";
import { feedLines, lastSignInText, loginState, peopleLine, stateLabel } from "../src/access-math";
import { nextTry, statusPill, whenText } from "../src/outbox-math";
import { fillGaps, minutesChange, minutesText, onTimeTone, pct, targetsCsv } from "../src/targets-math";

const NOW = new Date("2026-12-11T20:00:00Z").getTime();
const day = 86_400_000;

describe("targets wording (B4 slice 10)", () => {
  it("reads percentages, tones and minutes", () => {
    expect(pct(null)).toBe("–");
    expect(pct(94)).toBe("94%");
    expect([onTimeTone(null), onTimeTone(95), onTimeTone(80), onTimeTone(40)]).toEqual(["gray", "green", "amber", "red"]);
    expect(minutesText(52)).toBe("52 min");
    expect(minutesText(185)).toBe("3 h 5 min");
    expect(minutesText(120)).toBe("2 h");
    expect(minutesText(null)).toBe("–");
  });
  it("compares with the 30 days before", () => {
    expect(minutesChange(40, 48)).toEqual({ text: "Down 8 min", good: true });
    expect(minutesChange(50, 47)).toEqual({ text: "Up 3 min", good: false });
    expect(minutesChange(5, 5)?.good).toBe(true);
    expect(minutesChange(null, 5)).toBeNull();
  });
  it("fills quiet weeks and exports rows", () => {
    expect(fillGaps([null, 80, null, 90])).toEqual([80, 80, 80, 90]);
    expect(fillGaps([null, null])).toEqual([]);
    const csv = targetsCsv([{ priority: "high", replyHours: 1, fixHours: 8, replyOnTime: null, fixOnTime: 50, tickets: 2 } as never]);
    expect(csv[1]).toEqual(["high", "1", "8", "–", "50%", "2"]);
  });
});

describe("client access wording (B4 slice 10)", () => {
  const u = (status: string, lastSignIn: string | null) => ({ status, lastSignIn }) as never;
  it("classifies a login", () => {
    expect(loginState(u("disabled", null), NOW)).toBe("disabled");
    expect(loginState(u("active", null), NOW)).toBe("invited");
    expect(loginState(u("active", new Date(NOW - 5 * day).toISOString()), NOW)).toBe("active");
    expect(loginState(u("active", new Date(NOW - 31 * day).toISOString()), NOW)).toBe("inactive");
  });
  it("words the pill, the last sign-in and the feed", () => {
    expect(stateLabel({ status: "active", lastSignIn: null, createdAt: "2026-12-08T15:00:00Z" } as never, NOW)).toEqual({ text: "Invited Dec 8", tone: "indigo" });
    expect(lastSignInText(null, NOW)).toBe("Never");
    expect(feedLines({ kind: "failed", email: "a@b.c", who: "A", companyName: "Acme", count: 3, at: "2026-12-01T15:00:00Z" } as never, NOW).title).toBe("3 failed attempts for a@b.c");
    expect(peopleLine(1, 1, 1)).toBe("1 person at 1 of 1 company.");
    expect(peopleLine(8, 5, 12)).toBe("8 people at 5 of 12 companies.");
  });
});

describe("outbox wording (B4 slice 10)", () => {
  it("words when and status", () => {
    expect(whenText("2026-12-11T15:00:00Z", NOW)).toMatch(/^Today /);
    expect(whenText(new Date(NOW - day).toISOString(), NOW)).toBe("Yesterday");
    expect(nextTry(new Date(NOW + 5 * 60_000).toISOString(), NOW)).toBe("in 5 min");
    expect(nextTry(null, NOW)).toBe("soon");
    expect(statusPill({ status: "sent", attempts: 1, nextAttemptAt: null }, true, NOW).text).toBe("Sent");
    expect(statusPill({ status: "queued", attempts: 2, nextAttemptAt: new Date(NOW + 300_000).toISOString() }, true, NOW).text).toBe("Tried 2 of 5, next try in 5 min");
    expect(statusPill({ status: "queued", attempts: 0, nextAttemptAt: null }, false, NOW).text).toBe("Waiting, no sending key yet");
  });
});
