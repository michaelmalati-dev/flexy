// Setup commands against real Postgres: audit entries chained in the
// database, codes never reused, and a period close that can't cross a posting
// (CTL-6, LED-13, CLS-1, LED-14).

import { afterAll, describe, expect, it } from "vitest";
import { postingsWhileReopened, verifyAuditChains, type CommandResult, type DraftJournal, type PostingResult, type SetupCommand } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: CommandResult | PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
function cmd(o: Org, key: string, command: SetupCommand) {
  return o.commands.execute({ key, principalId: o.ids.michael!, command });
}
function simple(o: Org, amount = 1000n, extra: Partial<DraftJournal> = {}): DraftJournal {
  return { entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount }, { accountId: o.ids.cash!, amount: -amount }], ...extra };
}
function post(o: Org, key: string, j: DraftJournal) {
  return o.engine.submit({ mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" }, journals: [j] });
}

if (!DATABASE_URL) {
  describe("Setup commands on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Setup commands on Postgres", () => {
    it("creates and renumbers an account, keeps the old code reserved, and chains the audit log", async () => {
      const o = await newOrg(db.pool);
      const travel = "0193a000-0000-7000-8000-000000000001";
      expect((await cmd(o, "c1", { type: "account.create", account: {
        id: travel, code: "6400", name: "Travel", type: "expense", statistical: false, activeFrom: "2026-01-01",
        dimensionRules: { [o.ids.dept!]: "required" },
      } })).status).toBe("done");
      const r = await post(o, "k1", { entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [
        { accountId: travel, amount: 900n, dimensions: { [o.ids.dept!]: o.ids.sales! } }, { accountId: o.ids.cash!, amount: -900n }] });
      expect(r.status).toBe("posted");

      expect((await cmd(o, "c2", { type: "account.changeCode", accountId: travel, code: "6410", effectiveDate: "2026-12-15" })).status).toBe("done");
      expect(codes(await cmd(o, "c3", { type: "account.create", account: {
        id: "0193a000-0000-7000-8000-000000000002", code: "6400", name: "Reuse", type: "expense", statistical: false,
        activeFrom: "2026-01-01", dimensionRules: {},
      } }))).toEqual(["CODE_IN_USE"]);

      const { rows } = await db.owner.query(
        "select code, valid_to::text from account_code_history where account_id = $1 order by code", [travel]);
      expect(rows).toEqual([{ code: "6400", valid_to: "2026-12-14" }, { code: "6410", valid_to: null }]);

      const { entries, heads } = await o.store.loadAuditChains();
      expect(entries.filter((e) => e.targetId === travel).map((e) => e.command)).toEqual(["account.create", "account.changeCode"]);
      expect(verifyAuditChains(entries, heads).ok).toBe(true);
    });

    it("closes the general ledger last, on the entity's own audit chain", async () => {
      const o = await newOrg(db.pool);
      const set = (key: string, module: string, status: "open" | "closed") =>
        cmd(o, key, { type: "period.setStatus", entityId: o.ids.us!, periodId: o.ids.dec!, module, status });
      expect((await set("p1", "ap", "open")).status).toBe("done");
      expect(codes(await set("p2", "gl", "closed"))).toEqual(["GL_CLOSES_LAST"]);
      expect((await set("p3", "ap", "closed")).status).toBe("done");
      expect((await set("p4", "gl", "closed")).status).toBe("done");
      expect(codes(await set("p5", "ap", "open"))).toEqual(["MODULE_UNDER_CLOSED_GL"]);
      expect(codes(await post(o, "k1", simple(o)))).toEqual(["PERIOD_CLOSED"]);
      const { entries, heads } = await o.store.loadAuditChains();
      const mine = entries.filter((e) => ["p1", "p3", "p4"].includes(e.key));
      expect(mine.every((e) => e.scopeEntityId === o.ids.us)).toBe(true);
      const [a, b, c] = mine.map((e) => e.sequenceNo);
      expect([b! - a!, c! - b!]).toEqual([1, 1]); // consecutive on the entity's chain; refused commands leave no entry
      expect(verifyAuditChains(entries, heads).ok).toBe(true);
    });

    it("lets no posting into a period after the close that shut it, under concurrency", async () => {
      const o = await newOrg(db.pool);
      const postings = Array.from({ length: 20 }, (_, i) => post(o, `k-${i}`, simple(o, BigInt(100 + i))));
      const close = cmd(o, "close", { type: "period.setStatus", entityId: o.ids.us!, periodId: o.ids.dec!, module: "gl", status: "closed" });
      const [closed, ...results] = await Promise.all([close, ...postings]);
      expect(closed.status).toBe("done");
      for (const r of results) expect(r.status === "posted" || codes(r).includes("PERIOD_CLOSED")).toBe(true);
      const { rows } = await db.owner.query(
        `select count(*)::int as late from journal j, audit_log a
          where j.org_id = $1 and a.org_id = $1 and a.request_key = 'close' and j.recorded_at > a.recorded_at`, [o.orgId]);
      expect(rows[0]!.late).toBe(0);
    });

    it("applies a command once when its key races itself", async () => {
      const o = await newOrg(db.pool);
      const c: SetupCommand = { type: "taxCode.create", code: "STATE", name: "State tax" };
      const results = await Promise.all(Array.from({ length: 8 }, () => cmd(o, "t1", c)));
      expect(results.every((r) => r.status === "done")).toBe(true);
      expect(results.filter((r) => r.status === "done" && !r.replay)).toHaveLength(1);
      const { rows } = await db.owner.query("select count(*)::int as n from audit_log where org_id = $1 and request_key = 't1'", [o.orgId]);
      expect(rows[0]!.n).toBe(1);
    });

    it("serializes an account lock with postings to it", async () => {
      const o = await newOrg(db.pool);
      const lock = cmd(o, "lock", { type: "account.update", accountId: o.ids.supplies!, changes: { lockedFrom: "2026-12-01" } });
      const postings = Array.from({ length: 10 }, (_, i) => post(o, `k-${i}`, simple(o)));
      const [locked, ...results] = await Promise.all([lock, ...postings]);
      expect(locked.status).toBe("done");
      for (const r of results) expect(r.status === "posted" || codes(r).some((c) => c === "ACCOUNT_LOCKED" || c === "SNAPSHOT_STALE")).toBe(true);
      expect(codes(await post(o, "after", simple(o)))).toEqual(["ACCOUNT_LOCKED"]);
    });

    it("builds the whole test organization from commands, and every audit chain verifies", async () => {
      const o = await newOrg(db.pool);
      const { entries, heads } = await o.store.loadAuditChains();
      expect(entries.length).toBeGreaterThan(25);
      expect(verifyAuditChains(entries, heads).ok).toBe(true);
      const { rows } = await db.owner.query(
        "select (select count(*) from fiscal_period where org_id = $1)::int as periods, (select count(*) from entity where org_id = $1)::int as entities",
        [o.orgId]);
      expect(rows[0]).toEqual({ periods: 13, entities: 2 });
    });

    it("reopens a closed period only through its lock holder, and reports what posted meanwhile (CLS-2)", async () => {
      const o = await newOrg(db.pool);
      const as = (principalId: string, key: string, command: SetupCommand) => o.commands.execute({ key, principalId, command });
      await cmd(o, "roles", { type: "principal.setRoles", principalId: o.ids.controller!, roles: ["close_periods"] });
      const target = { entityId: o.ids.us!, periodId: o.ids.dec!, module: "gl" };
      expect((await as(o.ids.controller!, "close", { type: "period.setStatus", ...target, status: "closed" })).status).toBe("done");
      expect(codes(await cmd(o, "reopen", { type: "period.setStatus", ...target, status: "open" }))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);

      const requestId = "0193b000-0000-7000-8000-000000000001";
      expect((await cmd(o, "ask", { type: "period.requestReopen", requestId, ...target, status: "open", reason: "Late invoice" })).status).toBe("done");
      expect((await as(o.ids.controller!, "approve", { type: "period.decideReopen", requestId, decision: "approve" })).status).toBe("done");
      expect((await post(o, "late", simple(o, 4321n))).status).toBe("posted");
      expect((await as(o.ids.controller!, "close-again", { type: "period.setStatus", ...target, status: "closed" })).status).toBe("done");

      const { rows } = await db.owner.query("select state, decided_by from reopen_request where id = $1", [requestId]);
      expect(rows[0]).toEqual({ state: "approved", decided_by: o.ids.controller });
      let error = "";
      try {
        await db.owner.query("update reopen_request set state = 'rejected' where id = $1", [requestId]);
      } catch (e) {
        error = (e as Error).message;
      }
      expect(error).toMatch(/APPEND_ONLY/);

      const reader = await o.store.reader();
      const windows = postingsWhileReopened(reader.allJournals(), await o.store.loadAuditEntries(), o.ids.us!, o.ids.dec!);
      expect(windows.map((w) => w.journals.map((j) => j.lines[0]!.functionalAmount))).toEqual([[4321n]]);
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads).ok).toBe(true);
    });

    it("stores a 4-4-5 calendar with a 53-week year", async () => {
      const o = await newOrg(db.pool);
      const calendarId = "0193b000-0000-7000-8000-000000000002";
      expect((await cmd(o, "cal", { type: "calendar.create", calendar: { id: calendarId, name: "Retail", kind: "4-4-5", startMonth: 1 },
        weekYears: [{ fiscalYear: 2026, start: "2025-12-28", weeks: 53 }] })).status).toBe("done");
      const { rows } = await db.owner.query(
        "select period_number, start_date::text, end_date::text, kind from fiscal_period where calendar_id = $1 order by period_number", [calendarId]);
      expect(rows).toHaveLength(13);
      expect(rows[11]).toEqual({ period_number: 12, start_date: "2026-11-22", end_date: "2027-01-02", kind: "normal" }); // 5 weeks + the 53rd
      expect(rows[12]!.kind).toBe("adjustment");
      const kind = await db.owner.query("select kind from fiscal_calendar where id = $1", [calendarId]);
      expect(kind.rows[0]!.kind).toBe("4-4-5");
    });

    it("refuses an UPDATE of an audit entry", async () => {
      const o = await newOrg(db.pool);
      await cmd(o, "t1", { type: "taxCode.create", code: "X", name: "X" });
      let error = "";
      try {
        await db.owner.query("update audit_log set target_id = 'Y' where org_id = $1", [o.orgId]);
      } catch (e) {
        error = (e as Error).message;
      }
      expect(error).toMatch(/APPEND_ONLY/);
    });
  });
}
