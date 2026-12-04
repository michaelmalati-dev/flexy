// #61 on Postgres: a words-only correction is a keyed commit that keeps the
// document's journals and replays; two tabs racing on one document leave one
// event, and the loser is told the document changed.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { verifyAuditChains, type SetupCommand } from "@flexy/ledger";
import { DocumentService, type DocumentResult, type SaveDraftRequest } from "@flexy/documents";
import type { SqlPool } from "../src";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

async function world(o: Org, pool: SqlPool) {
  const acme = randomUUID();
  const run = async (command: SetupCommand) => {
    const r = await o.commands.execute({ key: `intent-${command.type}`, principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await run({ type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine, { now: () => "2026-12-03T20:00:00.000Z" });
  const header = { entityId: o.ids.us!, partyId: acme, documentDate: "2026-12-03" };
  const line = (unitPrice: string) => ({ accountId: o.ids.software!, description: "Fee", quantity: "1", unitPrice });
  const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header, lines: [line("500.00")] });
  if (d.status !== "saved") throw new Error(JSON.stringify(d));
  expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
  const edit = (extra: Partial<SaveDraftRequest> = {}): SaveDraftRequest =>
    ({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!, header, lines: [line("500.00")], ...extra });
  /** Runs `twin` once, inside the next ledger commit, before it takes its locks. */
  const interleave = (twin: () => Promise<{ status: string }>) => {
    const commit = o.store.commit.bind(o.store);
    let raced = false;
    o.store.commit = async (plan, work) => {
      if (!raced) {
        raced = true;
        expect((await twin()).status).toBe("saved");
      }
      return commit(plan, work);
    };
  };
  return { id: d.documentId, docs, service, header, line, edit, interleave };
}

const refusal = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => [e.code, e.message]) : [[r.status]]);
function saved(r: DocumentResult) { if (r.status !== "saved") throw new Error(JSON.stringify(refusal(r))); return r; }

