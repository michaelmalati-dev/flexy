// Dimension defaults (DIM-3, DIM-5): an account's, for every entity or for one,
// and a person's own, each set replaced whole by an audited command.

import { describe, expect, it } from "vitest";
import { accountDimensionDefaults, CommandEngine, personDimensionDefaults, type CommandResult, type SetupCommand } from "../src";
import { A, BOT, CLERK, DEPT, MICHAEL, OPS_DEPT, OLD_DEPT, SALES_DEPT, UK, US, setup } from "./fixtures";

function world() {
  const { store } = setup();
  store.addPrincipal({ id: "p-chart", kind: "person", name: "Chart keeper", roles: ["manage_chart"] });
  store.addDimensionValue({ id: "dept-closed", dimensionId: DEPT, code: "CLOSED", name: "Closed", activeFrom: "2020-01-01", acceptsPostings: false, version: 1 });
  const commands = new CommandEngine(store);
  let n = 0;
  const run = (principalId: string, command: SetupCommand) => commands.execute({ key: `k${n++}`, principalId, command });
  return { store, run };
}

function codes(r: CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

describe("dimension defaults (DIM-3, DIM-5)", () => {
  it("an account's defaults for one entity come before its defaults for every entity", async () => {
    const { store, run } = world();
    expect((await run("p-chart", { type: "dimensionDefaults.set", accountId: A.supplies, values: { [DEPT]: OPS_DEPT } })).status).toBe("done");
    expect((await run("p-chart", { type: "dimensionDefaults.set", accountId: A.supplies, entityId: UK, values: { [DEPT]: SALES_DEPT } })).status).toBe("done");
    const s = await store.setup();
    expect(accountDimensionDefaults(s, A.supplies, US)).toEqual({ [DEPT]: OPS_DEPT });
    expect(accountDimensionDefaults(s, A.supplies, UK)).toEqual({ [DEPT]: SALES_DEPT });
    expect(accountDimensionDefaults(s, A.software, US)).toEqual({});
    // Replaced whole; an empty set removes it.
    await run("p-chart", { type: "dimensionDefaults.set", accountId: A.supplies, entityId: UK, values: {} });
    expect(accountDimensionDefaults(await store.setup(), A.supplies, UK)).toEqual({ [DEPT]: OPS_DEPT });
    const entry = store.allAuditEntries().filter((e) => e.command === "dimensionDefaults.set").at(-1)!;
    expect(entry).toMatchObject({ targetType: "dimensionDefaults", targetId: `account/${A.supplies}/${UK}`, oldValue: { [DEPT]: SALES_DEPT }, newValue: {} });
  });

  it("a person sets their own; someone who manages access sets anyone's", async () => {
    const { store, run } = world();
    expect((await run(CLERK, { type: "dimensionDefaults.set", principalId: CLERK, values: { [DEPT]: OPS_DEPT } })).status).toBe("done");
    expect(personDimensionDefaults(await store.setup(), CLERK)).toEqual({ [DEPT]: OPS_DEPT });
    expect(codes(await run(CLERK, { type: "dimensionDefaults.set", principalId: MICHAEL, values: { [DEPT]: OPS_DEPT } }))).toEqual(["NOT_AUTHORIZED"]);
    expect((await run(MICHAEL, { type: "dimensionDefaults.set", principalId: CLERK, values: { [DEPT]: SALES_DEPT } })).status).toBe("done");
    expect(codes(await run(BOT, { type: "dimensionDefaults.set", principalId: BOT, values: {} }))).toEqual(["AI_PROPOSE_ONLY"]);
  });

  it("refuses what a posting couldn't take, and needs manage_chart for an account", async () => {
    const { run } = world();
    expect(codes(await run(CLERK, { type: "dimensionDefaults.set", accountId: A.supplies, values: { [DEPT]: OPS_DEPT } }))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await run("p-chart", { type: "dimensionDefaults.set", accountId: A.supplies, values: { [DEPT]: "dept-closed" } }))).toEqual(["DIMENSION_DEFAULTS_INVALID"]);
    expect(codes(await run("p-chart", { type: "dimensionDefaults.set", accountId: A.usOnly, values: { [DEPT]: OPS_DEPT } }))).toEqual(["DIMENSION_NOT_ALLOWED"]);
    expect(codes(await run("p-chart", { type: "dimensionDefaults.set", accountId: A.supplies, values: { "dim-none": OPS_DEPT } }))).toEqual(["DIMENSION_UNKNOWN"]);
    expect(codes(await run("p-chart", { type: "dimensionDefaults.set", accountId: A.supplies, values: { [DEPT]: "fund-grant" } }))).toEqual(["DIMENSION_VALUE_UNKNOWN"]);
    expect(codes(await run("p-chart", { type: "dimensionDefaults.set", accountId: A.supplies, principalId: CLERK, values: {} }))).toEqual(["DIMENSION_DEFAULTS_INVALID"]);
    expect(codes(await run(MICHAEL, { type: "dimensionDefaults.set", principalId: CLERK, entityId: US, values: {} }))).toEqual(["DIMENSION_DEFAULTS_INVALID"]);
    expect(codes(await run(MICHAEL, { type: "dimensionDefaults.set", principalId: BOT, values: {} }))).toEqual(["PRINCIPAL_UNKNOWN"]);
    // A retired value still accepts postings before it retires; the posting checks its date.
    expect((await run("p-chart", { type: "dimensionDefaults.set", accountId: A.supplies, values: { [DEPT]: OLD_DEPT } })).status).toBe("done");
  });
});
