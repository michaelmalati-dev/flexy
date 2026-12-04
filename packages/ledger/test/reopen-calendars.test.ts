// Reopening a closed period needs its lock holder (CLS-2), and week-based
// fiscal calendars (CLS-1).

import { describe, expect, it } from "vitest";
import {
  buildWeekCalendar, CommandEngine, InMemoryLedgerStore, PostingEngine, postingsWhileReopened, verifyAuditChains,
  type CommandResult, type SetupCommand,
} from "../src";
import { CLERK, CONTROLLER, DEC, MICHAEL, US, post, setup, simple } from "./fixtures";

function codes(r: CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

function withCommands() {
  const s = setup();
  // The controller can close periods; the clerk can only ask.
  s.store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["close_periods"] });
  s.store.addPrincipal({ id: CLERK, kind: "person", name: "Clerk", roles: ["close_periods"] });
  // One clock for postings and commands, as in production.
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 20, 12, 0, tick++)).toISOString();
  const commands = new CommandEngine(s.store, { now });
  let n = 0;
  const cmd = (command: SetupCommand, principalId = MICHAEL) => commands.execute({ key: `c${n++}`, principalId, command });
  return { store: s.store, engine: new PostingEngine(s.store, { now }), cmd };
}

const close = (lockHolderId?: string): SetupCommand =>
  ({ type: "period.setStatus", entityId: US, periodId: DEC, module: "gl", status: "closed", lockHolderId });
const reopen: SetupCommand = { type: "period.setStatus", entityId: US, periodId: DEC, module: "gl", status: "open" };

