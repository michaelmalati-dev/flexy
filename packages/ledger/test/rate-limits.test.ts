// Rates must fit the numeric(30, 12) columns exactly, so memory and Postgres
// post and hash the same journal (LED-2, LED-9). Review finding #27, and L4
// of #28 (a malformed stated rate is refused, not thrown).

import { describe, expect, it } from "vitest";
import {
  CommandEngine, RATE_MAX_INTEGER_DIGITS, RATE_MAX_SCALE, rateProblem, verifyChains,
  type CommandResult, type PostingResult, type SetupCommand,
} from "../src";
import { A, MICHAEL, UK, journal, line, post, setup } from "./fixtures";

function codes(r: PostingResult | CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

const eurAt = (rate: string) => journal([
  line(A.software, 120000n, { currency: "EUR", rate }),
  line(A.eurBank, -120000n, { currency: "EUR", rate }),
], { entityId: UK });

describe("rate limits shared by both stores (LED-9, #27)", () => {
  it("are 12 decimals and 17 integer digits, the most numeric(30, 12) holds safely", () => {
    expect(RATE_MAX_SCALE).toBe(12);
    expect(RATE_MAX_INTEGER_DIGITS).toBe(17);
    expect(rateProblem("0.835000000001")).toBeUndefined();
    expect(rateProblem("0.8350000000000")).toBeUndefined(); // trailing zeros store exactly
    expect(rateProblem("99999999999999999")).toBeUndefined();
    expect(rateProblem("0.8350000000001")).toBeDefined();
    expect(rateProblem("100000000000000000")).toBeDefined();
    for (const bad of ["0", "0.000", "-1", "abc", "1e3", "", " 1", "1."]) expect(rateProblem(bad)).toBeDefined();
  });

  it("refuses a stated rate with 13 decimals (the review's scenario), and posts one with 12", async () => {
    const { store, engine } = setup();
    expect(codes(await engine.submit(post("k13", [eurAt("0.8350000000001")])))).toEqual(["RATE_INVALID", "RATE_INVALID"]);
    const r = await engine.submit(post("k12", [eurAt("0.835000000001")]));
    expect(r.status).toBe("posted");
    expect(verifyChains(store.allJournals(), store.chainHeads()).ok).toBe(true);
  });

  it("refuses a stated rate of 18 or more integer digits", async () => {
    const { engine } = setup();
    expect(codes(await engine.submit(post("k", [eurAt("100000000000000000")])))).toEqual(["RATE_INVALID", "RATE_INVALID"]);
  });

  it("refuses rate.add beyond the limits", async () => {
    const { store } = setup();
    const commands = new CommandEngine(store, { now: () => "2026-12-03T20:00:00.000Z" });
    const cmd = (key: string, command: SetupCommand) => commands.execute({ key, principalId: MICHAEL, command });
    const rate = { from: "JPY", to: "GBP", date: "2026-12-01", type: "daily" as const, rate: "0.0052000000001", source: "test" };
    expect(codes(await cmd("c1", { type: "rate.add", rate }))).toEqual(["RATE_INVALID"]);
    expect(codes(await cmd("c2", { type: "rate.add", rate: { ...rate, rate: "100000000000000000" } }))).toEqual(["RATE_INVALID"]);
    expect((await cmd("c3", { type: "rate.add", rate: { ...rate, rate: "0.005200000001" } })).status).toBe("done");
  });
});

describe("a malformed stated rate is refused with the other errors, never thrown (LED-1, #28 L4)", () => {
  for (const rate of ["abc", "1e3", "0", "0.00"]) {
    it(`refuses "${rate}"`, async () => {
      const { engine } = setup();
      const r = await engine.submit(post(`k-${rate}`, [eurAt(rate)]));
      expect(codes(r)).toEqual(["RATE_INVALID", "RATE_INVALID"]);
    });
  }
});
