// Tax-code rates share the rate limits (12 decimals, no whitespace) and are
// stored normalized, so memory and Postgres hold the same text (#55, LED-15).

import { describe, expect, it } from "vitest";
import { CommandEngine, type CommandResult, type SetupCommand } from "../src";
import { A, MICHAEL, setup } from "./fixtures";

function codes(r: CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

function commands() {
  const s = setup();
  const engine = new CommandEngine(s.store, { now: () => "2026-12-03T20:00:00.000Z" });
  let n = 0;
  const cmd = (command: SetupCommand) => engine.execute({ key: `c${n++}`, principalId: MICHAEL, command });
  return { ...s, cmd };
}
const code = (rate: string): SetupCommand => ({
  type: "taxCode.create", code: `T${rate.length}${rate.trim()}`, name: "Tax", kind: "taxable",
  components: [{ id: "c", name: "C", authority: "State", accountId: A.software, rates: [{ from: "2026-01-01", rate }] }],
});

describe("tax-code rate limits (#55)", () => {
  it("refuses a component rate with 13 decimals, and accepts 12", async () => {
    const { cmd } = commands();
    expect(codes(await cmd(code("0.0625000000001")))).toEqual(["TAX_CODE_INVALID"]);
    expect((await cmd(code("0.062500000001"))).status).toBe("done");
  });

  it("refuses whitespace around a rate", async () => {
    const { cmd } = commands();
    for (const rate of [" 0.0625", "0.0625 ", "0. 0625"]) expect(codes(await cmd(code(rate)))).toEqual(["TAX_CODE_INVALID"]);
  });

  it("applies the same limit to taxCode.addRate and the recoverable share", async () => {
    const { cmd } = commands();
    expect((await cmd(code("0.0625"))).status).toBe("done");
    const add = (rate: string, from: string): SetupCommand => ({ type: "taxCode.addRate", code: "T60.0625", componentId: "c", from, rate });
    expect(codes(await cmd(add("0.0700000000001", "2027-01-01")))).toEqual(["TAX_RATE_INVALID"]);
    expect(codes(await cmd(add(" 0.07", "2027-01-01")))).toEqual(["TAX_RATE_INVALID"]);
    expect((await cmd(add("0.07", "2027-01-01"))).status).toBe("done");
    const rec: SetupCommand = { type: "taxCode.create", code: "REC", name: "R", kind: "taxable", components: [{ id: "c", name: "C", authority: "State", accountId: A.software, recoverable: "0.5000000000001", rates: [{ from: "2026-01-01", rate: "0.2" }] }] };
    expect(codes(await cmd(rec))).toEqual(["TAX_CODE_INVALID"]);
  });

  it("stores rates normalized, as Postgres reads them back", async () => {
    const { store, cmd } = commands();
    expect((await cmd(code("0.06250"))).status).toBe("done");
    expect(store.taxCode("T70.06250")!.components[0]!.rates[0]!.rate).toBe("0.0625");
    expect((await cmd({ type: "rate.add", rate: { from: "JPY", to: "GBP", date: "2026-12-01", type: "daily", rate: "0.005200", source: "test" } })).status).toBe("done");
    expect(store.rate("JPY", "GBP", "2026-12-01")!.rate).toBe("0.0052");
  });

  it("normalizes rate text when a tax code is loaded into the store, as for rows stored before the commands did", () => {
    const { store } = commands();
    store.addTaxCode("OLD", { name: "Old", kind: "taxable", components: [
      { id: "c", name: "C", authority: "State", accountId: A.software, recoverable: "0.50", rates: [{ from: "2026-01-01", rate: "0.06250" }, { from: "2027-01-01", rate: "0.070000000000" }] }] });
    const c = store.taxCode("OLD")!.components[0]!;
    expect(c.rates.map((r) => r.rate)).toEqual(["0.0625", "0.07"]);
    expect(c.recoverable).toBe("0.5");
  });
});