describe("lock holders (CLS-1, CLS-2)", () => {
  it("makes the closer the lock holder, and lets only them reopen directly", async () => {
    const { store, cmd } = withCommands();
    expect((await cmd(close(), CONTROLLER)).status).toBe("done");
    expect(store.periodLockHolder(US, DEC, "gl", "layer-base")).toBe(CONTROLLER);
    expect(codes(await cmd(reopen, MICHAEL))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]); // even an admin
    expect((await cmd(reopen, CONTROLLER)).status).toBe("done");
    expect(store.periodLockHolder(US, DEC, "gl", "layer-base")).toBeUndefined();
  });

  it("can name someone else, such as the client's accountant, as lock holder", async () => {
    const { store, cmd } = withCommands();
    expect((await cmd(close(CONTROLLER), MICHAEL)).status).toBe("done");
    expect(store.periodLockHolder(US, DEC, "gl", "layer-base")).toBe(CONTROLLER);
    expect(codes(await cmd(close("p-bot"), CONTROLLER))).toEqual(["LOCK_HOLDER_NOT_PERSON"]); // an AI agent can't hold a lock (#98)
  });

  it("refuses a re-close by anyone but the lock holder, so the lock can't be taken over (#24)", async () => {
    const { store, cmd } = withCommands();
    expect((await cmd(close(), CONTROLLER)).status).toBe("done");
    expect(codes(await cmd(reopen, CLERK))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
    // Re-closing, with or without naming a holder, would hand the clerk the lock.
    expect(codes(await cmd(close(), CLERK))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
    expect(codes(await cmd(close(CLERK), CLERK))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
    expect(codes(await cmd(close(MICHAEL), CLERK))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
    expect(store.periodLockHolder(US, DEC, "gl", "layer-base")).toBe(CONTROLLER);
    expect(codes(await cmd(reopen, CLERK))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("closed");
  });

  it("lets the lock holder hand the lock to another person by re-closing", async () => {
    const { store, cmd } = withCommands();
    expect((await cmd(close(), CONTROLLER)).status).toBe("done");
    expect((await cmd(close(MICHAEL), CONTROLLER)).status).toBe("done");
    expect(store.periodLockHolder(US, DEC, "gl", "layer-base")).toBe(MICHAEL);
    expect(codes(await cmd(reopen, CONTROLLER))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
    expect((await cmd(reopen, MICHAEL)).status).toBe("done");
  });
});

describe("reopen requests (CLS-2)", () => {
  it("reopens when the lock holder approves, and the report lists what posted meanwhile", async () => {
    const { store, engine, cmd } = withCommands();
    await engine.submit(post("before", [simple(100n)]));
    await cmd(close(), CONTROLLER);
    const ask: SetupCommand = { type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "Late vendor invoice" };
    expect((await cmd(ask, CLERK)).status).toBe("done");
    expect(store.reopenRequest("r1")).toMatchObject({ state: "waiting", lockHolderId: CONTROLLER, requestedBy: CLERK });

    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, MICHAEL))).toEqual(["NOT_LOCK_HOLDER"]);
    expect((await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER)).status).toBe("done");
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("open");
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER))).toEqual(["REOPEN_NOT_WAITING"]);

    const late = await engine.submit(post("late", [simple(250n)]));
    expect(late.status).toBe("posted");
    await cmd(close(), CONTROLLER);
    await engine.submit(post("after", [simple(999n)])); // refused: closed again

    const windows = postingsWhileReopened(store.allJournals(), store.allAuditEntries(), US, DEC);
    expect(windows).toHaveLength(1);
    expect(windows[0]!.closedAgainAt).toBeDefined();
    expect(windows[0]!.journals.map((j) => j.lines[0]!.functionalAmount)).toEqual([250n]);
    expect(verifyAuditChains(store.allAuditEntries(), store.auditChainHeads()).ok).toBe(true);
  });

  it("keeps the period closed when the lock holder rejects", async () => {
    const { store, cmd } = withCommands();
    await cmd(close(), CONTROLLER);
    await cmd({ type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "Typo" }, CLERK);
    expect((await cmd({ type: "period.decideReopen", requestId: "r1", decision: "reject" }, CONTROLLER)).status).toBe("done");
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("closed");
    expect(store.reopenRequest("r1")!.state).toBe("rejected");
  });

  it("refuses a request whose lock holder has since handed the lock on: the former holder can't reopen (#55)", async () => {
    const { store, cmd } = withCommands();
    await cmd(close(), CONTROLLER);
    expect((await cmd({ type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" }, CLERK)).status).toBe("done");
    // The controller hands the lock to Michael by re-closing.
    expect((await cmd(close(MICHAEL), CONTROLLER)).status).toBe("done");
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER))).toEqual(["REOPEN_REQUEST_STALE"]);
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, MICHAEL))).toEqual(["REOPEN_REQUEST_STALE"]);
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("closed");
    // A new request goes to the new holder.
    expect((await cmd({ type: "period.requestReopen", requestId: "r2", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" }, CLERK)).status).toBe("done");
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r2", decision: "approve" }, CONTROLLER))).toEqual(["NOT_LOCK_HOLDER"]);
    expect((await cmd({ type: "period.decideReopen", requestId: "r2", decision: "approve" }, MICHAEL)).status).toBe("done");
  });

  it("refuses a request decided after the period was reopened and closed again by someone else (#55)", async () => {
    const { store, cmd } = withCommands();
    await cmd(close(), CONTROLLER);
    await cmd({ type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" }, CLERK);
    await cmd(reopen, CONTROLLER);
    await cmd(close(), MICHAEL); // Michael now holds the lock
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER))).toEqual(["REOPEN_REQUEST_STALE"]);
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("closed");
  });

  it("makes a request stale when the lock is handed away and back: A to B to A (#55)", async () => {
    const { store, cmd } = withCommands();
    await cmd(close(), CONTROLLER);
    await cmd({ type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" }, CLERK);
    expect((await cmd(close(MICHAEL), CONTROLLER)).status).toBe("done");
    expect((await cmd(close(CONTROLLER), MICHAEL)).status).toBe("done");
    // The controller holds the lock again, but it isn't the lock the request was made against.
    expect(store.periodLockHolder(US, DEC, "gl", "layer-base")).toBe(CONTROLLER);
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER))).toEqual(["REOPEN_REQUEST_STALE"]);
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "reject" }, CONTROLLER))).toEqual(["REOPEN_REQUEST_STALE"]);
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("closed");
    expect(store.reopenRequest("r1")!.state).toBe("waiting");
  });

  it("makes a request stale when its own holder reopens and closes the period again (#55)", async () => {
    const { store, cmd } = withCommands();
    await cmd(close(), CONTROLLER);
    await cmd({ type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" }, CLERK);
    expect((await cmd(reopen, CONTROLLER)).status).toBe("done");
    expect((await cmd(close(), CONTROLLER)).status).toBe("done");
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER))).toEqual(["REOPEN_REQUEST_STALE"]);
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("closed");
    // A request made against the new close is decided as usual.
    await cmd({ type: "period.requestReopen", requestId: "r2", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" }, CLERK);
    expect((await cmd({ type: "period.decideReopen", requestId: "r2", decision: "approve" }, CONTROLLER)).status).toBe("done");
  });

  it("keeps a request alive when the holder re-closes without changing anything", async () => {
    const { cmd } = withCommands();
    await cmd(close(), CONTROLLER);
    await cmd({ type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" }, CLERK);
    expect((await cmd(close(CONTROLLER), CONTROLLER)).status).toBe("done");
    expect((await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER)).status).toBe("done");
  });

  it("refuses a decision by a lock holder who no longer holds close_periods (#55)", async () => {
    const { store, cmd } = withCommands();
    await cmd(close(), CONTROLLER);
    await cmd({ type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" }, CLERK);
    expect((await cmd({ type: "principal.setRoles", principalId: CONTROLLER, roles: [] })).status).toBe("done");
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "reject" }, CONTROLLER))).toEqual(["NOT_AUTHORIZED"]);
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("closed");
    // With the role back, the same holder decides.
    expect((await cmd({ type: "principal.setRoles", principalId: CONTROLLER, roles: ["close_periods"] })).status).toBe("done");
    expect((await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER)).status).toBe("done");
  });

  it("checks the role again under the locks: a holder de-roled after the first check can't decide", async () => {
    const { store, cmd } = withCommands();
    await cmd(close(), CONTROLLER);
    await cmd({ type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" }, CLERK);
    // The role goes inside commit, after the command was authorized and before its work runs.
    const commit = store.commit.bind(store);
    let done = false;
    store.commit = (plan, work) => {
      if (!done) { done = true; store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: [] }); }
      return commit(plan, work);
    };
    expect(codes(await cmd({ type: "period.decideReopen", requestId: "r1", decision: "approve" }, CONTROLLER))).toEqual(["NOT_AUTHORIZED"]);
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("closed");
  });

  it("refuses to name a lock holder who couldn't reopen: they need close_periods or admin", async () => {
    const { store, cmd } = withCommands();
    store.addPrincipal({ id: "p-outsider", kind: "person", name: "Outsider", roles: [] });
    expect(codes(await cmd(close("p-outsider"), CONTROLLER))).toEqual(["NOT_AUTHORIZED"]);
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("open");
    expect((await cmd(close(MICHAEL), CONTROLLER)).status).toBe("done"); // an admin can hold it
  });

  it("refuses a close that names an empty lock holder: a closed period always has one (#69 review)", async () => {
    const { store, cmd } = withCommands();
    const r = await cmd(close(""), CONTROLLER);
    expect(codes(r)).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(r.status === "refused" ? r.errors[0]!.field : undefined).toBe("lockHolderId");
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("open");
  });

  it("the memory store refuses a lock epoch that doesn't rise, as the database does (#69 review)", () => {
    const { store } = withCommands();
    store.setPeriodStatus(US, DEC, "closed", "gl", "layer-base", CONTROLLER); // no epoch given: it rises by one
    const epoch = store.periodLockEpoch(US, DEC, "gl", "layer-base");
    // A change of status or holder at the same epoch.
    expect(() => store.setPeriodStatus(US, DEC, "open", "gl", "layer-base", undefined, epoch)).toThrow(/^LOCK_EPOCH: a change/);
    expect(() => store.setPeriodStatus(US, DEC, "closed", "gl", "layer-base", MICHAEL, epoch)).toThrow(/^LOCK_EPOCH: a change/);
    // An epoch that goes down, even with nothing else changed.
    expect(() => store.setPeriodStatus(US, DEC, "closed", "gl", "layer-base", CONTROLLER, epoch - 1)).toThrow(/^LOCK_EPOCH: a period's lock epoch never goes down/);
    expect(store.periodStatus(US, DEC, "gl", "layer-base")).toBe("closed");
    expect(store.periodLockHolder(US, DEC, "gl", "layer-base")).toBe(CONTROLLER);
    expect(store.periodLockEpoch(US, DEC, "gl", "layer-base")).toBe(epoch);
    // Allowed: no change at the same epoch, and a change at a higher one.
    store.setPeriodStatus(US, DEC, "closed", "gl", "layer-base", CONTROLLER, epoch);
    store.setPeriodStatus(US, DEC, "open", "gl", "layer-base", undefined, epoch + 1);
    // A row's first status may carry any epoch: that is how stored rows are loaded.
    store.setPeriodStatus(US, "cal:2027:3", "open", "gl", "layer-base", undefined, 0);
    expect(store.periodLockEpoch(US, "cal:2027:3", "gl", "layer-base")).toBe(0);
  });

  it("refuses a request for a period that isn't closed", async () => {
    const { cmd } = withCommands();
    const ask: SetupCommand = { type: "period.requestReopen", requestId: "r1", entityId: US, periodId: DEC, module: "gl", status: "open", reason: "x" };
    expect(codes(await cmd(ask, CLERK))).toEqual(["PERIOD_NOT_CLOSED"]);
  });
});