if (!DATABASE_URL) {
  describe("Postgres intent follow-ups", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres: document intents (#61)", () => {
    it("a words-only correction keeps the document's journals, posts none, and replays", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const before = (await w.docs.loadDocument(w.id))!;
      const journals = async () => (await db.owner.query("select count(*)::int as n from journal where org_id = $1", [o.orgId])).rows[0]!.n as number;
      const posted = await journals();
      const words = w.edit({ header: { ...w.header, memo: "Net 30, as agreed" } });
      const first = saved(await w.service.correct(words));
      expect(first.record).toMatchObject({ status: "approved", currentVersion: 2, eventCount: 2, journalIds: before.journalIds, number: before.number });
      expect(first.current.header.memo).toBe("Net 30, as agreed");
      const retry = saved(await w.service.correct(words));
      expect(retry.record).toEqual(first.record);
      expect(retry.current).toEqual(first.current);
      expect(await journals()).toBe(posted);
      expect(refusal(await w.service.correct(w.edit({ header: { ...w.header, memo: "Net 45" } }))).map((e) => e[0])).toEqual(["VERSION_STALE"]);
      // The journals it kept are the ones a later correction reverses.
      saved(await w.service.correct(w.edit({ expectedVersion: 2, lines: [w.line("450.00")] })));
      expect((await w.docs.openItemsFor(w.id))[0]!.open).toBe(45000n);
    });

    it("an amount written with other zeros replays the correction", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const first = saved(await w.service.correct(w.edit({ lines: [w.line("400.00")] })));
      expect(saved(await w.service.correct(w.edit({ lines: [w.line("400")] }))).record).toEqual(first.record);
    });

    it("two tabs correcting one version differently, raced: the loser is told the document changed", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      w.interleave(() => w.service.correct(w.edit({ lines: [w.line("90.00")] })));
      expect(refusal(await w.service.correct(w.edit({ lines: [w.line("80.00")] })))).toEqual([["VERSION_STALE", "The document changed since you opened it"]]);
      expect(await w.docs.loadDocument(w.id)).toMatchObject({ currentVersion: 2, eventCount: 2 });
      expect((await w.docs.loadVersion(w.id, 2))!.subtotal).toBe(9000n);
      expect((await w.docs.openItemsFor(w.id))[0]!.open).toBe(9000n);
    });

    // Two different events that each reverse the document's journal (review of #67, B1).
    for (const [winner, loser] of [["void", "unapprove"], ["unapprove", "void"], ["void", "amount"], ["amount", "void"], ["amount", "unapprove"], ["unapprove", "amount"]] as const) {
      it(`${winner} lands inside ${loser} by someone else: the loser is told the document changed`, async () => {
        const o = await newOrg(db.pool);
        const w = await world(o, db.pool);
        const run = (event: "void" | "unapprove" | "amount", who: string) =>
          event === "void" ? w.service.void(w.id, 1, who)
            : event === "unapprove" ? w.service.unapprove(w.id, 1, who)
              : w.service.correct(w.edit({ principalId: who, lines: [w.line(who === o.ids.michael ? "90.00" : "80.00")] }));
        w.interleave(() => run(winner, o.ids.michael!));
        expect(refusal(await run(loser, o.ids.controller!))).toEqual([["VERSION_STALE", "The document changed since you opened it"]]);
        expect((await w.docs.loadDocument(w.id))!.eventCount).toBe(2);
        const { rows } = await db.owner.query("select count(*)::int as n from journal where org_id = $1 and reverses_journal_id is not null", [o.orgId]);
        expect(rows[0]!.n).toBe(1);
      });
    }

    it("the same words-only correction sent four times at once: four answers alike, one new version", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const words = w.edit({ header: { ...w.header, memo: "Thanks" } });
      const all = await Promise.all([1, 2, 3, 4].map(() => w.service.correct(words)));
      const records = all.map((r) => saved(r).record);
      for (const r of records) expect(r).toEqual(records[0]);
      expect(records[0]).toMatchObject({ currentVersion: 2, eventCount: 2 });
      const { rows } = await db.owner.query("select count(*)::int as n from document_version where org_id = $1 and document_id = $2", [o.orgId, w.id]);
      expect(rows[0]!.n).toBe(2);
    });

    it("an AI agent's words-only correction is proposed, and saves when a person approves it", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const p = await w.service.correct(w.edit({ principalId: o.ids.bot!, header: { ...w.header, memo: "Agent memo" } }));
      if (p.status !== "proposed") throw new Error(JSON.stringify(p));
      expect(await w.docs.loadDocument(w.id)).toMatchObject({ currentVersion: 1, eventCount: 1 });
      expect((await o.engine.approve(p.proposalId, o.ids.controller!)).status).toBe("posted");
      expect(await w.docs.loadDocument(w.id)).toMatchObject({ status: "approved", currentVersion: 2, eventCount: 2 });
      expect(await w.docs.loadVersion(w.id, 2)).toMatchObject({ subtotal: 50000n, header: { memo: "Agent memo" } });
    });

    it("a person's correction goes ahead over an agent's waiting proposal, which goes back to the agent", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const agent = (version: number) => w.service.correct(w.edit({ principalId: o.ids.bot!, expectedVersion: version, header: { ...w.header, memo: "Agent memo" } }));
      const p = await agent(1);
      if (p.status !== "proposed") throw new Error(JSON.stringify(p));
      const mine = w.edit({ header: { ...w.header, memo: "Michael's memo" } });
      const r = saved(await w.service.correct(mine));
      expect(r.record).toMatchObject({ currentVersion: 2, eventCount: 2 });
      const status = async (id: string) => (await db.owner.query("select status from proposal where id = $1", [id])).rows[0]!.status;
      expect(await status(p.proposalId)).toBe("returned");
      // The return is logged: who returned it, the posting that replaced it, and why.
      const posting = (await db.owner.query("select id from posting where org_id = $1 and key_scope = 'natural' and request_key = $2", [o.orgId, `doc:${w.id}:1:correct`])).rows[0]!.id;
      expect(await o.store.loadCommand("natural", `proposal.return:doc:${w.id}:1:correct`)).toMatchObject({
        scopeEntityId: undefined, principalId: o.ids.michael, command: "proposal.return", targetType: "proposal", targetId: p.proposalId,
        oldValue: { status: "waiting", proposedBy: o.ids.bot }, newValue: { status: "returned", postingId: posting },
      });
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads)).toMatchObject({ ok: true });
      const late = await o.engine.approve(p.proposalId, o.ids.controller!);
      expect(late.status === "refused" && late.errors.map((e) => e.code)).toEqual(["PROPOSAL_NOT_WAITING"]);
      expect(saved(await w.service.correct(mine)).record).toEqual(r.record);
      // The agent proposes again on the new version, and a person approves it.
      const again = await agent(2);
      if (again.status !== "proposed") throw new Error(JSON.stringify(again));
      expect((await o.engine.approve(again.proposalId, o.ids.controller!)).status).toBe("posted");
      expect((await w.docs.loadVersion(w.id, 3))!.header.memo).toBe("Agent memo");
    });

    it("an agent's proposal that lands while the person's correction is checked is returned: the person isn't refused", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const load = o.store.loadProposalByKey.bind(o.store);
      let raced = false;
      let agent: DocumentResult | undefined;
      // The agent's proposal commits just after the person's first read of the key.
      o.store.loadProposalByKey = async (scope: string, key: string) => {
        const before = await load(scope, key);
        if (!raced && key === `doc:${w.id}:1:correct`) {
          raced = true;
          agent = await w.service.correct(w.edit({ principalId: o.ids.bot!, header: { ...w.header, memo: "Agent memo" } }));
        }
        return before;
      };
      const r = saved(await w.service.correct(w.edit({ lines: [w.line("450.00")] })));
      expect(r.record).toMatchObject({ currentVersion: 2, eventCount: 2 });
      if (agent?.status !== "proposed") throw new Error(JSON.stringify(agent));
      expect((await db.owner.query("select status from proposal where id = $1", [agent.proposalId])).rows[0]!.status).toBe("returned");
      expect(await o.store.loadCommand("natural", `proposal.return:doc:${w.id}:1:correct`)).toMatchObject({ targetId: agent.proposalId });
    });

    it("an agent's proposal that lands inside the person's commit is returned and logged", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const commit = o.store.commit.bind(o.store);
      let raced = false;
      let agent: DocumentResult | undefined;
      o.store.commit = async (plan, work) => {
        if (!raced) {
          raced = true;
          agent = await w.service.correct(w.edit({ principalId: o.ids.bot!, header: { ...w.header, memo: "Agent memo" } }));
        }
        return commit(plan, work);
      };
      const r = saved(await w.service.correct(w.edit({ lines: [w.line("450.00")] })));
      expect(r.record).toMatchObject({ currentVersion: 2, eventCount: 2 });
      if (agent?.status !== "proposed") throw new Error(JSON.stringify(agent));
      expect((await db.owner.query("select status from proposal where id = $1", [agent.proposalId])).rows[0]!.status).toBe("returned");
      expect(await o.store.loadCommand("natural", `proposal.return:doc:${w.id}:1:correct`)).toMatchObject({ targetId: agent.proposalId, principalId: o.ids.michael });
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads)).toMatchObject({ ok: true });
    });

    it("an agent proposes approving a draft that is then edited: a person approves the new version, and the proposal goes back", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: w.header, lines: [w.line("100.00")] }));
      const p = await w.service.approve(d.documentId, 1, o.ids.bot!);
      if (p.status !== "proposed") throw new Error(JSON.stringify(p));
      saved(await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: w.header, lines: [w.line("120.00")] }));
      const r = saved(await w.service.approve(d.documentId, 2, o.ids.controller!));
      expect(r.record).toMatchObject({ status: "approved", currentVersion: 2, eventCount: 1 });
      expect((await db.owner.query("select status from proposal where id = $1", [p.proposalId])).rows[0]!.status).toBe("returned");
      expect(await o.store.loadCommand("natural", `proposal.return:doc:${d.documentId}:0:approve`)).toMatchObject({ principalId: o.ids.controller, targetId: p.proposalId });
      const late = await o.engine.approve(p.proposalId, o.ids.controller!);
      expect(late.status === "refused" && late.errors.map((e) => e.code)).toEqual(["PROPOSAL_NOT_WAITING"]);
    });

    it("two people voiding at once, raced: one reversal, and the second person is told", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      w.interleave(() => w.service.void(w.id, 1, o.ids.michael!));
      expect(refusal(await w.service.void(w.id, 1, o.ids.controller!))).toEqual([["VERSION_STALE", "The document changed since you opened it"]]);
      expect(await w.docs.loadDocument(w.id)).toMatchObject({ status: "voided", eventCount: 2 });
    });
  });
}
