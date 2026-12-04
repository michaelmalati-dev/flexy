// The store runs as the restricted application role (issue #22): row-level
// security applies, ledger rows can't be changed, and triggers can't be
// switched off from an application connection.

import { afterAll, describe, expect, it } from "vitest";
import { appTransaction, PgDocumentStore, type SqlPool } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase } from "./support";

/** The error message a promise rejects with, or "resolved". */
async function failure(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof Error ? e.message : String(e); }
}

if (!DATABASE_URL) {
  describe("Application role", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Application role", () => {
    it("runs store transactions as flexy_app, scoped to one organization", async () => {
      const a = await newOrg(db.pool);
      await newOrg(db.pool); // a second organization the first must not see
      await appTransaction(db.pool, a.orgId, async (c) => {
        const who = await c.query("select current_user as u");
        expect(who.rows[0]!.u).toBe("flexy_app");
        // No where clause: row-level security alone keeps org B out.
        const orgs = await c.query("select id from organization");
        expect(orgs.rows.map((r) => r.id)).toEqual([a.orgId]);
        const accounts = await c.query("select distinct org_id from account");
        expect(accounts.rows.map((r) => r.org_id)).toEqual([a.orgId]);
      }, { readOnly: true });
    });

    it("can't disable a trigger or update a posted line", async () => {
      const a = await newOrg(db.pool);
      expect(await failure(appTransaction(db.pool, a.orgId, (c) => c.query("alter table journal_line disable trigger journal_line_append_only"))))
        .toMatch(/must be owner/);
      expect(await failure(appTransaction(db.pool, a.orgId, (c) => c.query("update journal_line set functional_amount = 1"))))
        .toMatch(/permission denied/);
    });

    it("every store transaction switches to the application role first", async () => {
      // Record each connection's statements; every transaction must set the role
      // straight after it begins: organization setup, commands, postings and reads.
      const sessions: string[][] = [];
      const pool: SqlPool = {
        query: (text, values) => db.pool.query(text, values),
        connect: async () => {
          const c = await db.pool.connect();
          const log: string[] = [];
          sessions.push(log);
          return { query: (text: string, values?: unknown[]) => { log.push(text); return c.query(text, values); }, release: (e?: unknown) => c.release(e) };
        },
      };
      const a = await newOrg(pool);
      await new PgDocumentStore(pool, a.orgId).openItemsFor("00000000-0000-0000-0000-000000000000");
      await a.store.reader();
      expect(sessions.length).toBeGreaterThan(10);
      for (const log of sessions) {
        const begin = log.findIndex((t) => t.startsWith("begin"));
        expect(begin).toBe(0);
        expect(log[begin + 1]).toBe("set local role flexy_app");
        // Read-only work reads one snapshot (#23 L1).
        if (log[begin] !== "begin") expect(log[begin]).toBe("begin isolation level repeatable read read only");
      }
      expect(sessions.some((log) => log[0] === "begin isolation level repeatable read read only")).toBe(true);
    });

    it("the document store works under the application role", async () => {
      const a = await newOrg(db.pool);
      const docs = new PgDocumentStore(db.pool, a.orgId);
      expect(await docs.openItemsFor("00000000-0000-0000-0000-000000000000")).toEqual([]);
    });
  });
}
