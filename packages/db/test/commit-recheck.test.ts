// The M2 interleavings on Postgres (#55, from the #47 review): a soft close
// or a role change that lands after validation and before the commit takes
// its locks is seen under the locks (CLS-1, AI-4). So is a change to the
// poster, the agent's owner or the approver (CTL-4, AI-6), made by direct SQL.

import { afterAll, describe, expect, it } from "vitest";
import type { PostingRequest, PostingResult, SetupCommand } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
const req = (o: Org, key: string, principalId: string): PostingRequest => ({
  mode: "post", key, principalId, source: { type: "manual_journal" },
  journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount: 100n }, { accountId: o.ids.cash!, amount: -100n }] }],
});

/** Runs `change` once, inside the next commit, before it takes its locks. */
function interleave(o: Org, change: () => Promise<unknown>) {
  const commit = o.store.commit.bind(o.store);
  let done = false;
  o.store.commit = async (plan, work) => {
    if (!done) { done = true; await change(); }
    return commit(plan, work);
  };
}

let n = 0;
async function command(o: Org, c: SetupCommand) {
  const r = await o.commands.execute({ key: `recheck-${n++}`, principalId: o.ids.michael!, command: c });
  if (r.status !== "done") throw new Error(JSON.stringify(r));
}
const softClose = (o: Org): SetupCommand => ({ type: "period.setStatus", entityId: o.ids.us!, periodId: o.ids.dec!, module: "gl", status: "soft_closed" });

/** The AI agent proposes a journal; returns the proposal's ID. */
async function proposal(o: Org): Promise<string> {
  const p = await o.engine.submit(req(o, "ai", o.ids.bot!));
  if (p.status !== "proposed") throw new Error(JSON.stringify(p));
  return p.proposalId;
}

