import { describe, expect, it } from "vitest";
import {
  CommandEngine, verifyAuditChains,
  type Account, type CommandRequest, type CommandResult, type PostingResult, type SetupCommand,
} from "../src";
import { A, BOT, CLERK, DEC, DEPT, MICHAEL, OPS_DEPT, UK, US, journal, line, post, setup, simple } from "./fixtures";

function codes(r: CommandResult | PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

function run(store: ReturnType<typeof setup>["store"]) {
  let tick = 0;
  const commands = new CommandEngine(store, { now: () => new Date(Date.UTC(2026, 11, 3, 20, 0, tick++)).toISOString() });
  return (key: string, command: SetupCommand, principalId = MICHAEL) =>
    commands.execute({ key, principalId, command } satisfies CommandRequest);
}

const newAccount = (id: string, code: string, extra: Partial<Account> = {}): Omit<Account, "version"> => ({
  id, code, name: `Account ${code}`, type: "expense", statistical: false, activeFrom: "2026-01-01", dimensionRules: {}, ...extra,
});

describe("chart commands (LED-13, CTL-6)", () => {
  it("creates an account with an audit entry, and the account takes postings", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    const r = await cmd("c1", { type: "account.create", account: newAccount("acct-6400", "6400", { name: "Travel" }) });
    expect(r.status).toBe("done");
    const [entry] = store.allAuditEntries();
    expect(entry).toMatchObject({ command: "account.create", targetId: "acct-6400", sequenceNo: 1, principalId: MICHAEL });
    expect(entry!.scopeEntityId).toBeUndefined();
    expect((await engine.submit(post("k1", [journal([line("acct-6400", 500n), line(A.cash, -500n)])]))).status).toBe("posted");
  });

  it("never reuses a code, even after the account moves to a new one", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    expect(codes(await cmd("c1", { type: "account.create", account: newAccount("acct-x", "6200") }))).toEqual(["CODE_IN_USE"]);

    const before = (await engine.submit(post("k1", [simple(700n)])));
    expect(before.status).toBe("posted");
    expect((await cmd("c2", { type: "account.changeCode", accountId: A.supplies, code: "6210", effectiveDate: "2026-12-15" })).status).toBe("done");
    expect(store.account(A.supplies)!.code).toBe("6210");
    expect(store.codeOwner("6200")).toBe(A.supplies); // the old code stays reserved as an alias
    expect(codes(await cmd("c3", { type: "account.create", account: newAccount("acct-y", "6200") }))).toEqual(["CODE_IN_USE"]);
    // Lines store the internal key, so history is untouched.
    if (before.status === "posted") expect(store.journal(before.journalIds[0]!)!.lines[0]!.accountId).toBe(A.supplies);
    const audit = store.allAuditEntries().at(-1)!;
    expect(audit.oldValue).toEqual({ code: "6200" });
    expect(audit.newValue).toEqual({ code: "6210", effectiveDate: "2026-12-15" });
  });

  it("records old and new values when an account changes, and the change applies to postings", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    expect((await cmd("c1", { type: "account.update", accountId: A.software, changes: { lockedFrom: "2026-12-10" } })).status).toBe("done");
    const entry = store.allAuditEntries()[0]!;
    expect(entry.oldValue).toEqual({ lockedFrom: undefined });
    expect(entry.newValue).toEqual({ lockedFrom: "2026-12-10" });
    expect(store.account(A.software)!.version).toBe(2);
    expect(codes(await engine.submit(post("k1", [journal([line(A.software, 1n), line(A.cash, -1n)], { effectiveDate: "2026-12-12" })])))).toEqual(["ACCOUNT_LOCKED"]);
  });

  it("refuses a parent loop and unknown references", async () => {
    const { store } = setup();
    const cmd = run(store);
    expect(codes(await cmd("c1", { type: "account.update", accountId: A.expenses, changes: { parentId: A.rent } }))).toEqual(["PARENT_CYCLE"]);
    expect(codes(await cmd("c2", { type: "account.update", accountId: A.rent, changes: { dimensionRules: { "dim-nope": "required" } } }))).toEqual(["DIMENSION_UNKNOWN"]);
  });

  it("makes a validated posting stale when its account changes", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    const v = await engine.submit({ ...post("k1", [simple()]), mode: "validate" });
    if (v.status !== "valid") throw new Error("expected valid");
    await cmd("c1", { type: "account.update", accountId: A.supplies, changes: { name: "Supplies and postage" } });
    expect(codes(await engine.submit({ ...post("k1", [simple()]), token: v.token }))).toEqual(["SNAPSHOT_STALE"]);
  });

  it("deactivates a dimension value so it stops taking postings", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    await cmd("c1", { type: "dimensionValue.update", valueId: OPS_DEPT, changes: { acceptsPostings: false } });
    const r = await engine.submit(post("k1", [journal([line(A.rent, 1n, { dimensions: { [DEPT]: OPS_DEPT } }), line(A.cash, -1n)])]));
    expect(codes(r)).toEqual(["DIMENSION_VALUE_INACTIVE"]);
  });

  it("adds a rate, once per day and type, and the engine uses it", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    const rate = { from: "JPY", to: "GBP", date: "2026-12-01", type: "daily" as const, rate: "0.0052", source: "test" };
    expect((await cmd("c1", { type: "rate.add", rate })).status).toBe("done");
    expect(codes(await cmd("c2", { type: "rate.add", rate }))).toEqual(["RATE_EXISTS"]);
    expect(codes(await cmd("c3", { type: "rate.add", rate: { ...rate, date: "2026-12-02", rate: "-1" } }))).toEqual(["RATE_INVALID"]);
    const jpy = journal([line(A.software, 100000n, { currency: "JPY" }), line(A.cash, -100000n, { currency: "JPY" })], { entityId: UK });
    const r = await engine.submit(post("k1", [jpy]));
    expect(r.status).toBe("posted");
    if (r.status === "posted") expect(store.journal(r.journalIds[0]!)!.lines[0]!.functionalAmount).toBe(52000n); // ¥100,000 × 0.0052 = £520.00
  });
});

