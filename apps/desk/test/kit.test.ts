import { describe, expect, it } from "vitest";
import { AVATAR_COLOURS, avatarColour, barHeights, initials, ringDash, share, sparkline } from "../src/kit-math";

describe("graphics kit maths (B4 slice 0)", () => {
  it("writes initials as the canvas does", () => {
    expect(initials("Developer 1")).toBe("D1");
    expect(initials("Developer 12")).toBe("D12");
    expect(initials("Michael Malati")).toBe("MM");
    expect(initials("Michael Malati", 1)).toBe("M");
    expect(initials("support")).toBe("S");
    expect(initials("  ana   de la cruz ")).toBe("AD");
    expect(initials("")).toBe("?");
    expect(initials("Émile Zola")).toBe("ÉZ");
  });

  it("gives each person one colour from the canvas palette, always the same", () => {
    const a = avatarColour("user-1");
    expect(AVATAR_COLOURS).toContain(a);
    expect(avatarColour("user-1")).toBe(a);
    const seen = new Set(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].map(avatarColour));
    expect(seen.size).toBeGreaterThan(2);
  });

  it("draws a sparkline in the canvas box: 3 px in, highest 5 px from the top, lowest 4 px from the bottom", () => {
    const g = sparkline([1, 3, 5, 1, 1]);
    expect(g.line).toBe("3.0,26.0 25.5,15.5 48.0,5.0 70.5,26.0 93.0,26.0"); // the canvas's own "Hours per day"
    expect(g.end).toEqual({ x: 93, y: 26 });
    expect(g.area.startsWith("3.0,30 ")).toBe(true);
    expect(g.area.endsWith(" 93.0,30")).toBe(true);
  });

  it("draws a flat, single, empty or broken series without breaking", () => {
    expect(sparkline([4, 4, 4]).line).toBe("3.0,15.5 48.0,15.5 93.0,15.5");
    expect(sparkline([7]).line).toBe("3.0,15.5 93.0,15.5");
    expect(sparkline([]).line).toBe("3.0,15.5 93.0,15.5");
    expect(sparkline([Number.NaN, 2]).line).toBe("3.0,26.0 93.0,5.0");
  });

  it("works out shares, rings and bars safely", () => {
    expect(share(148, 200)).toBe(0.74);
    expect(share(5, 0)).toBe(0);
    expect(share(-1, 10)).toBe(0);
    expect(share(30, 10)).toBe(1);
    expect(ringDash(0.82, 34.5)).toEqual({ drawn: 177.8, circumference: 216.8 }); // the canvas's own ring
    expect(ringDash(2, 10).drawn).toBe(ringDash(1, 10).circumference);
    expect(barHeights([4, 2, 0, -3], 100)).toEqual([100, 50, 0, 0]);
    expect(barHeights([0, 0], 100)).toEqual([0, 0]);
  });
});
