// An account's control flag (the subledger it belongs to) can't change, in
// either direction, once the account has posted lines or open items (#119;
// CLS-11). Otherwise the flag could be switched off, a line posted with no
// open item, and the flag switched back on.

import { describe, expect, it } from "vitest";
import { CommandEngine, checkInvariants, type CommandResult, type InMemoryLedgerStore, type OpenItem, type PostingResult, type SetupCommand } from "../src";
import { A, CLERK, MICHAEL, US, journal, line, post, setup, simple } from "./fixtures";

const codes = (r: CommandResult | PostingResult): string[] => (r.status === "refused" ? r.errors.map((e) => e.code) : []);
const LOCKED = (code: string) => ({
  code: "CONTROL_FLAG_LOCKED", field: "controlSubledger",
  message: `Account ${code} has posted lines or open items, so the subledger it belongs to can't change`,
});

function run(store: InMemoryLedgerStore) {
  const commands = new CommandEngine(store, { now: () => "2026-12-03T19:00:00.000Z" });
  let n = 0;
  return (command: SetupCommand) => commands.execute({ key: `cmd-${n++}`, principalId: MICHAEL, command });
}
const flag = (accountId: string, controlSubledger: string | undefined): SetupCommand =>
  ({ type: "account.update", accountId, changes: { controlSubledger } });
const item = (id: string, controlAccountId: string = A.receivables): OpenItem =>
  ({ id, entityId: US, partyId: "party-1", controlAccountId, subledger: "receivables", currency: "USD", openedOn: "2026-12-03" });

/** An invoice: receivables names its open item; sales takes the other side. */
const invoice = (key: string) => post(key, [journal([
  line(A.receivables, 10000n, { partyId: "party-1", subledgerRecordId: `item-${key}` }), line(A.sales, -10000n),
])], { principalId: CLERK, source: { type: "money.in" }, openItems: [item(`item-${key}`)] });

describe("an account's control flag is fixed once the account is in use (#119, CLS-11)", () => {
  it("refuses to switch the flag off on a control account with posted lines", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    expect((await engine.submit(invoice("inv"))).status).toBe("posted");
    const audit = store.allAuditEntries().length;
    const r = await cmd(flag(A.receivables, undefined));
    expect(r).toEqual({ status: "refused", errors: [LOCKED("1100")] });
    expect(store.account(A.receivables)!.controlSubledger).toBe("receivables");
    expect(store.account(A.receivables)!.version).toBe(1);
    expect(store.allAuditEntries()).toHaveLength(audit);
  });

  it("the issue's sequence stops at its first step: off, a line with no item, on", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    expect((await engine.submit(invoice("inv"))).status).toBe("posted");
    expect(codes(await cmd(flag(A.receivables, undefined)))).toEqual(["CONTROL_FLAG_LOCKED"]);
    // Still a control account, so the line with no item is still refused.
    const stray = await engine.submit(post("stray", [journal([line(A.receivables, 500n, { partyId: "party-1" }), line(A.sales, -500n)])], { principalId: CLERK, source: { type: "money.in" } }));
    expect(codes(stray)).toEqual(["SUBLEDGER_RECORD_MISSING"]);
    expect(checkInvariants(store)).toEqual([]);
  });

  it("refuses to switch the flag on, or to another subledger, on an account with posted lines", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    expect((await engine.submit(post("plain", [simple(700n)]))).status).toBe("posted");
    expect((await engine.submit(invoice("inv"))).status).toBe("posted");
    expect(await cmd(flag(A.cash, "receivables"))).toEqual({ status: "refused", errors: [LOCKED("1000")] });
    expect(await cmd(flag(A.receivables, "payables"))).toEqual({ status: "refused", errors: [LOCKED("1100")] });
    expect(store.account(A.cash)!.controlSubledger).toBeUndefined();
    expect(store.account(A.receivables)!.controlSubledger).toBe("receivables");
  });

  it("refuses on an account that has an open item and no line yet", async () => {
    const { store } = setup();
    const cmd = run(store);
    await store.commit({ entityIds: [], keys: [], journalIds: [], openItemIds: ["lone"] }, (tx) => tx.addOpenItem(item("lone", A.equity)));
    expect(await cmd(flag(A.equity, "receivables"))).toEqual({ status: "refused", errors: [LOCKED("3000")] });
  });

  it("allows the change, either way, on an account nothing has posted to, and postings follow the new flag", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    // Receivables off while unused: a plain line then posts to it.
    expect((await cmd(flag(A.receivables, undefined))).status).toBe("done");
    expect(store.account(A.receivables)!.controlSubledger).toBeUndefined();
    expect(store.allAuditEntries().at(-1)).toMatchObject({ command: "account.update", oldValue: { controlSubledger: "receivables" }, newValue: {} });
    // Equity on while unused: a line with no item is then refused.
    expect((await cmd(flag(A.equity, "payables"))).status).toBe("done");
    expect(store.account(A.equity)!.controlSubledger).toBe("payables");
    const stray = await engine.submit(post("stray", [journal([line(A.equity, 500n), line(A.cash, -500n)])], { principalId: CLERK, source: { type: "money.in" } }));
    expect(codes(stray)).toContain("SUBLEDGER_RECORD_MISSING");
    // Once the line is there, the flag stays as it is.
    expect((await engine.submit(post("plain", [journal([line(A.receivables, 500n), line(A.cash, -500n)])]))).status).toBe("posted");
    expect(codes(await cmd(flag(A.receivables, "receivables")))).toEqual(["CONTROL_FLAG_LOCKED"]);
  });

  it("other changes to an account in use still go through, with the flag restated or left out", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    expect((await engine.submit(invoice("inv"))).status).toBe("posted");
    expect((await cmd({ type: "account.update", accountId: A.receivables, changes: { name: "Trade receivables" } })).status).toBe("done");
    expect((await cmd({ type: "account.update", accountId: A.receivables, changes: { name: "Trade debtors", controlSubledger: "receivables" } })).status).toBe("done");
    expect(store.account(A.receivables)).toMatchObject({ name: "Trade debtors", controlSubledger: "receivables", version: 3 });
  });

  it("the store refuses the change too, as the database does, for a writer that skips the command", async () => {
    const { store, engine } = setup();
    expect((await engine.submit(invoice("inv"))).status).toBe("posted");
    const old = store.account(A.receivables)!;
    await expect(store.commit({ entityIds: [], keys: [], journalIds: [], orgLock: "exclusive" },
      (tx) => tx.applySetup({ kind: "account", account: { ...old, controlSubledger: undefined, version: old.version + 1 } })))
      .rejects.toThrow("CONTROL_FLAG_LOCKED: account 1100 has posted lines or open items; the subledger it belongs to can't change");
    expect(store.account(A.receivables)!.controlSubledger).toBe("receivables");
  });
});
