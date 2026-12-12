// An account's control flag can't change once the account has posted lines
// or open items, on Postgres (#119; CLS-11): the command refuses as on the
// memory store, and the database refuses the store's login (0071), in one
// transaction or in two at once.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, dimensionSetId, type CommandResult, type PostingResult, type SetupCommand } from "@flexy/ledger";
import { beginAppTransaction, type SqlClient } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "./support";

const codes = (r: CommandResult | PostingResult): string[] => (r.status === "refused" ? r.errors.map((e) => e.code) : []);
const LOCKED = (code: string) => ({
  code: "CONTROL_FLAG_LOCKED", field: "controlSubledger",
  message: `Account ${code} has posted lines or open items, so the subledger it belongs to can't change`,
});
const DB_LOCKED = (code: string) => `CONTROL_FLAG_LOCKED: account ${code} has posted lines or open items; the subledger it belongs to can't change`;

const cmd = (o: Org, command: SetupCommand) => o.commands.execute({ key: randomUUID(), principalId: o.ids.michael!, command });
const flag = (accountId: string, controlSubledger: string | undefined): SetupCommand =>
  ({ type: "account.update", accountId, changes: { controlSubledger } });

async function customer(o: Org): Promise<string> {
  const id = randomUUID();
  const r = await cmd(o, { type: "party.create", party: { id, name: "Acme", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  return id;
}

/** An invoice: receivables names its open item; software income takes the other side. */
async function invoice(o: Org, partyId: string): Promise<void> {
  const itemId = randomUUID();
  const r = await o.engine.submit({
    mode: "post", key: randomUUID(), principalId: o.ids.controller!, source: { type: "money.in" },
    openItems: [{ id: itemId, entityId: o.ids.us!, partyId, controlAccountId: o.ids.receivables!, subledger: "receivables", currency: "USD", openedOn: "2026-12-03" }],
    journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [
      { accountId: o.ids.receivables!, amount: 10000n, partyId, subledgerRecordId: itemId }, { accountId: o.ids.software!, amount: -10000n },
    ] }],
  });
  if (r.status !== "posted") throw new Error(JSON.stringify(r));
}

async function control(db: ScratchDatabase, accountId: string): Promise<string | null> {
  const { rows } = await db.owner.query("select control_subledger from account where id = $1", [accountId]);
  return rows[0]!.control_subledger as string | null;
}

/** A connection of the store's login inside an application transaction. */
async function appSession(db: ScratchDatabase, o: Org, isolation = ""): Promise<SqlClient & { release(): void }> {
  const c = await db.pool.connect() as SqlClient & { release(): void };
  if (isolation) {
    await c.query(`begin isolation level ${isolation}`);
    await c.query("set local role flexy_app");
    await c.query("select set_config('app.org_id', $1, true)", [o.orgId]);
  } else {
    await beginAppTransaction(c, o.orgId);
  }
  return c;
}

/** By hand, as the store's login: the next journal of the US entity, with one line on `accountId` that names no item, and its other side on supplies. */
async function strayJournal(c: SqlClient, o: Org): Promise<string> {
  const journal = randomUUID();
  const { rows: [p] } = await c.query(
    "insert into posting (org_id, key_scope, request_key, request_hash, principal_id, result) values ($1, 'natural', $2, $3, $4, '{}') returning id",
    [o.orgId, randomUUID(), "e".repeat(64), o.ids.michael]);
  await c.query("insert into dimension_set (id, org_id) values ($1, $2) on conflict (org_id, id) do nothing", [dimensionSetId({}), o.orgId]);
  await c.query("select * from lock_entity_chain($1)", [o.ids.us]);
  await c.query(
    `insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                          journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
     select $1, $2, $3, $4, $5, coalesce(c.last_sequence_no, 0) + 1, '2026-12-03', $6, now(), 'standard', 'gl', 'money.in', $7, 'USD', 'USD',
            coalesce(c.last_hash, repeat('0', 64)), $8
       from (select 1) one left join entity_chain c on c.entity_id = $4`,
    [journal, o.orgId, p!.id, o.ids.us, o.ids.base, o.ids.dec, o.ids.michael, randomUUID().replaceAll("-", "").repeat(2)]);
  return journal;
}
const strayLine = (c: SqlClient, o: Org, journal: string, lineNo: number, accountId: string, amount: number) => c.query(
  `insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                             dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                             reporting_scale, reporting_amount, tax_code)
   values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, '2026-12-03', $7, $8, 'USD', 2, $9, 2, $9, 2, $9, 'OUT_OF_SCOPE')`,
  [journal, lineNo, o.orgId, o.ids.us, o.ids.base, o.ids.dec, accountId, dimensionSetId({}), amount]);

/** Whether a statement is still waiting after a moment: it is blocked on a lock, not slow. */
async function stillWaiting(p: Promise<unknown>): Promise<boolean> {
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 400));
  return !settled;
}