describe("week-based calendars (CLS-1)", () => {
  it("builds a 4-4-5 year with a 53rd week in the last period and an adjustment period", () => {
    const ps = buildWeekCalendar("c", "4-4-5", { fiscalYear: 2026, start: "2025-12-28", weeks: 53 });
    expect(ps).toHaveLength(13);
    expect(ps[0]).toMatchObject({ number: 1, start: "2025-12-28", end: "2026-01-24" });   // 4 weeks
    expect(ps[2]).toMatchObject({ number: 3, start: "2026-02-22", end: "2026-03-28" });   // 5 weeks
    expect(ps[11]).toMatchObject({ number: 12, end: "2027-01-02" });                       // 5 + 1 weeks
    expect(ps[12]).toMatchObject({ number: 13, kind: "adjustment", start: "2027-01-02", end: "2027-01-02" });
  });

  it("builds thirteen four-week periods plus a fourteenth for adjustments", () => {
    const ps = buildWeekCalendar("c", "13x4", { fiscalYear: 2027, start: "2026-01-04", weeks: 52 });
    expect(ps).toHaveLength(14);
    expect(ps[12]).toMatchObject({ number: 13, end: "2027-01-02" });
    expect(ps[13]!.kind).toBe("adjustment");
  });

  it("creates a week-based calendar by command and continues it the day after the last year ends", async () => {
    const store = new InMemoryLedgerStore({ id: "o", name: "Retail Co", reportingCurrency: "USD" })
      .addPrincipal({ id: "owner", kind: "person", name: "Owner", roles: ["admin"] })
      .addLayer({ id: "base", code: "BASE", kind: "base" });
    const commands = new CommandEngine(store);
    let n = 0;
    const cmd = (command: SetupCommand) => commands.execute({ key: `k${n++}`, principalId: "owner", command });

    expect(codes(await cmd({ type: "calendar.create", calendar: { id: "r", name: "Retail", kind: "4-5-4", startMonth: 1 }, fiscalYears: [2026] }))).toEqual(["CALENDAR_INVALID"]);
    expect(codes(await cmd({ type: "calendar.create", calendar: { id: "r", name: "Retail", kind: "4-5-4", startMonth: 1 }, weekYears: [
      { fiscalYear: 2026, start: "2026-02-01", weeks: 52 }, { fiscalYear: 2027, start: "2027-02-01", weeks: 52 },
    ] }))).toEqual(["CALENDAR_INVALID"]); // 2027 must start 2027-01-31
    expect((await cmd({ type: "calendar.create", calendar: { id: "r", name: "Retail", kind: "4-5-4", startMonth: 1 }, weekYears: [
      { fiscalYear: 2026, start: "2026-02-01", weeks: 52 },
    ] })).status).toBe("done");
    expect((await cmd({ type: "calendar.addYear", calendarId: "r", fiscalYear: 2027, weeks: 53 })).status).toBe("done");
    const y2027 = store.periods("r").filter((p) => p.fiscalYear === 2027).sort((a, b) => a.number - b.number);
    expect(y2027[0]!.start).toBe("2027-01-31");
    expect(y2027[11]!.end).toBe("2028-02-05"); // 53 weeks after 2027-01-31, less a day
  });
});
