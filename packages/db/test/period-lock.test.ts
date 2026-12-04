// Lock holders on Postgres (CLS-2, #24 and #55): a non-holder can't take over
// a closed period by re-closing it, and a reopen request goes stale when the
// lock changes hands. Tax-code rates read back as they were stored (#55).

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { CommandEngine, verifyAuditChains, type CommandResult, type SetupCommand } from "@flexy/ledger";
import { PgLedgerStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

async function withClosers(o: Org) {
  const clerk = randomUUID();
  let n = 0;
  const as = (principalId: string, command: SetupCommand) => o.commands.execute({ key: `lock-${n++}`, principalId, command });
  expect((await as(o.ids.michael!, { type: "principal.setRoles", principalId: o.ids.controller!, roles: ["close_periods"] })).status).toBe("done");
  expect((await as(o.ids.michael!, { type: "principal.create", principal: { id: clerk, kind: "person", name: "Clerk", roles: ["close_periods"] } })).status).toBe("done");
  const target = { entityId: o.ids.us!, periodId: o.ids.dec!, module: "gl" };
  const close = (lockHolderId?: string): SetupCommand => ({ type: "period.setStatus", ...target, status: "closed", lockHolderId });
  const reopen: SetupCommand = { type: "period.setStatus", ...target, status: "open" };
  const holder = async () => (await o.store.setup()).periodLockHolder(o.ids.us!, o.ids.dec!, "gl", (await o.store.setup()).baseLayerId());
  return { clerk, as, close, reopen, holder, target };
}

if (!DATABASE_URL) {
  describe("Postgres lock holders", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres lock holders (CLS-2)", () => {
    it("refuses a re-close by a non-holder, so the lock can't be taken over (#24)", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      expect(codes(await w.as(w.clerk, w.close()))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
      expect(codes(await w.as(w.clerk, w.close(w.clerk)))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
      expect(codes(await w.as(w.clerk, w.reopen))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
      expect(await w.holder()).toBe(o.ids.controller);
    });

    it("refuses a reopen request after the lock changed hands (#55)", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const requestId = randomUUID();
      expect((await w.as(w.clerk, { type: "period.requestReopen", requestId, ...w.target, status: "open", reason: "Late bill" })).status).toBe("done");
      expect((await w.as(o.ids.controller!, w.close(o.ids.michael!))).status).toBe("done");
      expect(codes(await w.as(o.ids.controller!, { type: "period.decideReopen", requestId, decision: "approve" }))).toEqual(["REOPEN_REQUEST_STALE"]);
      expect(codes(await w.as(o.ids.michael!, { type: "period.decideReopen", requestId, decision: "approve" }))).toEqual(["REOPEN_REQUEST_STALE"]);
      expect((await o.store.setup()).periodStatus(o.ids.us!, o.ids.dec!, "gl", (await o.store.setup()).baseLayerId())).toBe("closed");
    });
  });

  describe("Postgres lock epochs (CLS-2, #55)", () => {
    const ask = (w: Awaited<ReturnType<typeof withClosers>>, requestId: string): SetupCommand =>
      ({ type: "period.requestReopen", requestId, ...w.target, status: "open", reason: "Late bill" });
    const decide = (requestId: string, decision: "approve" | "reject" = "approve"): SetupCommand => ({ type: "period.decideReopen", requestId, decision });
    const epochOf = async (o: Org) => {
      const s = await o.store.setup();
      return s.periodLockEpoch(o.ids.us!, o.ids.dec!, "gl", s.baseLayerId());
    };

    it("makes a request stale when the lock is handed away and back", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const requestId = randomUUID();
      expect((await w.as(w.clerk, ask(w, requestId))).status).toBe("done");
      const filedAt = await epochOf(o);
      expect((await o.store.setup()).reopenRequest(requestId)!.lockEpoch).toBe(filedAt);
      expect((await w.as(o.ids.controller!, w.close(o.ids.michael!))).status).toBe("done");
      expect((await w.as(o.ids.michael!, w.close(o.ids.controller!))).status).toBe("done");
      expect(await w.holder()).toBe(o.ids.controller);
      expect(await epochOf(o)).toBe(filedAt + 2);
      expect(codes(await w.as(o.ids.controller!, decide(requestId)))).toEqual(["REOPEN_REQUEST_STALE"]);
      expect((await o.store.setup()).reopenRequest(requestId)!.state).toBe("waiting");
    });

    it("makes a request stale when its holder reopens and re-closes, and a non-holder still can't re-close", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const requestId = randomUUID();
      expect((await w.as(w.clerk, ask(w, requestId))).status).toBe("done");
      expect((await w.as(o.ids.controller!, w.reopen)).status).toBe("done");
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      expect(codes(await w.as(w.clerk, w.close(w.clerk)))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
      expect(codes(await w.as(o.ids.controller!, decide(requestId)))).toEqual(["REOPEN_REQUEST_STALE"]);
      // A request against the new close is decided, and the decision starts a new epoch.
      const again = randomUUID();
      expect((await w.as(w.clerk, ask(w, again))).status).toBe("done");
      const before = await epochOf(o);
      expect((await w.as(o.ids.controller!, decide(again))).status).toBe("done");
      expect(await epochOf(o)).toBe(before + 1);
      expect((await o.store.setup()).periodStatus(o.ids.us!, o.ids.dec!, "gl", (await o.store.setup()).baseLayerId())).toBe("open");
    });

    it("keeps a request alive through a re-close that changes nothing", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const requestId = randomUUID();
      expect((await w.as(w.clerk, ask(w, requestId))).status).toBe("done");
      const before = await epochOf(o);
      expect((await w.as(o.ids.controller!, w.close(o.ids.controller!))).status).toBe("done");
      expect(await epochOf(o)).toBe(before);
      expect((await w.as(o.ids.controller!, decide(requestId, "reject"))).status).toBe("done");
    });

    it("refuses a decision by a holder who lost close_periods, and a named holder who never had it", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      const outsider = randomUUID();
      expect((await w.as(o.ids.michael!, { type: "principal.create", principal: { id: outsider, kind: "person", name: "Outsider", roles: [] } })).status).toBe("done");
      expect(codes(await w.as(o.ids.controller!, w.close(outsider)))).toEqual(["NOT_AUTHORIZED"]);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const requestId = randomUUID();
      expect((await w.as(w.clerk, ask(w, requestId))).status).toBe("done");
      expect((await w.as(o.ids.michael!, { type: "principal.setRoles", principalId: o.ids.controller!, roles: [] })).status).toBe("done");
      expect(codes(await w.as(o.ids.controller!, decide(requestId)))).toEqual(["NOT_AUTHORIZED"]);
      expect(await w.holder()).toBe(o.ids.controller);
    });
  });

  describe("Postgres: setup commands are authorized again inside the commit (CLS-2, #69 review)", () => {
    /** Runs `change` once, inside the next commit, before it takes its locks. */
    function interleave(o: Org, change: () => Promise<unknown>) {
      const commit = o.store.commit.bind(o.store);
      let done = false;
      o.store.commit = async (plan, work) => {
        if (!done) { done = true; await change(); }
        return commit(plan, work);
      };
    }
    const decide = (requestId: string): SetupCommand => ({ type: "period.decideReopen", requestId, decision: "approve" });

    it("refuses a decision when the holder's role goes after the first check, and takes it with the role back", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const requestId = randomUUID();
      expect((await w.as(w.clerk, { type: "period.requestReopen", requestId, ...w.target, status: "open", reason: "Late bill" })).status).toBe("done");
      // A second store commits the role change while the decision is between its first check and its commit.
      const other = new CommandEngine(new PgLedgerStore(db.pool, o.orgId));
      const setRoles = (key: string, roles: string[]) => other.execute({ key, principalId: o.ids.michael!, command: { type: "principal.setRoles", principalId: o.ids.controller!, roles } });
      interleave(o, async () => expect((await setRoles("de-role", [])).status).toBe("done"));
      expect(codes(await w.as(o.ids.controller!, decide(requestId)))).toEqual(["NOT_AUTHORIZED"]);
      const s = await o.store.setup();
      expect(s.periodStatus(o.ids.us!, o.ids.dec!, "gl", s.baseLayerId())).toBe("closed");
      expect(s.reopenRequest(requestId)!.state).toBe("waiting");
      expect((await setRoles("re-role", ["close_periods"])).status).toBe("done");
      expect((await w.as(o.ids.controller!, decide(requestId))).status).toBe("done");
    });

    it("refuses any setup command whose actor loses the role after the first check", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      const other = new CommandEngine(new PgLedgerStore(db.pool, o.orgId));
      interleave(o, async () => expect((await other.execute({ key: "de-role", principalId: o.ids.michael!, command: { type: "principal.setRoles", principalId: o.ids.controller!, roles: [] } })).status).toBe("done"));
      // A soft close names no holder, so only the actor's own role stands in the way.
      expect(codes(await w.as(o.ids.controller!, { type: "period.setStatus", ...w.target, status: "soft_closed" }))).toEqual(["NOT_AUTHORIZED"]);
      const s = await o.store.setup();
      expect(s.periodStatus(o.ids.us!, o.ids.dec!, "gl", s.baseLayerId())).toBe("open");
    });
  });

  describe("Postgres: an empty lock holder (#69 review)", () => {
    it("refuses a close that names an empty lock holder, with a code and not an error", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect(codes(await w.as(o.ids.controller!, w.close("")))).toEqual(["PRINCIPAL_UNKNOWN"]);
      const s = await o.store.setup();
      expect(s.periodStatus(o.ids.us!, o.ids.dec!, "gl", s.baseLayerId())).toBe("open");
    });
  });

  describe("Postgres: admin takeover of a lock, period.reassignLock (CLS-2)", () => {
    const take = (w: Awaited<ReturnType<typeof withClosers>>, lockHolderId: string, reason = "The controller has left"): SetupCommand =>
      ({ type: "period.reassignLock", ...w.target, lockHolderId, reason });
    const ask = (w: Awaited<ReturnType<typeof withClosers>>, requestId: string): SetupCommand =>
      ({ type: "period.requestReopen", requestId, ...w.target, status: "open", reason: "Late bill" });
    const decide = (requestId: string): SetupCommand => ({ type: "period.decideReopen", requestId, decision: "approve" });
    const state = async (o: Org) => {
      const s = await o.store.setup();
      const at = [o.ids.us!, o.ids.dec!, "gl", s.baseLayerId()] as const;
      return { status: s.periodStatus(...at), holder: s.periodLockHolder(...at), epoch: s.periodLockEpoch(...at), s };
    };
    /** Runs `change` once, inside the next commit, before it takes its locks. */
    function interleave(o: Org, change: () => Promise<unknown>) {
      const commit = o.store.commit.bind(o.store);
      let done = false;
      o.store.commit = async (plan, work) => {
        if (!done) { done = true; await change(); }
        return commit(plan, work);
      };
    }

    it("moves the lock only, logs the reason and both holders, and keeps the audit chain verifying", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const before = await state(o);
      expect(codes(await w.as(w.clerk, take(w, w.clerk)))).toEqual(["NOT_AUTHORIZED"]); // not an admin
      expect(codes(await w.as(o.ids.controller!, take(w, w.clerk)))).toEqual(["NOT_AUTHORIZED"]); // nor the holder
      expect(codes(await w.as(o.ids.michael!, take(w, w.clerk, "  ")))).toEqual(["REASON_REQUIRED"]);
      expect(codes(await w.as(o.ids.michael!, take(w, o.ids.controller!)))).toEqual(["LOCK_HOLDER_UNCHANGED"]);
      expect(codes(await w.as(o.ids.michael!, take(w, "")))).toEqual(["PRINCIPAL_UNKNOWN"]);
      expect(await state(o)).toMatchObject({ status: "closed", holder: o.ids.controller, epoch: before.epoch });
      expect((await w.as(o.ids.michael!, take(w, w.clerk))).status).toBe("done");
      expect(await state(o)).toMatchObject({ status: "closed", holder: w.clerk, epoch: before.epoch + 1 });
      const { entries: audit, heads } = await o.store.loadAuditChains();
      expect(audit.find((a) => a.command === "period.reassignLock")).toMatchObject({
        principalId: o.ids.michael, scopeEntityId: o.ids.us,
        oldValue: { status: "closed", lockHolderId: o.ids.controller },
        newValue: { status: "closed", lockHolderId: w.clerk, reason: "The controller has left" },
      });
      expect(verifyAuditChains(audit, heads).ok).toBe(true);
    });

    it("makes the old holder's request stale; the new holder approves a fresh one", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      const asker = randomUUID();
      expect((await w.as(o.ids.michael!, { type: "principal.create", principal: { id: asker, kind: "person", name: "Asker", roles: ["close_periods"] } })).status).toBe("done");
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const r1 = randomUUID(), r2 = randomUUID();
      expect((await w.as(asker, ask(w, r1))).status).toBe("done");
      expect((await w.as(o.ids.michael!, take(w, w.clerk))).status).toBe("done");
      expect(codes(await w.as(o.ids.controller!, decide(r1)))).toEqual(["REOPEN_REQUEST_STALE"]);
      expect(codes(await w.as(w.clerk, decide(r1)))).toEqual(["REOPEN_REQUEST_STALE"]);
      expect((await w.as(asker, ask(w, r2))).status).toBe("done");
      expect(codes(await w.as(o.ids.controller!, decide(r2)))).toEqual(["NOT_LOCK_HOLDER"]);
      expect((await w.as(w.clerk, decide(r2))).status).toBe("done");
      const end = await state(o);
      expect(end.status).toBe("open");
      expect(end.s.reopenRequest(r1)!.state).toBe("waiting");
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads).ok).toBe(true);
    });

    it("refuses while the period isn't closed", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect(codes(await w.as(o.ids.michael!, take(w, w.clerk)))).toEqual(["PERIOD_NOT_CLOSED"]);
    });

    // ---- Follow-ups from the review of #89 (#98) ----
    it("answers IDEMPOTENCY_CONFLICT when a takeover's key comes back with another reason or another new holder", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const once = (command: SetupCommand) => o.commands.execute({ key: "take-once", principalId: o.ids.michael!, command });
      expect((await once(take(w, w.clerk))).status).toBe("done");
      expect(codes(await once(take(w, w.clerk, "Another reason")))).toEqual(["IDEMPOTENCY_CONFLICT"]);
      expect(codes(await once(take(w, o.ids.michael!)))).toEqual(["IDEMPOTENCY_CONFLICT"]);
      expect((await state(o)).holder).toBe(w.clerk);
      expect((await o.store.loadAuditChains()).entries.filter((a) => a.command === "period.reassignLock")).toHaveLength(1);
    });

    it("keeps the reason trimmed, and refuses one with no visible characters", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      // Invisible characters, marks with no letter to sit on (review of #122), and characters drawn as nothing.
      for (const reason of ["\u200b", " \u200b\u200d\ufeff ", "\u2060\u00ad", "\u3164", "\u0301\u0301", "\u094d", "\u2800"]) {
        expect([JSON.stringify(reason), codes(await w.as(o.ids.michael!, take(w, w.clerk, reason)))]).toEqual([JSON.stringify(reason), ["REASON_REQUIRED"]]);
      }
      expect((await state(o)).holder).toBe(o.ids.controller);
      expect((await w.as(o.ids.michael!, take(w, w.clerk, "  The controller has left \n"))).status).toBe("done");
      const entry = (await o.store.loadAuditChains()).entries.find((a) => a.command === "period.reassignLock")!;
      expect(entry.newValue).toEqual({ status: "closed", lockHolderId: w.clerk, reason: "The controller has left" });
    });

    it("refuses an admin that is an app, an API client, a rule, a system job or an AI agent, and new holders that can't hold the lock", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      const make = async (kind: "app" | "api_client" | "rule" | "system_job" | "ai_agent" | "person", roles: string[]) => {
        const id = randomUUID();
        const principal = { id, kind, name: `A ${kind}`, roles, ownerPrincipalId: kind === "ai_agent" ? o.ids.michael! : undefined };
        expect((await w.as(o.ids.michael!, { type: "principal.create", principal })).status).toBe("done");
        return id;
      };
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      for (const kind of ["app", "api_client", "rule", "system_job"] as const) {
        expect([kind, codes(await w.as(await make(kind, ["admin", "close_periods"]), take(w, w.clerk)))]).toEqual([kind, ["NOT_AUTHORIZED"]]);
      }
      expect(codes(await w.as(await make("ai_agent", ["admin"]), take(w, w.clerk)))).toEqual(["AI_PROPOSE_ONLY"]);
      // As the new holder: a person without close_periods or admin; an app and an agent, which exist but can't hold a lock; nobody.
      expect(codes(await w.as(o.ids.michael!, take(w, await make("person", []))))).toEqual(["NOT_AUTHORIZED"]);
      const app = await make("app", ["close_periods", "admin"]);
      for (const holder of [app, o.ids.bot!]) expect(codes(await w.as(o.ids.michael!, take(w, holder)))).toEqual(["LOCK_HOLDER_NOT_PERSON"]);
      expect(codes(await w.as(o.ids.michael!, take(w, randomUUID())))).toEqual(["PRINCIPAL_UNKNOWN"]);
      expect(await state(o)).toMatchObject({ status: "closed", holder: o.ids.controller });
      // A close that names one is told the same.
      expect(codes(await w.as(o.ids.controller!, { type: "period.setStatus", ...w.target, periodId: o.ids.adj!, status: "closed", lockHolderId: app }))).toEqual(["LOCK_HOLDER_NOT_PERSON"]);
      expect((await o.store.loadAuditChains()).entries.filter((a) => a.command === "period.reassignLock")).toEqual([]);
    });

    it("leaves every other module, entity and layer as it was: status, holder and epoch", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      const tax = randomUUID();
      expect((await w.as(o.ids.michael!, { type: "layer.create", layer: { id: tax, code: "TAX", kind: "adjustment" } })).status).toBe("done");
      // Receivables closes first, under its own holder; the UK's ledger and the US tax layer close under theirs.
      for (const target of [{ ...w.target, module: "receivables" }, { ...w.target, entityId: o.ids.uk! }, { ...w.target, layerId: tax }]) {
        expect((await w.as(w.clerk, { type: "period.setStatus", ...target, status: "open" })).status).toBe("done");
        expect((await w.as(w.clerk, { type: "period.setStatus", ...target, status: "closed" })).status).toBe("done");
      }
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const base = (await o.store.setup()).baseLayerId();
      const others = [[o.ids.us!, "receivables", base], [o.ids.uk!, "gl", base], [o.ids.us!, "gl", tax], [o.ids.uk!, "receivables", base], [o.ids.us!, "payables", base]] as const;
      const all = async () => {
        const s = await o.store.setup();
        return others.map(([e, m, l]) => [e, m, l, s.periodStatus(e, o.ids.dec!, m, l), s.periodLockHolder(e, o.ids.dec!, m, l), s.periodLockEpoch(e, o.ids.dec!, m, l)]);
      };
      const before = await all();
      expect(before.slice(0, 3).map((x) => [x[3], x[4]])).toEqual([["closed", w.clerk], ["closed", w.clerk], ["closed", w.clerk]]);
      const epoch = (await state(o)).epoch;
      expect((await w.as(o.ids.michael!, take(w, o.ids.michael!))).status).toBe("done");
      expect(await all()).toEqual(before);
      expect(await state(o)).toMatchObject({ status: "closed", holder: o.ids.michael, epoch: epoch + 1 });
    });

    it("a takeover that lands inside a decision's commit window makes the decision stale", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      const asker = randomUUID();
      expect((await w.as(o.ids.michael!, { type: "principal.create", principal: { id: asker, kind: "person", name: "Asker", roles: ["close_periods"] } })).status).toBe("done");
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const r1 = randomUUID();
      expect((await w.as(asker, ask(w, r1))).status).toBe("done");
      const other = new CommandEngine(new PgLedgerStore(db.pool, o.orgId));
      interleave(o, async () => expect((await other.execute({ key: "take", principalId: o.ids.michael!, command: take(w, w.clerk) })).status).toBe("done"));
      expect(codes(await w.as(o.ids.controller!, decide(r1)))).toEqual(["REOPEN_REQUEST_STALE"]);
      expect(await state(o)).toMatchObject({ status: "closed", holder: w.clerk });
    });

    it("a decision that lands inside a takeover's commit window refuses the takeover: the period is open", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      const asker = randomUUID();
      expect((await w.as(o.ids.michael!, { type: "principal.create", principal: { id: asker, kind: "person", name: "Asker", roles: ["close_periods"] } })).status).toBe("done");
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const r1 = randomUUID();
      expect((await w.as(asker, ask(w, r1))).status).toBe("done");
      const other = new CommandEngine(new PgLedgerStore(db.pool, o.orgId));
      interleave(o, async () => expect((await other.execute({ key: "decide", principalId: o.ids.controller!, command: decide(r1) })).status).toBe("done"));
      expect(codes(await w.as(o.ids.michael!, take(w, w.clerk)))).toEqual(["PERIOD_NOT_CLOSED"]);
      expect(await state(o)).toMatchObject({ status: "open", holder: undefined });
    });

    /**
     * Holds each store's commit until both commands are past their first checks, then lets `first`
     * take its locks while `second` starts its commit and waits on them (#98): every round is decided
     * under the locks, and the order is known.
     */
    function gate(first: PgLedgerStore, second: PgLedgerStore) {
      let arrived = 0;
      let bothHere!: () => void, firstLocked!: () => void;
      const both = new Promise<void>((resolve) => { bothHere = resolve; });
      const locked = new Promise<void>((resolve) => { firstLocked = resolve; });
      for (const [store, leads] of [[first, true], [second, false]] as const) {
        const commit = store.commit.bind(store);
        store.commit = async (plan, work) => {
          if (++arrived === 2) bothHere();
          await both;
          if (!leads) await locked;
          return commit(plan, (tx) => { if (leads) firstLocked(); return work(tx); });
        };
      }
    }

    it("races a takeover against a reopen decision: exactly one wins, every time", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      const asker = randomUUID();
      expect((await w.as(o.ids.michael!, { type: "principal.create", principal: { id: asker, kind: "person", name: "Asker", roles: ["close_periods"] } })).status).toBe("done");
      const outcomes: string[] = [];
      for (let round = 0; round < 6; round++) {
        // Each round starts closed and held by the controller, with a live request.
        const start = await state(o);
        if (start.status !== "closed") expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
        else if (start.holder !== o.ids.controller) expect((await w.as(o.ids.michael!, take(w, o.ids.controller!, "Back for the next round"))).status).toBe("done");
        const requestId = randomUUID();
        expect((await w.as(asker, ask(w, requestId))).status).toBe("done");
        const before = await state(o);
        // Two stores, so each command has its own connection and takes the locks for itself. Both pass their
        // first checks before either commits; the takeover takes the locks first in even rounds, the decision in odd ones.
        const [sa, sb] = [new PgLedgerStore(db.pool, o.orgId), new PgLedgerStore(db.pool, o.orgId)];
        if (round % 2 === 0) gate(sa, sb); else gate(sb, sa);
        const a = new CommandEngine(sa);
        const b = new CommandEngine(sb);
        const [took, decided] = await Promise.all([
          a.execute({ key: `race-take-${round}`, principalId: o.ids.michael!, command: take(w, w.clerk) }),
          b.execute({ key: `race-decide-${round}`, principalId: o.ids.controller!, command: decide(requestId) }),
        ]);
        const after = await state(o);
        if (took.status === "done") {
          // The takeover won: the old holder's decision is stale and the period stays closed.
          expect(codes(decided)).toEqual(["REOPEN_REQUEST_STALE"]);
          expect(after).toMatchObject({ status: "closed", holder: w.clerk, epoch: before.epoch + 1 });
          expect(after.s.reopenRequest(requestId)!.state).toBe("waiting");
          outcomes.push("takeover");
        } else {
          // The decision won: the period is open, so there is no lock to take.
          expect(decided.status).toBe("done");
          expect(codes(took)).toEqual(["PERIOD_NOT_CLOSED"]);
          expect(after).toMatchObject({ status: "open", holder: undefined, epoch: before.epoch + 1 });
          expect(after.s.reopenRequest(requestId)!.state).toBe("approved");
          outcomes.push("decision");
        }
      }
      // Whoever took the locks first won, and the other was refused under them, in every round.
      expect(outcomes).toEqual(["takeover", "decision", "takeover", "decision", "takeover", "decision"]);
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads).ok).toBe(true);
    });
  });

  describe("Postgres tax-code rates (#55)", () => {
    it("refuses 13 decimals and reads back a stored rate exactly as the memory store holds it", async () => {
      const o = await newOrg(db.pool);
      const run = (key: string, command: SetupCommand) => o.commands.execute({ key, principalId: o.ids.michael!, command });
      const create = (code: string, rate: string): SetupCommand => ({ type: "taxCode.create", code, name: code, kind: "taxable", components: [{ id: "c", name: "C", authority: "State", accountId: o.ids.software!, rates: [{ from: "2026-01-01", rate }] }] });
      expect(codes(await run("t1", create("T13", "0.0625000000001")))).toEqual(["TAX_CODE_INVALID"]);
      expect((await run("t2", create("T5", "0.06250"))).status).toBe("done");
      expect((await o.store.setup()).taxCode("T5")!.components[0]!.rates[0]!.rate).toBe("0.0625");
    });
  });
}