describe("period commands (CLS-1)", () => {
  it("closes a period so postings are refused, on the entity's own audit chain", async () => {
    const { store, engine } = setup();
    const cmd = run(store);
    expect((await cmd("p1", { type: "period.setStatus", entityId: US, periodId: DEC, module: "gl", status: "closed" })).status).toBe("done");
    expect(codes(await engine.submit(post("k1", [simple()])))).toEqual(["PERIOD_CLOSED"]);
    expect((await engine.submit(post("k2", [simple(100n, { entityId: UK })]))).status).toBe("posted");
    const entry = store.allAuditEntries()[0]!;
    expect(entry.scopeEntityId).toBe(US);
    expect(entry.oldValue).toEqual({ status: "open", lockHolderId: undefined });
    expect(entry.newValue).toEqual({ status: "closed", lockHolderId: MICHAEL });
  });

  it("closes the general ledger last, and reopens no module under it", async () => {
    const { store } = setup();
    const cmd = run(store);
    await cmd("p1", { type: "period.setStatus", entityId: US, periodId: DEC, module: "ap", status: "open" });
    expect(codes(await cmd("p2", { type: "period.setStatus", entityId: US, periodId: DEC, module: "gl", status: "closed" }))).toEqual(["GL_CLOSES_LAST"]);
    await cmd("p3", { type: "period.setStatus", entityId: US, periodId: DEC, module: "ap", status: "closed" });
    expect((await cmd("p4", { type: "period.setStatus", entityId: US, periodId: DEC, module: "gl", status: "closed" })).status).toBe("done");
    expect(codes(await cmd("p5", { type: "period.setStatus", entityId: US, periodId: DEC, module: "ap", status: "open" }))).toEqual(["MODULE_UNDER_CLOSED_GL"]);
  });
});

describe("who may change setup (CTL-1, AI-4)", () => {
  it("refuses people without the role and AI agents", async () => {
    const { store } = setup();
    const cmd = run(store);
    const c: SetupCommand = { type: "period.setStatus", entityId: US, periodId: DEC, module: "gl", status: "closed" };
    expect(codes(await cmd("p1", c, CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect(codes(await cmd("p2", c, BOT))).toEqual(["AI_PROPOSE_ONLY"]);
    expect(store.allAuditEntries()).toHaveLength(0);
  });
});

describe("command keys and the audit chain (LED-12, CTL-6)", () => {
  it("replays a key, refuses it for a different command, and writes one entry", async () => {
    const { store } = setup();
    const cmd = run(store);
    const c: SetupCommand = { type: "taxCode.create", code: "STATE", name: "State sales tax" };
    const a = await cmd("t1", c);
    const b = await cmd("t1", c);
    expect(b).toEqual({ status: "done", auditId: a.status === "done" ? a.auditId : "", replay: true });
    expect(codes(await cmd("t1", { type: "taxCode.create", code: "CITY", name: "City" }))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(store.allAuditEntries()).toHaveLength(1);
  });

  it("chains every entry and detects an edited one", async () => {
    const { store } = setup();
    const cmd = run(store);
    for (let i = 0; i < 4; i++) await cmd(`t${i}`, { type: "taxCode.create", code: `T${i}`, name: `Tax ${i}` });
    await cmd("p", { type: "period.setStatus", entityId: US, periodId: DEC, module: "gl", status: "soft_closed" });
    const entries = store.allAuditEntries();
    expect(verifyAuditChains(entries, store.auditChainHeads()).ok).toBe(true);
    const edited = entries.map((e, i) => (i === 1 ? { ...e, newValue: { code: "T9", name: "Tax 9" } } : e));
    expect(verifyAuditChains(edited, store.auditChainHeads()).problems).toEqual([{ entityId: "organization", sequenceNo: 2, problem: "content does not match its hash" }]);
  });
});