if (!DATABASE_URL) {
  describe("The control flag on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db: ScratchDatabase = await scratchDatabase();
  afterAll(() => db.drop());

  describe("account.update on Postgres: the control flag is fixed once the account is in use (#119)", () => {
    it("refuses the flag off, on, or to another subledger on accounts with posted lines, and writes nothing", async () => {
      const o = await newOrg(db.pool);
      await invoice(o, await customer(o));
      const audit = (await db.owner.query("select count(*)::int as n from audit_log where org_id = $1", [o.orgId])).rows[0]!.n;
      expect(await cmd(o, flag(o.ids.receivables!, undefined))).toEqual({ status: "refused", errors: [LOCKED("1100")] });
      expect(await cmd(o, flag(o.ids.receivables!, "payables"))).toEqual({ status: "refused", errors: [LOCKED("1100")] });
      expect(await cmd(o, flag(o.ids.software!, "receivables"))).toEqual({ status: "refused", errors: [LOCKED("6300")] });
      expect(await control(db, o.ids.receivables!)).toBe("receivables");
      expect(await control(db, o.ids.software!)).toBeNull();
      expect((await db.owner.query("select count(*)::int as n from audit_log where org_id = $1", [o.orgId])).rows[0]!.n).toBe(audit);
      // The issue's sequence stops at its first step, so the line with no item is still refused.
      const stray = await o.engine.submit({ mode: "post", key: "stray", principalId: o.ids.controller!, source: { type: "money.in" },
        journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.receivables!, amount: 500n }, { accountId: o.ids.software!, amount: -500n }] }] });
      expect(codes(stray)).toContain("SUBLEDGER_RECORD_MISSING");
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("refuses on an account that has an open item and no line yet", async () => {
      const o = await newOrg(db.pool);
      const party = await customer(o);
      await db.owner.query(
        `insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, opened_on)
         values ($1, $2, $3, $4, $5, 'receivables', 'USD', '2026-12-03')`, [randomUUID(), o.orgId, o.ids.us, party, o.ids.supplies]);
      expect(await cmd(o, flag(o.ids.supplies!, "receivables"))).toEqual({ status: "refused", errors: [LOCKED("6200")] });
    });

    it("allows the change, either way, on an account nothing has posted to; other changes to an account in use go through", async () => {
      const o = await newOrg(db.pool);
      expect((await cmd(o, flag(o.ids.receivables!, undefined))).status).toBe("done");
      expect(await control(db, o.ids.receivables!)).toBeNull();
      expect((await cmd(o, flag(o.ids.receivables!, "receivables"))).status).toBe("done");
      expect((await cmd(o, flag(o.ids.supplies!, "payables"))).status).toBe("done");
      expect(await control(db, o.ids.supplies!)).toBe("payables");
      await invoice(o, await customer(o));
      expect((await cmd(o, { type: "account.update", accountId: o.ids.receivables!, changes: { name: "Trade debtors", controlSubledger: "receivables" } })).status).toBe("done");
      expect((await cmd(o, { type: "account.update", accountId: o.ids.receivables!, changes: { lockedFrom: "2027-01-01" } })).status).toBe("done");
      expect(await control(db, o.ids.receivables!)).toBe("receivables");
    });
  });

  describe("the database refuses the store's login (0071, #119)", () => {
    it("in one transaction: off, a line with no item, and back on is refused", async () => {
      const o = await newOrg(db.pool);
      // Receivables has nothing posted yet, so switching it off is allowed. Back on isn't, once the line is there.
      const c = await appSession(db, o);
      try {
        await c.query("update account set control_subledger = null where id = $1", [o.ids.receivables]);
        const journal = await strayJournal(c, o);
        await strayLine(c, o, journal, 1, o.ids.receivables!, 100);
        await strayLine(c, o, journal, 2, o.ids.supplies!, -100);
        await expect(c.query("update account set control_subledger = 'receivables' where id = $1", [o.ids.receivables])).rejects.toThrow(DB_LOCKED("1100"));
      } finally {
        await c.query("rollback");
        c.release();
      }
      // With lines and an item committed, the first step is refused too.
      await invoice(o, await customer(o));
      const again = await appSession(db, o);
      try {
        await expect(again.query("update account set control_subledger = null where id = $1", [o.ids.receivables])).rejects.toThrow(DB_LOCKED("1100"));
      } finally {
        await again.query("rollback");
        again.release();
      }
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("two transactions, line first: the flag change waits for the line, then is refused", async () => {
      const o = await newOrg(db.pool);
      const poster = await appSession(db, o);
      const changer = await appSession(db, o);
      try {
        const journal = await strayJournal(poster, o);
        await strayLine(poster, o, journal, 1, o.ids.supplies!, 100);
        await strayLine(poster, o, journal, 2, o.ids.cash!, -100);
        // Not committed yet: the change can't see the line, so it must wait for it.
        const change = changer.query("update account set control_subledger = 'payables' where id = $1", [o.ids.supplies]);
        const outcome = change.then(() => "changed", (e: Error) => e.message);
        expect(await stillWaiting(change)).toBe(true);
        await poster.query("commit");
        expect(await outcome).toBe(DB_LOCKED("6200"));
      } finally {
        await poster.query("rollback");
        await changer.query("rollback");
        poster.release();
        changer.release();
      }
      // The line committed on a plain account, and the account stays plain.
      expect(await control(db, o.ids.supplies!)).toBeNull();
      expect((await db.owner.query("select count(*)::int as n from journal_line where org_id = $1 and account_id = $2", [o.orgId, o.ids.supplies])).rows[0]!.n).toBe(1);
    });

    it("two transactions, flag first: the line waits for the flag, then is checked against it", async () => {
      const o = await newOrg(db.pool);
      const poster = await appSession(db, o);
      const changer = await appSession(db, o);
      try {
        await changer.query("update account set control_subledger = 'payables' where id = $1", [o.ids.supplies]);
        const journal = await strayJournal(poster, o);
        // A temp table named account must not keep the line from waiting on the real row.
        await poster.query("create temp table account as select * from public.account where false");
        const line = strayLine(poster, o, journal, 1, o.ids.supplies!, 100);
        const outcome = line.then(() => "inserted", (e: Error) => e.message);
        expect(await stillWaiting(line)).toBe(true);
        await changer.query("commit");
        expect(await outcome).toBe("Line 1 posts to a payables control account without naming its item");
      } finally {
        await poster.query("rollback");
        await poster.query("drop table if exists pg_temp.account");
        await changer.query("rollback");
        poster.release();
        changer.release();
      }
      expect(await control(db, o.ids.supplies!)).toBe("payables");
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("two transactions, open item first: the flag change waits for the item, then is refused", async () => {
      const o = await newOrg(db.pool);
      const party = await customer(o);
      const opener = await appSession(db, o);
      const changer = await appSession(db, o);
      try {
        await opener.query(
          `insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, opened_on)
           values ($1, $2, $3, $4, $5, 'receivables', 'USD', '2026-12-03')`, [randomUUID(), o.orgId, o.ids.us, party, o.ids.receivables]);
        const change = changer.query("update account set control_subledger = null where id = $1", [o.ids.receivables]);
        const outcome = change.then(() => "changed", (e: Error) => e.message);
        expect(await stillWaiting(change)).toBe(true);
        await opener.query("commit");
        expect(await outcome).toBe(DB_LOCKED("1100"));
      } finally {
        await opener.query("rollback");
        await changer.query("rollback");
        opener.release();
        changer.release();
      }
      expect(await control(db, o.ids.receivables!)).toBe("receivables");
    });

    it("the flag changes only at READ COMMITTED, where the check sees what committed while it waited", async () => {
      const o = await newOrg(db.pool);
      const c = await appSession(db, o, "repeatable read");
      try {
        await expect(c.query("update account set control_subledger = null where id = $1", [o.ids.receivables]))
          .rejects.toThrow("CONTROL_FLAG_LOCKED: the subledger account 1100 belongs to changes only in a READ COMMITTED transaction");
      } finally {
        await c.query("rollback");
        c.release();
      }
    });
  });
}
