// Each entity names the account its realized currency differences post to,
// and a settlement's difference posts there and nowhere else (#62; LED-9).

import { describe, expect, it } from "vitest";
import { CommandEngine, type CommandResult, type OpenItem, type PostingResult, type SetupCommand, type SettlementDraft } from "../src";
import { A, CLERK, MICHAEL, UK, US, journal, line, post, setup } from "./fixtures";

function codes(r: CommandResult | PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function world() {
  const s = setup();
  const commands = new CommandEngine(s.store);
  let n = 0;
  const cmd = (command: SetupCommand, principalId = MICHAEL) => commands.execute({ key: `c${n++}`, principalId, command });
  return { ...s, cmd };
}

const eur = (id: string): OpenItem => ({ id, entityId: UK, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "EUR", openedOn: "2026-12-01" });
const eurLine = (amount: bigint, extra: object = {}) => line(A.receivables, amount, { currency: "EUR", partyId: "party-1", ...extra });
/** A EUR invoice at 0.8350 settled by a EUR receipt at 0.8333: a 0.17 loss, posted to `account`. */
const settle = (key: string, account: string, type: SettlementDraft["type"] = "cash") => post(key, [
  journal([eurLine(10000n, { subledgerRecordId: `${key}-d` }), line(A.sales, -10000n, { currency: "EUR" })], { entityId: UK }),
  journal([line(A.eurBank, 10000n, { currency: "EUR", rate: "0.8333" }), eurLine(-10000n, { subledgerRecordId: `${key}-c`, rate: "0.8333" })], { entityId: UK }),
  journal([line(account, 0n, { functionalAmount: 17n, partyId: "party-1" }), eurLine(0n, { functionalAmount: -17n, subledgerRecordId: `${key}-d` })], { type: "settlement", entityId: UK }),
], { principalId: CLERK, source: { type: "money.in" }, openItems: [eur(`${key}-d`), eur(`${key}-c`)],
  settlements: [{ id: `${key}-st`, entityId: UK, type, debitItemId: `${key}-d`, creditItemId: `${key}-c`, amount: 10000n, functionalAmount: 8333n, date: "2026-12-03", differenceJournal: 2 }] });

describe("the entity's realized currency gain and loss account (#62, LED-9)", () => {
  it("is set when the entity is created, and must be an income or expense account that exists", async () => {
    const w = world();
    const entity = { id: "entity-fr", code: "FR", name: "FR SARL", kind: "legal" as const, functionalCurrency: "EUR", calendarId: "cal", roundingAccountId: A.rounding };
    expect(codes(await w.cmd({ type: "entity.create", entity: { ...entity, realizedFxAccountId: "acct-nope" } }))).toEqual(["ACCOUNT_UNKNOWN"]);
    expect(codes(await w.cmd({ type: "entity.create", entity: { ...entity, realizedFxAccountId: A.receivables } }))).toEqual(["ACCOUNT_INVALID"]);
    expect(codes(await w.cmd({ type: "entity.create", entity: { ...entity, realizedFxAccountId: A.cash } }))).toEqual(["ACCOUNT_INVALID"]);
    expect((await w.cmd({ type: "entity.create", entity: { ...entity, realizedFxAccountId: A.realizedFx } })).status).toBe("done");
    expect(w.store.entity("entity-fr")!.realizedFxAccountId).toBe(A.realizedFx);
  });

  it("is changed by entity.update, with the old and new values in the audit log", async () => {
    const w = world();
    expect(codes(await w.cmd({ type: "entity.update", entityId: "entity-nope", changes: { realizedFxAccountId: A.supplies } }))).toEqual(["ENTITY_UNKNOWN"]);
    expect(codes(await w.cmd({ type: "entity.update", entityId: UK, changes: { realizedFxAccountId: A.barrels } }))).toEqual(["ACCOUNT_INVALID"]);
    expect(codes(await w.cmd({ type: "entity.update", entityId: UK, changes: { realizedFxAccountId: A.supplies } }, CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { realizedFxAccountId: A.supplies } })).status).toBe("done");
    expect(w.store.entity(UK)).toMatchObject({ realizedFxAccountId: A.supplies, roundingAccountId: A.rounding, functionalCurrency: "GBP" });
    const entry = w.store.allAuditEntries().at(-1)!;
    expect([entry.command, entry.targetId, entry.oldValue, entry.newValue]).toEqual(["entity.update", UK, { realizedFxAccountId: A.realizedFx }, { realizedFxAccountId: A.supplies }]);
  });

  it("takes a settlement's currency difference, and no other account does", async () => {
    const w = world();
    // The review's case: a 0.17 loss booked to Sales.
    expect(codes(await w.engine.submit(settle("sales", A.sales)))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect(codes(await w.engine.submit(settle("supplies", A.supplies, "netting")))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect((await w.engine.submit(settle("fx", A.realizedFx))).status).toBe("posted");
    // The account follows the entity's setup.
    expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { realizedFxAccountId: A.supplies } })).status).toBe("done");
    expect(codes(await w.engine.submit(settle("old", A.realizedFx)))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect((await w.engine.submit(settle("new", A.supplies))).status).toBe("posted");
  });

  it("refuses a currency difference with a code when the entity has no such account", async () => {
    const w = world();
    expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { realizedFxAccountId: undefined } })).status).toBe("done");
    expect(w.store.entity(UK)!.realizedFxAccountId).toBeUndefined();
    const count = w.store.allJournals().length;
    expect(codes(await w.engine.submit(settle("none", A.realizedFx)))).toEqual(["REALIZED_FX_ACCOUNT_MISSING"]);
    expect(w.store.allJournals()).toHaveLength(count);
  });

  it("holds a deposit application to the document's own accounts or the entity's account", async () => {
    const w = world();
    // These items have no document, so only the entity's account will do.
    expect(codes(await w.engine.submit(settle("dep-sales", A.sales, "deposit")))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect((await w.engine.submit(settle("dep-fx", A.realizedFx, "deposit"))).status).toBe("posted");
  });
});

