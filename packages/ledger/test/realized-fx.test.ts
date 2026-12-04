// Each entity names the account its realized currency differences post to,
// and a settlement's difference posts there and nowhere else (#62; LED-9).

import { describe, expect, it } from "vitest";
import { CommandEngine, type CommandResult, type OpenItem, type PostingResult, type SetupCommand, type SettlementDraft } from "../src";
import { A, CLERK, MICHAEL, UK, journal, line, post, setup } from "./fixtures";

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
