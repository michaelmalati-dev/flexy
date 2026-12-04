// Admin takeover of a period's lock (CLS-2; Michael's decision of Dec 3, 2026).
// period.reassignLock changes the holder of a closed period and nothing else.
// Only an admin person may run it, with a reason, and it starts a new lock
// epoch, so requests made against the old holder go stale.

import { describe, expect, it } from "vitest";
import { CommandEngine, verifyAuditChains, type CommandResult, type SetupCommand } from "../src";
import { BOT, CLERK, CONTROLLER, DEC, MICHAEL, TAXADJ, UK, US, setup } from "./fixtures";

const BASE = "layer-base";
function codes(r: CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function world() {
  const s = setup();
  const commands = new CommandEngine(s.store, { now: () => "2026-12-03T20:00:00.000Z" });
  let n = 0;
  const cmd = (command: SetupCommand, principalId = MICHAEL) => commands.execute({ key: `c${n++}`, principalId, command });
  s.store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["close_periods"] });
  s.store.addPrincipal({ id: CLERK, kind: "person", name: "Clerk", roles: ["close_periods"] });
  s.store.addPrincipal({ id: "p-new", kind: "person", name: "New closer", roles: ["close_periods"] });
  return { ...s, cmd };
}
const target = { entityId: US, periodId: DEC, module: "gl" };
const close = (lockHolderId?: string): SetupCommand => ({ type: "period.setStatus", ...target, status: "closed", lockHolderId });
const take = (lockHolderId: string, reason = "The controller has left the company"): SetupCommand => ({ type: "period.reassignLock", ...target, lockHolderId, reason });
const ask = (requestId: string): SetupCommand => ({ type: "period.requestReopen", requestId, ...target, status: "open", reason: "Late bill" });
const decide = (requestId: string): SetupCommand => ({ type: "period.decideReopen", requestId, decision: "approve" });