describe("a deposit is told from the ledger, not from the settlement's type (review of #83)", () => {
  it("finds the deposit behind an applied item an earlier request opened, and holds its gap by date", async () => {
    const w = world();
    w.store.addAccount({ id: "acct-2300", code: "2300", name: "Customer deposits", type: "liability", controlSubledger: "customer_deposits", statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1 });
    const item = (id: string, openedOn: string, extra: Partial<OpenItem> = {}): OpenItem => ({ ...eur(id), openedOn, ...extra });
    const deposit = (id: string) => item(id, "2026-12-16", { controlAccountId: "acct-2300", subledger: "customer_deposits" });
    const depLine = (amount: bigint, id: string) => line("acct-2300", amount, { currency: "EUR", rate: "0.8333", partyId: "party-1", subledgerRecordId: id });
    // Two deposits paid Dec 16 at 0.8333; invoices of Dec 3 and Dec 20 at 0.8350; no documents.
    const opened = await w.engine.submit(post("open", [
      journal([line(A.eurBank, 20000n, { currency: "EUR", rate: "0.8333" }), depLine(-10000n, "dep1"), depLine(-10000n, "dep2")], { entityId: UK, effectiveDate: "2026-12-16" }),
      journal([eurLine(10000n, { subledgerRecordId: "before", rate: "0.835" }), eurLine(10000n, { subledgerRecordId: "after", rate: "0.835" }), line(A.sales, -20000n, { currency: "EUR", rate: "0.835" })], { entityId: UK, effectiveDate: "2026-12-16" }),
    ], { principalId: CLERK, source: { type: "money.in" }, openItems: [deposit("dep1"), deposit("dep2"), item("before", "2026-12-03"), item("after", "2026-12-20")] }));
    expect(codes(opened)).toEqual([]);
    // Each deposit moved onto receivables at its own rate, in a request of its own.
    const moved = await w.engine.submit(post("move", [
      journal([depLine(10000n, "dep1"), eurLine(-10000n, { rate: "0.8333", subledgerRecordId: "moved1" }), depLine(10000n, "dep2"), eurLine(-10000n, { rate: "0.8333", subledgerRecordId: "moved2" })], { entityId: UK, effectiveDate: "2026-12-16" }),
    ], { principalId: CLERK, source: { type: "settlement.deposit" }, openItems: [item("moved1", "2026-12-16"), item("moved2", "2026-12-16")] }));
    expect(codes(moved)).toEqual([]);
    const apply = (key: string, target: string, source: string, account: string) => post(key, [
      journal([line(account, 0n, { functionalAmount: 17n, partyId: "party-1" }), eurLine(0n, { functionalAmount: -17n, subledgerRecordId: target })], { type: "settlement", entityId: UK, effectiveDate: "2026-12-20" }),
    ], { principalId: CLERK, source: { type: "settlement.deposit" }, settlements: [{ id: `st-${key}`, entityId: UK, type: "deposit", debitItemId: target, creditItemId: source, amount: 10000n, functionalAmount: 8333n, date: "2026-12-20", differenceJournal: 0 }] });
    // Paid after the Dec 3 invoice: a currency difference like any payment's.
    expect(codes(await w.engine.submit(apply("b-sales", "before", "moved1", A.sales)))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
    expect(codes(await w.engine.submit(apply("b-fx", "before", "moved1", A.realizedFx)))).toEqual([]);
    // Paid before the Dec 20 invoice: only the document's own income will do, and this item has no document.
    expect(codes(await w.engine.submit(apply("a-fx", "after", "moved2", A.realizedFx)))).toEqual(["SETTLEMENT_DIFFERENCE_INVALID"]);
  });
});

describe("entity.update changes only an entity's name and engine accounts (review of #83)", () => {
  it("refuses any other field with a code, and never creates an entity", async () => {
    const w = world();
    const before = w.store.entity(US)!;
    const count = w.store.entities().length;
    const r = await w.cmd({ type: "entity.update", entityId: US, changes: { functionalCurrency: "EUR", kind: "elimination" } as never });
    expect([codes(r), r.status === "refused" && r.errors[0]!.message]).toEqual([["ENTITY_FIELD_FIXED"], expect.stringContaining("functionalCurrency, kind")]);
    expect(codes(await w.cmd({ type: "entity.update", entityId: US, changes: { id: "entity-new", code: "XX", name: "New" } as never }))).toEqual(["ENTITY_FIELD_FIXED"]);
    expect([w.store.entity(US), w.store.entities().length, w.store.entity("entity-new")]).toEqual([before, count, undefined]);
    // The same journal still posts in dollars, and a manual journal still can't touch receivables.
    expect(codes(await w.engine.submit(post("ctl", [journal([line(A.receivables, 5000n), line(A.cash, -5000n)])])))).toContain("CONTROL_ACCOUNT");
  });

  it("refuses an empty change and an empty name, and changes the name", async () => {
    const w = world();
    expect(codes(await w.cmd({ type: "entity.update", entityId: US, changes: {} }))).toEqual(["ENTITY_INVALID"]);
    expect(codes(await w.cmd({ type: "entity.update", entityId: US, changes: { name: "  " } }))).toEqual(["ENTITY_INVALID"]);
    expect((await w.cmd({ type: "entity.update", entityId: US, changes: { name: "US Inc" } })).status).toBe("done");
    expect(w.store.entity(US)!.name).toBe("US Inc");
  });

  it("changes the rounding account, which then takes the engine's rounding line", async () => {
    const w = world();
    expect(codes(await w.cmd({ type: "entity.update", entityId: UK, changes: { roundingAccountId: undefined } as never }))).toEqual(["ACCOUNT_UNKNOWN"]);
    expect(codes(await w.cmd({ type: "entity.update", entityId: UK, changes: { roundingAccountId: A.cash } }))).toEqual(["ACCOUNT_INVALID"]);
    expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { roundingAccountId: A.realizedFx } })).status).toBe("done");
    expect(w.store.entity(UK)).toMatchObject({ roundingAccountId: A.realizedFx, realizedFxAccountId: A.realizedFx });
    // At 0.8350, EUR 0.02 is GBP 0.02 on each of two lines, but EUR 0.04 is GBP 0.03: a penny of rounding.
    const r = await w.engine.submit(post("round", [journal([
      line(A.eurBank, 2n, { currency: "EUR" }), line(A.eurBank, 2n, { currency: "EUR" }), line(A.sales, -4n, { currency: "EUR" }),
    ], { entityId: UK })], { principalId: CLERK }));
    if (r.status !== "posted") throw new Error(JSON.stringify(codes(r)));
    expect(w.store.journal(r.journalIds[0]!)!.lines.filter((l) => l.engineLine === "rounding").map((l) => l.accountId)).toEqual([A.realizedFx]);
  });
});

