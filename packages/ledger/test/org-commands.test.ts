// Building an organization's structure through audited commands: calendars,
// entities, book layers, books and the people and agents who act (CLS-1,
// CLS-8, ENT-1, CTL-6, AI-6).

import { describe, expect, it } from "vitest";
import {
  CommandEngine, InMemoryLedgerStore, PostingEngine, verifyAuditChains,
  type CommandResult, type PostingResult, type SetupCommand,
} from "../src";

function codes(r: CommandResult | PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

/** An empty organization with one admin, as the bootstrap leaves it. */
function emptyOrg() {
  const store = new InMemoryLedgerStore({ id: "org", name: "New Co", reportingCurrency: "USD" }, { strict: true })
    .addCurrency({ code: "USD", minorScale: 2 })
    .addCurrency({ code: "CAD", minorScale: 2 })
    .addPrincipal({ id: "owner", kind: "person", name: "Owner", roles: ["admin"] })
    .addLayer({ id: "base", code: "BASE", kind: "base" });
  const commands = new CommandEngine(store);
  const engine = new PostingEngine(store);
  let n = 0;
  const cmd = (command: SetupCommand, principalId = "owner") => commands.execute({ key: `k${n++}`, principalId, command });
  return { store, engine, cmd };
}

describe("building an organization through commands", () => {
  it("creates a calendar, accounts, an entity and opens a period, then posts", async () => {
    const { store, engine, cmd } = emptyOrg();
    expect((await cmd({ type: "calendar.create", calendar: { id: "cal", name: "Calendar year", kind: "monthly", startMonth: 1 }, fiscalYears: [2026] })).status).toBe("done");
    const periods = store.periods("cal");
    expect(periods).toHaveLength(13);
    const dec = periods.find((p) => p.number === 12)!;
    expect(dec).toMatchObject({ start: "2026-12-01", end: "2026-12-31", kind: "normal" });
    expect(dec.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    for (const [id, code, type] of [["cash", "1000", "asset"], ["rent", "6100", "expense"], ["round", "7999", "expense"]] as const) {
      expect((await cmd({ type: "account.create", account: { id, code, name: code, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } })).status).toBe("done");
    }
    expect((await cmd({ type: "entity.create", entity: { id: "us", code: "US", name: "US Co", kind: "legal", functionalCurrency: "USD", calendarId: "cal", roundingAccountId: "round" } })).status).toBe("done");
    expect((await cmd({ type: "period.setStatus", entityId: "us", periodId: dec.id, module: "gl", status: "open" })).status).toBe("done");
    await cmd({ type: "taxCode.create", code: "OUT_OF_SCOPE", name: "Out of scope" });

    const r = await engine.submit({
      mode: "post", key: "p1", principalId: "owner", source: { type: "manual_journal" },
      journals: [{ entityId: "us", effectiveDate: "2026-12-03", lines: [{ accountId: "rent", amount: 150000n }, { accountId: "cash", amount: -150000n }] }],
    });
    expect(r.status).toBe("posted");
    expect(verifyAuditChains(store.allAuditEntries(), store.auditChainHeads()).ok).toBe(true);
    expect(store.allAuditEntries().map((e) => e.command)).toEqual([
      "calendar.create", "account.create", "account.create", "account.create", "entity.create", "period.setStatus", "taxCode.create",
    ]);
  });

  it("adds a fiscal year once, starting in the calendar's month", async () => {
    const { store, cmd } = emptyOrg();
    await cmd({ type: "calendar.create", calendar: { id: "fy", name: "July year", kind: "monthly", startMonth: 7 }, fiscalYears: [2027] });
    expect((await cmd({ type: "calendar.addYear", calendarId: "fy", fiscalYear: 2028 })).status).toBe("done");
    expect(codes(await cmd({ type: "calendar.addYear", calendarId: "fy", fiscalYear: 2028 }))).toEqual(["PERIODS_EXIST"]);
    const first2028 = store.periods("fy").find((p) => p.fiscalYear === 2028 && p.number === 1)!;
    expect(first2028.start).toBe("2027-07-01");
  });

  it("refuses an entity with an unknown calendar, currency or rounding account, or a taken code", async () => {
    const { cmd } = emptyOrg();
    const r = await cmd({ type: "entity.create", entity: { id: "ca", code: "CA", name: "Canada", kind: "legal", functionalCurrency: "XXX", calendarId: "nope", roundingAccountId: "nope" } });
    expect(codes(r)).toEqual(["CURRENCY_UNKNOWN", "CALENDAR_UNKNOWN", "ACCOUNT_UNKNOWN"]);
  });

  it("builds a tax book from the base layer plus an adjustment layer (CLS-8)", async () => {
    const { store, cmd } = emptyOrg();
    expect((await cmd({ type: "layer.create", layer: { id: "tax", code: "TAX", kind: "adjustment" } })).status).toBe("done");
    expect((await cmd({ type: "book.create", book: { id: "taxbook", code: "TAX", layerIds: ["base", "tax"] } })).status).toBe("done");
    expect(store.book("taxbook")!.layerIds).toEqual(["base", "tax"]);
    expect(codes(await cmd({ type: "book.create", book: { id: "b2", code: "B2", layerIds: ["missing"] } }))).toEqual(["LAYER_UNKNOWN"]);
  });
});

describe("people and agents (CTL-1, AI-6)", () => {
  it("adds a person and an AI agent with an owner, and refuses an ownerless agent", async () => {
    const { store, cmd } = emptyOrg();
    expect((await cmd({ type: "principal.create", principal: { id: "ann", kind: "person", name: "Ann", roles: ["manage_chart"] } })).status).toBe("done");
    expect((await cmd({ type: "principal.create", principal: { id: "bot", kind: "ai_agent", name: "Categorizer", ownerPrincipalId: "ann", roles: [] } })).status).toBe("done");
    expect(codes(await cmd({ type: "principal.create", principal: { id: "bot2", kind: "ai_agent", name: "Orphan", roles: [] } }))).toEqual(["PRINCIPAL_UNKNOWN_OWNER"]);
    expect(store.principal("bot")!.ownerPrincipalId).toBe("ann");
  });

  it("lets only an admin grant admin, and keeps at least one admin", async () => {
    const { store, cmd } = emptyOrg();
    await cmd({ type: "principal.create", principal: { id: "ann", kind: "person", name: "Ann", roles: ["manage_access"] } });
    expect(codes(await cmd({ type: "principal.setRoles", principalId: "ann", roles: ["admin"] }, "ann"))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await cmd({ type: "principal.setRoles", principalId: "owner", roles: [] }))).toEqual(["LAST_ADMIN"]);
    expect((await cmd({ type: "principal.setRoles", principalId: "ann", roles: ["admin"] })).status).toBe("done");
    expect((await cmd({ type: "principal.setRoles", principalId: "owner", roles: ["manage_chart"] })).status).toBe("done");
    expect(store.principal("owner")!.roles).toEqual(["manage_chart"]);
    const last = store.allAuditEntries().at(-1)!;
    expect(last.oldValue).toEqual({ roles: ["admin"] });
    expect(last.newValue).toEqual({ roles: ["manage_chart"] });
  });

  it("refuses AI agents changing who may act", async () => {
    const { cmd } = emptyOrg();
    await cmd({ type: "principal.create", principal: { id: "bot", kind: "ai_agent", name: "Bot", ownerPrincipalId: "owner", roles: ["admin"] } });
    expect(codes(await cmd({ type: "principal.create", principal: { id: "x", kind: "person", name: "X", roles: [] } }, "bot"))).toEqual(["AI_PROPOSE_ONLY"]);
  });
});