describe("period.reassignLock (CLS-2)", () => {
  it("moves the lock to the new holder, changes no status, and logs the reason with both holders", async () => {
    const { store, cmd } = world();
    await cmd(close(), CONTROLLER);
    const epoch = store.periodLockEpoch(US, DEC, "gl", BASE);
    const r = await cmd(take("p-new"));
    expect(r.status).toBe("done");
    expect(store.periodStatus(US, DEC, "gl", BASE)).toBe("closed");
    expect(store.periodLockHolder(US, DEC, "gl", BASE)).toBe("p-new");
    expect(store.periodLockEpoch(US, DEC, "gl", BASE)).toBe(epoch + 1);
    const entry = store.allAuditEntries().at(-1)!;
    expect(entry).toMatchObject({
      command: "period.reassignLock", principalId: MICHAEL, targetType: "periodStatus", scopeEntityId: US,
      oldValue: { status: "closed", lockHolderId: CONTROLLER },
      newValue: { status: "closed", lockHolderId: "p-new", reason: "The controller has left the company" },
    });
    expect(verifyAuditChains(store.allAuditEntries(), store.auditChainHeads()).ok).toBe(true);
    // The new holder reopens directly; the old one can't.
    expect(codes(await cmd({ type: "period.setStatus", ...target, status: "open" }, CONTROLLER))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
    expect((await cmd({ type: "period.setStatus", ...target, status: "open" }, "p-new")).status).toBe("done");
  });

  it("refuses anyone but an admin person", async () => {
    const { store, cmd } = world();
    await cmd(close(), CONTROLLER);
    store.addPrincipal({ id: "app-admin", kind: "app", name: "Admin app", roles: ["admin"] });
    expect(codes(await cmd(take("p-new"), CLERK))).toEqual(["NOT_AUTHORIZED"]); // close_periods isn't enough
    expect(codes(await cmd(take(CONTROLLER), CONTROLLER))).toEqual(["NOT_AUTHORIZED"]); // nor is being the holder
    expect(codes(await cmd(take("p-new"), "app-admin"))).toEqual(["NOT_AUTHORIZED"]); // an admin that isn't a person
    expect(codes(await cmd(take("p-new"), BOT))).toEqual(["AI_PROPOSE_ONLY"]);
    expect(store.periodLockHolder(US, DEC, "gl", BASE)).toBe(CONTROLLER);
  });

  it("refuses a blank reason", async () => {
    const { store, cmd } = world();
    await cmd(close(), CONTROLLER);
    for (const reason of ["", "   ", "\t\n"]) {
      const r = await cmd(take("p-new", reason));
      expect(codes(r)).toEqual(["REASON_REQUIRED"]);
      expect(r.status === "refused" ? r.errors[0]!.field : undefined).toBe("reason");
    }
    expect(store.periodLockHolder(US, DEC, "gl", BASE)).toBe(CONTROLLER);
  });

  it("refuses a new holder who isn't a person with close_periods or admin, or who holds the lock already", async () => {
    const { store, cmd } = world();
    await cmd(close(), CONTROLLER);
    store.addPrincipal({ id: "p-norole", kind: "person", name: "No role", roles: [] });
    expect(codes(await cmd(take("p-norole")))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await cmd(take(BOT)))).toEqual(["LOCK_HOLDER_NOT_PERSON"]); // it exists, but can't hold a lock (#98)
    expect(codes(await cmd(take("p-nobody")))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await cmd(take("")))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await cmd(take(CONTROLLER)))).toEqual(["LOCK_HOLDER_UNCHANGED"]);
    expect(store.periodLockHolder(US, DEC, "gl", BASE)).toBe(CONTROLLER);
    expect((await cmd(take(MICHAEL))).status).toBe("done"); // an admin may take it themselves
  });

  it("refuses while the period isn't closed, and for a period or entity that doesn't exist", async () => {
    const { store, cmd } = world();
    expect(codes(await cmd(take("p-new")))).toEqual(["PERIOD_NOT_CLOSED"]); // open
    await cmd({ type: "period.setStatus", ...target, status: "soft_closed" }, CONTROLLER);
    expect(codes(await cmd(take("p-new")))).toEqual(["PERIOD_NOT_CLOSED"]);
    expect(store.periodLockHolder(US, DEC, "gl", BASE)).toBeUndefined();
    expect(codes(await cmd({ ...take("p-new"), entityId: "nope" } as SetupCommand))).toEqual(["ENTITY_UNKNOWN"]);
    expect(codes(await cmd({ ...take("p-new"), periodId: "nope" } as SetupCommand))).toEqual(["PERIOD_NOT_FOUND"]);
  });

  it("makes a request against the old holder stale; the new holder approves a fresh one", async () => {
    const { store, cmd } = world();
    await cmd(close(), CONTROLLER);
    expect((await cmd(ask("r1"), CLERK)).status).toBe("done");
    expect((await cmd(take("p-new"))).status).toBe("done");
    expect(codes(await cmd(decide("r1"), CONTROLLER))).toEqual(["REOPEN_REQUEST_STALE"]);
    expect(codes(await cmd(decide("r1"), "p-new"))).toEqual(["REOPEN_REQUEST_STALE"]);
    expect(store.reopenRequest("r1")!.state).toBe("waiting");
    expect(store.periodStatus(US, DEC, "gl", BASE)).toBe("closed");
    expect((await cmd(ask("r2"), CLERK)).status).toBe("done");
    expect(store.reopenRequest("r2")!.lockHolderId).toBe("p-new");
    expect(codes(await cmd(decide("r2"), CONTROLLER))).toEqual(["NOT_LOCK_HOLDER"]);
    expect((await cmd(decide("r2"), "p-new")).status).toBe("done");
    expect(store.periodStatus(US, DEC, "gl", BASE)).toBe("open");
    expect(verifyAuditChains(store.allAuditEntries(), store.auditChainHeads()).ok).toBe(true);
  });

  it("is checked again under the locks: the admin de-roled, or the period reopened, after the first check", async () => {
    for (const [change, code] of [
      [(s: ReturnType<typeof world>["store"]) => s.addPrincipal({ id: MICHAEL, kind: "person", name: "Michael", roles: [] }), "NOT_AUTHORIZED"],
      [(s: ReturnType<typeof world>["store"]) => s.setPeriodStatus(US, DEC, "open"), "PERIOD_NOT_CLOSED"],
      [(s: ReturnType<typeof world>["store"]) => s.addPrincipal({ id: "p-new", kind: "person", name: "New closer", roles: [] }), "NOT_AUTHORIZED"],
    ] as const) {
      const { store, cmd } = world();
      await cmd(close(), CONTROLLER);
      const commit = store.commit.bind(store);
      let done = false;
      store.commit = (plan, work) => {
        if (!done) { done = true; change(store); }
        return commit(plan, work);
      };
      expect(codes(await cmd(take("p-new")))).toEqual([code]);
      expect(store.periodLockHolder(US, DEC, "gl", BASE)).not.toBe("p-new");
    }
  });

  it("replays a retried takeover, and takes the lock of a closed period that has no holder", async () => {
    const s = world();
    const commands = new CommandEngine(s.store);
    await s.cmd(close(), CONTROLLER);
    const req = { key: "take-1", principalId: MICHAEL, command: take("p-new") };
    expect(await commands.execute(req)).toMatchObject({ status: "done", replay: false });
    expect(await commands.execute(req)).toMatchObject({ status: "done", replay: true });
    // November was closed by the fixture with no holder recorded.
    const nov = { ...take("p-new"), periodId: "cal:2026:11" } as SetupCommand;
    expect((await s.cmd(nov)).status).toBe("done");
    expect(s.store.periodLockHolder(US, "cal:2026:11", "gl", BASE)).toBe("p-new");
  });

  // ---- Follow-ups from the review of #89 (#98) ----
  it("answers IDEMPOTENCY_CONFLICT when a takeover's key comes back with another reason or another new holder", async () => {
    const s = world();
    const commands = new CommandEngine(s.store);
    await s.cmd(close(), CONTROLLER);
    expect((await commands.execute({ key: "take-1", principalId: MICHAEL, command: take("p-new") })).status).toBe("done");
    expect(codes(await commands.execute({ key: "take-1", principalId: MICHAEL, command: take("p-new", "Another reason") }))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(codes(await commands.execute({ key: "take-1", principalId: MICHAEL, command: take(CLERK) }))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(s.store.periodLockHolder(US, DEC, "gl", BASE)).toBe("p-new");
    expect(s.store.allAuditEntries().filter((e) => e.command === "period.reassignLock")).toHaveLength(1);
  });

  it("keeps the reason trimmed in the audit entry", async () => {
    const { store, cmd } = world();
    await cmd(close(), CONTROLLER);
    expect((await cmd(take("p-new", "  The controller has left \n"))).status).toBe("done");
    expect(store.allAuditEntries().at(-1)!.newValue).toEqual({ status: "closed", lockHolderId: "p-new", reason: "The controller has left" });
  });

  it("refuses a reason with no visible characters, and takes one with some", async () => {
    const { store, cmd } = world();
    await cmd(close(), CONTROLLER);
    // A zero-width space; joiners and a byte-order mark among spaces; a word joiner and a soft hyphen; a Hangul filler; a Mongolian vowel separator.
    // Marks with no letter to sit on: combining acutes, a combining low line, a virama, an enclosing circle (review of #122).
    // Characters drawn as nothing: a Braille blank, a musical null notehead.
    for (const reason of ["\u200b", " \u200b\u200d\ufeff ", "\u2060\u00ad", "\u3164", "\u180e", "\u0301\u0301\u0301", "\u0332", "\u094d", "\u20dd", "\u2800", "\u{1d159}"]) {
      const r = await cmd(take("p-new", reason));
      expect([JSON.stringify(reason), codes(r), r.status === "refused" ? r.errors[0]!.field : undefined]).toEqual([JSON.stringify(reason), ["REASON_REQUIRED"], "reason"]);
    }
    expect(store.periodLockHolder(US, DEC, "gl", BASE)).toBe(CONTROLLER);
    // A letter with its accent, as one character or two, is visible.
    expect((await cmd(take("p-new", "\u200bLeft\u200b"))).status).toBe("done");
    expect((await cmd(take(CLERK, "e\u0301"))).status).toBe("done");
  });

  it("refuses an admin that is an app, an API client, a rule or a system job, and an admin AI agent", async () => {
    const { store, cmd } = world();
    await cmd(close(), CONTROLLER);
    for (const kind of ["app", "api_client", "rule", "system_job"] as const) {
      store.addPrincipal({ id: `admin-${kind}`, kind, name: `Admin ${kind}`, roles: ["admin", "close_periods"] });
      expect([kind, codes(await cmd(take("p-new"), `admin-${kind}`))]).toEqual([kind, ["NOT_AUTHORIZED"]]);
    }
    store.addPrincipal({ id: "admin-agent", kind: "ai_agent", name: "Admin agent", ownerPrincipalId: MICHAEL, roles: ["admin"] });
    expect(codes(await cmd(take("p-new"), "admin-agent"))).toEqual(["AI_PROPOSE_ONLY"]);
    expect([store.periodLockHolder(US, DEC, "gl", BASE), store.allAuditEntries().filter((e) => e.command === "period.reassignLock")]).toEqual([CONTROLLER, []]);
  });

  it("tells a close or a takeover that names an app or an agent that it can't hold a lock, and one that names nobody that it's unknown", async () => {
    const { store, cmd } = world();
    store.addPrincipal({ id: "app-sync", kind: "app", name: "Sync app", roles: ["close_periods", "admin"] });
    for (const holder of ["app-sync", BOT]) expect(codes(await cmd(close(holder), CONTROLLER))).toEqual(["LOCK_HOLDER_NOT_PERSON"]);
    expect(codes(await cmd(close("p-nobody"), CONTROLLER))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(store.periodStatus(US, DEC, "gl", BASE)).toBe("open");
    await cmd(close(), CONTROLLER);
    for (const holder of ["app-sync", BOT]) expect(codes(await cmd(take(holder)))).toEqual(["LOCK_HOLDER_NOT_PERSON"]);
    expect(codes(await cmd(take("p-nobody")))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(store.periodLockHolder(US, DEC, "gl", BASE)).toBe(CONTROLLER);
  });

  it("leaves every other module, entity and layer as it was: status, holder and epoch", async () => {
    const { store, cmd } = world();
    // Receivables closes first, under its own holder; the UK's ledger and the US tax layer close under theirs.
    expect((await cmd({ type: "period.setStatus", ...target, module: "receivables", status: "closed" }, CLERK)).status).toBe("done");
    expect((await cmd({ type: "period.setStatus", entityId: UK, periodId: DEC, module: "gl", status: "closed" }, CLERK)).status).toBe("done");
    expect((await cmd({ type: "period.setStatus", ...target, layerId: TAXADJ, status: "closed" }, CLERK)).status).toBe("done");
    expect((await cmd(close(), CONTROLLER)).status).toBe("done");
    const others = [[US, "receivables", BASE], [UK, "gl", BASE], [US, "gl", TAXADJ], [UK, "receivables", BASE], [US, "payables", BASE]] as const;
    const state = () => others.map(([e, m, l]) => [e, m, l, store.periodStatus(e, DEC, m, l), store.periodLockHolder(e, DEC, m, l), store.periodLockEpoch(e, DEC, m, l)]);
    const before = state();
    expect(before.slice(0, 3).map((x) => [x[3], x[4]])).toEqual([["closed", CLERK], ["closed", CLERK], ["closed", CLERK]]);
    const epoch = store.periodLockEpoch(US, DEC, "gl", BASE);
    expect((await cmd(take("p-new"))).status).toBe("done");
    expect(state()).toEqual(before);
    expect([store.periodStatus(US, DEC, "gl", BASE), store.periodLockHolder(US, DEC, "gl", BASE), store.periodLockEpoch(US, DEC, "gl", BASE)]).toEqual(["closed", "p-new", epoch + 1]);
  });
});
