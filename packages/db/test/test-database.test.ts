// How the Postgres suites themselves run (#23 M5, M6, L1; QA plan Q10):
// they fail rather than skip in CI, the stores log in as a plain member of
// flexy_app, and read-only store work reads one snapshot.

import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants } from "@flexy/ledger";
import { PgLedgerStore, type SqlClient, type SqlPool } from "../src";
import { DATABASE_URL, TEST_LOGIN, newOrg, requireDatabaseInCi, scratchDatabase, type Org } from "./support";

describe("Postgres suites in CI", () => {
  it("fail, not skip, when CI is set and DATABASE_URL is missing", () => {
    expect(() => requireDatabaseInCi({ CI: "true" })).toThrow(/DATABASE_URL/);
    expect(() => requireDatabaseInCi({ CI: "1", DATABASE_URL: "" })).toThrow(/DATABASE_URL/);
  });

  it("may skip on a developer's machine, and run when the database is there", () => {
    expect(() => requireDatabaseInCi({})).not.toThrow();
    expect(() => requireDatabaseInCi({ CI: "false" })).not.toThrow();
    expect(() => requireDatabaseInCi({ CI: "true", DATABASE_URL: "postgres://localhost/x" })).not.toThrow();
  });
});

function post(o: Org, key: string) {
  return o.engine.submit({
    mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" },
    journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount: 500n }, { accountId: o.ids.cash!, amount: -500n }] }],
  });
}

if (!DATABASE_URL) {
  describe("Test database roles", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  /**
   * Runs `work` on one plain connection of the stores' login, outside any store
   * transaction. The connection is closed after, not pooled: a session changed
   * by hand never goes back to the stores.
   */
  async function asLogin<T>(work: (c: SqlClient) => Promise<T>): Promise<T> {
    const c = await db.pool.connect();
    try {
      return await work(c);
    } finally {
      c.release(true);
    }
  }

  describe("Test database roles", () => {
    it("the stores' pool logs in as a role that owns nothing and is only a member of flexy_app", async () => {
      const { rows } = await asLogin((c) => c.query(
        `select session_user::text as login, r.rolsuper, r.rolcreaterole, r.rolbypassrls,
                (select count(*)::int from pg_class c where c.relowner = r.oid) as owned,
                (select array_agg(g.rolname::text) from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid) as member_of
           from pg_roles r where r.rolname = session_user`));
      expect(rows[0]).toEqual({ login: TEST_LOGIN, rolsuper: false, rolcreaterole: false, rolbypassrls: false, owned: 0, member_of: ["flexy_app"] });
    });

    it("direct SQL on the stores' pool fails at the call and points to db.owner", () => {
      // Outside a store transaction the login has no organization set, so row-level
      // security shows it no rows and raises no error: a check made that way would
      // pass while checking nothing. The stores only connect() (review of #86, S1).
      expect(() => db.pool.query("select 1")).toThrow(/db\.owner/);
    });

    it("migrations ran as another role, which owns the tables", async () => {
      const { rows } = await db.owner.query(
        "select session_user::text as login, (select tableowner::text from pg_tables where tablename = 'journal') as journal_owner");
      expect(rows[0]!.login).not.toBe(TEST_LOGIN);
      expect(rows[0]!.journal_owner).toBe(rows[0]!.login);
    });

    it("outside a store transaction the login still can't change the ledger or see across organizations", async () => {
      const o = await newOrg(db.pool);
      expect((await post(o, "k1")).status).toBe("posted");
      await asLogin(async (c) => {
        // No SET ROLE, no app.org_id: what RESET ROLE lands on.
        // Row-level security shows it nothing: no rows on a new connection, or (on a pooled
        // connection whose app.org_id was reset to '') an error from the policy itself.
        const seen = await c.query("select count(*)::int as n from journal").then((r) => r.rows[0]!.n, (e: Error) => e.message);
        expect([0, 'invalid input syntax for type uuid: ""']).toContain(seen);
        // Its grants refuse these even with its own organization set for the whole
        // session, where row-level security shows it its journal.
        await c.query("select set_config('app.org_id', $1, false)", [o.orgId]);
        expect((await c.query("select count(*)::int as n from journal")).rows[0]!.n).toBe(1);
        for (const sql of [
          "update journal set module = 'x'", "delete from journal_line", "truncate journal_text",
          "alter table journal disable trigger journal_append_only", "create table public.scratch (id int)",
        ]) {
          await expect(c.query(sql), sql).rejects.toThrow(/permission denied|must be owner/);
        }
      });
    });
  });

  describe("Read-only store work reads one snapshot (L1)", () => {
    it("the invariant reader never sees a balance cache ahead of its journals", async () => {
      const o = await newOrg(db.pool);
      expect((await post(o, "before")).status).toBe("posted");

      // A pool that lets one posting commit in the middle of the next read:
      // straight after the reader has listed the journals, before it reads the cache.
      let armed = false;
      let interleaved = 0;
      const racing: SqlPool = {
        query: (text, values) => db.pool.query(text, values),
        connect: async () => {
          const c = await db.pool.connect();
          const client: SqlClient & { release(err?: unknown): void } = {
            query: async (text, values) => {
              const result = await c.query(text, values);
              if (armed && text.startsWith("select id from journal where org_id")) {
                armed = false;
                expect((await post(o, "during")).status).toBe("posted");
                interleaved += 1;
              }
              return result;
            },
            release: (e) => c.release(e),
          };
          return client;
        },
      };
      armed = true;
      const reader = await new PgLedgerStore(racing, o.orgId).reader();
      expect(interleaved).toBe(1);
      // One snapshot: the journals and the cache agree, and neither has the posting that landed mid-read.
      expect(reader.allJournals().length).toBe(1);
      expect(checkInvariants(reader)).toEqual([]);
      // The next read sees it.
      expect((await o.store.reader()).allJournals().length).toBe(2);
    });
  });
}
