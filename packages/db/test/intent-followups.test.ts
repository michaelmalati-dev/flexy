// #61 on Postgres: a words-only correction is a keyed commit that keeps the
// document's journals and replays; two tabs racing on one document leave one
// event, and the loser is told the document changed.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { type SetupCommand } from "@flexy/ledger";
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
      const journals = async () => (await db.pool.query("select count(*)::int as n from journal where org_id = $1", [o.orgId])).rows[0]!.n as number;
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

    it("two people voiding at once, raced: one reversal, and the second person is told", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      w.interleave(() => w.service.void(w.id, 1, o.ids.michael!));
      expect(refusal(await w.service.void(w.id, 1, o.ids.controller!))).toEqual([["VERSION_STALE", "The document changed since you opened it"]]);
      expect(await w.docs.loadDocument(w.id)).toMatchObject({ status: "voided", eventCount: 2 });
    });
  });
}