describe("setup refuses an engine account its line can't post to (review of #83)", () => {
  it("for the realized currency account and the rounding account alike", async () => {
    const w = world();
    const make = async (id: string, extra: object) => expect((await w.cmd({ type: "account.create", account: { id, code: id.slice(-4), name: id, type: "expense", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } })).status).toBe("done");
    await make("acct-stat", { statistical: true });
    await make("acct-euro", { fixedCurrency: "EUR" });
    await make("acct-pound", { fixedCurrency: "GBP" });
    const refused = [A.expenses, A.usOnly, A.retired, A.locked, A.rent, "acct-stat", "acct-euro", A.receivables, A.cash];
    for (const field of ["realizedFxAccountId", "roundingAccountId"] as const) {
      for (const id of refused) expect([field, id, codes(await w.cmd({ type: "entity.update", entityId: UK, changes: { [field]: id } }))]).toEqual([field, id, ["ACCOUNT_INVALID"]]);
      expect((await w.cmd({ type: "entity.update", entityId: UK, changes: { [field]: "acct-pound" } })).status).toBe("done");
    }
    // entity.create checks both the same way.
    const entity = { id: "entity-fr", code: "FR", name: "FR SARL", kind: "legal" as const, functionalCurrency: "EUR", calendarId: "cal", roundingAccountId: A.rounding };
    expect(codes(await w.cmd({ type: "entity.create", entity: { ...entity, roundingAccountId: "acct-pound" } }))).toEqual(["ACCOUNT_INVALID"]);
    expect(codes(await w.cmd({ type: "entity.create", entity: { ...entity, realizedFxAccountId: A.expenses } }))).toEqual(["ACCOUNT_INVALID"]);
    expect((await w.cmd({ type: "entity.create", entity: { ...entity, realizedFxAccountId: "acct-euro" } })).status).toBe("done");
  });
});