if (!DATABASE_URL) {
  describe("Postgres commit rechecks", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: soft close rechecked under the locks (CLS-1)", () => {
    it("refuses a posting by someone without soft_close when the period soft-closes after validation", async () => {
      const o = await newOrg(db.pool);
      interleave(o, () => command(o, softClose(o)));
      expect(codes(await o.engine.submit(req(o, "k", o.ids.controller!)))).toEqual(["PERIOD_SOFT_CLOSED"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
    });

    it("still lets the soft-close role post when the period soft-closes after validation", async () => {
      const o = await newOrg(db.pool);
      interleave(o, () => command(o, softClose(o)));
      expect((await o.engine.submit(req(o, "k", o.ids.michael!))).status).toBe("posted");
    });

    it("refuses when the poster loses the soft-close role after validation", async () => {
      const o = await newOrg(db.pool);
      await command(o, softClose(o));
      interleave(o, () => command(o, { type: "principal.setRoles", principalId: o.ids.michael!, roles: ["admin"] }));
      expect(codes(await o.engine.submit(req(o, "k", o.ids.michael!)))).toEqual(["PERIOD_SOFT_CLOSED"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
    });
  });

  // The changes below are made by direct SQL on another connection, after
  // approve() validated and before its commit takes the locks.
  describe("Postgres: the approver rechecked under the locks (CTL-4, AI-6, #55)", () => {
    const sql = (text: string, values: unknown[]) => db.owner.query(text, values);
    const untouched = async (o: Org, proposalId: string) => {
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
      expect((await o.store.loadProposal(proposalId))!.status).toBe("waiting");
    };

    it("refuses when the approver loses the approval role", async () => {
      const o = await newOrg(db.pool);
      const id = await proposal(o);
      interleave(o, () => sql("update principal set roles = '{}' where id = $1", [o.ids.controller]));
      expect(codes(await o.engine.approve(id, o.ids.controller!))).toEqual(["NOT_AUTHORIZED"]);
      await untouched(o, id);
    });

    it("refuses when the approver stops being a person", async () => {
      const o = await newOrg(db.pool);
      const id = await proposal(o);
      interleave(o, () => sql("update principal set kind = 'app' where id = $1", [o.ids.controller]));
      expect(codes(await o.engine.approve(id, o.ids.controller!))).toEqual(["APPROVER_NOT_PERSON"]);
      await untouched(o, id);
    });

    it("refuses when the approver becomes the agent's owner: self-approval is checked again", async () => {
      const o = await newOrg(db.pool);
      const id = await proposal(o);
      interleave(o, () => sql("update principal set owner_principal_id = $2 where id = $1", [o.ids.bot, o.ids.controller]));
      expect(codes(await o.engine.approve(id, o.ids.controller!))).toEqual(["SELF_APPROVAL"]);
      await untouched(o, id);
    });

    it("releases when nothing changed", async () => {
      const o = await newOrg(db.pool);
      const id = await proposal(o);
      interleave(o, async () => undefined);
      expect((await o.engine.approve(id, o.ids.controller!)).status).toBe("posted");
    });
  });

  describe("Postgres: the poster rechecked under the locks (AI-6, #55)", () => {
    it("refuses a posting when the poster is deleted after validation", async () => {
      const o = await newOrg(db.pool);
      interleave(o, () => db.owner.query("delete from principal where id = $1", [o.ids.controller]));
      expect(codes(await o.engine.submit(req(o, "k", o.ids.controller!)))).toEqual(["PRINCIPAL_UNKNOWN"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
    });

    // Kept last: it removes a check constraint from this file's scratch database.
    it("refuses a release when the agent loses its owner", async () => {
      const o = await newOrg(db.pool);
      const id = await proposal(o);
      // The database itself refuses an agent without an owner...
      await expect(db.owner.query("update principal set owner_principal_id = null where id = $1", [o.ids.bot])).rejects.toThrow(/check constraint/);
      // ...so the engine's own recheck is reached only with that constraint gone.
      const { rows } = await db.owner.query(
        "select conname from pg_constraint where conrelid = 'principal'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%owner_principal_id%'");
      expect(rows).toHaveLength(1);
      await db.owner.query(`alter table principal drop constraint ${String(rows[0]!.conname)}`);
      interleave(o, () => db.owner.query("update principal set owner_principal_id = null where id = $1", [o.ids.bot]));
      expect(codes(await o.engine.approve(id, o.ids.controller!))).toEqual(["NOT_AUTHORIZED"]);
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
      expect((await o.store.loadProposal(id))!.status).toBe("waiting");
    });
  });

  describe("Postgres: a settlement ID already taken (#28 L3, found by the strict memory store)", () => {
    it("refuses it with SETTLEMENT_INVALID, as the memory store does", async () => {
      const o = await newOrg(db.pool);
      const i = o.ids;
      const party = crypto.randomUUID();
      expect((await o.commands.execute({ key: "party", principalId: i.michael!, command: { type: "party.create", party: { id: party, name: "Acme", roles: [{ role: "customer", controlAccountId: i.receivables!, termsDays: 30 }] } } })).status).toBe("done");
      const item = (id: string) => ({ id, entityId: i.us!, partyId: party, controlAccountId: i.receivables!, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" });
      const d = crypto.randomUUID(), c = crypto.randomUUID(), s1 = crypto.randomUUID();
      const settle = { id: s1, entityId: i.us!, type: "cash" as const, debitItemId: d, creditItemId: c, amount: 40n, functionalAmount: 40n, date: "2026-12-03" };
      const first = await o.engine.submit({ mode: "post", key: "a", principalId: i.controller!, source: { type: "money.in" }, openItems: [item(d), item(c)], settlements: [settle],
        journals: [{ entityId: i.us!, effectiveDate: "2026-12-03", lines: [{ accountId: i.receivables!, amount: 100n, subledgerRecordId: d, partyId: party }, { accountId: i.receivables!, amount: -100n, subledgerRecordId: c, partyId: party }] }] });
      expect(first.status).toBe("posted");
      const second = await o.engine.submit({ mode: "post", key: "b", principalId: i.controller!, source: { type: "money.in" }, settlements: [settle], journals: [] });
      expect(codes(second)).toEqual(["SETTLEMENT_INVALID"]);
    });
  });
}
