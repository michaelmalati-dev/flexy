// #97 on Postgres (DOC-3, DOC-10, CTL-6): a correction keeps a quote's or
// purchase order's total on its side; a correction to a zero total is told
// so; an unknown principal reversing a settled document is told it is unknown.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { SetupCommand } from "@flexy/ledger";
import { DocumentService, PaymentService, type DocumentResult, type SaveDraftRequest } from "@flexy/documents";
import { PgDocumentStore, type SqlPool } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

const codes = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]);
const messages = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => e.message) : []);

async function world(o: Org, pool: SqlPool) {
  const acme = randomUUID(), paperco = randomUUID(), ap = randomUUID();
  let n = 0;
  const run = async (command: SetupCommand) => {
    const r = await o.commands.execute({ key: `nits-${n++}`, principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await run({ type: "account.create", account: { id: ap, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
  await run({ type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
  await run({ type: "party.create", party: { id: paperco, name: "PaperCo", roles: [{ role: "supplier", controlAccountId: ap, termsDays: 15 }] } });
  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine);
  /** An approved document of one 100.00 line, and how to correct it. */
  const approved = async (kind: SaveDraftRequest["kind"], direction: SaveDraftRequest["direction"]) => {
    const header = { entityId: o.ids.us!, partyId: direction === "sales" ? acme : paperco, documentDate: "2026-12-03" };
    const line = (quantity: string, unitPrice: string) => ({ accountId: direction === "sales" ? o.ids.software! : o.ids.supplies!, description: "Work", quantity, unitPrice });
    const d = await service.saveDraft({ kind, direction, principalId: o.ids.michael!, header, lines: [line("1", "100.00")] });
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    expect((await service.approve(d.documentId, 1, o.ids.michael!)).status).toBe("saved");
    const correct = (lines: ReturnType<typeof line>[]) => service.correct({ documentId: d.documentId, expectedVersion: 1, kind, direction, principalId: o.ids.michael!, header, lines });
    return { id: d.documentId, line, correct };
  };
  return { acme, docs, service, payments: new PaymentService(docs, o.engine), approved };
}

if (!DATABASE_URL) {
  describe("Correction follow-ups on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Correction follow-ups on Postgres (#97)", () => {
    it("refuses correcting an approved quote or purchase order below zero, and takes one that comes to zero", async () => {
      const w = await world(await newOrg(db.pool), db.pool);
      for (const [kind, direction, label] of [["quote", "sales", "quote"], ["order", "purchase", "purchase order"]] as const) {
        const doc = await w.approved(kind, direction);
        const r = await doc.correct([doc.line("1", "100.00"), doc.line("-1", "250.00")]);
        expect([codes(r), messages(r)]).toEqual([["TOTAL_CHANGES_SIDE"], [`A correction can't take this ${label}'s total past zero; void it and enter the right document instead`]]);
        expect(await w.docs.loadDocument(doc.id)).toMatchObject({ currentVersion: 1, status: "approved" });
        expect(codes(await doc.correct([doc.line("1", "100.00"), doc.line("-1", "100.00")]))).toEqual(["saved"]);
      }
    });

    it("tells a correction to a zero total that the corrected total is zero", async () => {
      const w = await world(await newOrg(db.pool), db.pool);
      const doc = await w.approved("invoice", "sales");
      const r = await doc.correct([doc.line("1", "100.00"), doc.line("-1", "100.00")]);
      expect([codes(r), messages(r)]).toEqual([["DOCUMENT_EMPTY"], ["The corrected total comes to zero; to cancel this sales invoice, void it instead"]]);
    });

    it("tells an unknown principal correcting or approving that it is unknown, before anything about the document (review of #118)", async () => {
      const w = await world(await newOrg(db.pool), db.pool);
      const quote = await w.approved("quote", "sales");
      const nobody = randomUUID();
      const below = [quote.line("1", "100.00"), quote.line("-1", "250.00")];
      expect(codes(await quote.correct(below))).toEqual(["TOTAL_CHANGES_SIDE"]);
      expect(codes(await w.service.correct({ documentId: quote.id, expectedVersion: 1, kind: "quote", direction: "sales", principalId: nobody,
        header: (await w.docs.loadVersion(quote.id, 1))!.header, lines: below }))).toEqual(["PRINCIPAL_UNKNOWN"]);
      const negative = await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: (await w.docs.loadDocument(quote.id))!.createdBy,
        header: { entityId: (await w.docs.loadDocument(quote.id))!.entityId, partyId: w.acme, documentDate: "2026-12-03" }, lines: [quote.line("-1", "100.00")] });
      if (negative.status !== "saved") throw new Error(JSON.stringify(negative));
      expect(codes(await w.service.approve(negative.documentId, 1, nobody))).toEqual(["PRINCIPAL_UNKNOWN"]);
      // A correction with no lines is told to add one.
      const invoice = await w.approved("invoice", "sales");
      const r = await invoice.correct([]);
      expect([codes(r), messages(r)]).toEqual([["DOCUMENT_EMPTY"], ["Add at least one line with an amount"]]);
    });

    it("tells an unknown principal voiding or unapproving a paid invoice that it is unknown", async () => {
      const o = await newOrg(db.pool);
      const w = await world(o, db.pool);
      const doc = await w.approved("invoice", "sales");
      const item = (await w.docs.openItemsFor(doc.id))[0]!.item.id;
      expect((await w.payments.record({ key: "pay", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: w.acme, role: "customer", direction: "in", date: "2026-12-05",
        currency: "USD", amount: "100.00", via: { accountId: o.ids.cash! }, applications: [{ itemId: item, amount: "100.00" }] })).status).toBe("posted");
      const nobody = randomUUID();
      expect(codes(await w.service.void(doc.id, 1, nobody))).toEqual(["PRINCIPAL_UNKNOWN"]);
      expect(codes(await w.service.unapprove(doc.id, 1, nobody))).toEqual(["PRINCIPAL_UNKNOWN"]);
      expect(await w.docs.loadDocument(doc.id)).toMatchObject({ currentVersion: 1, status: "approved" });
      expect(codes(await w.service.unapprove(doc.id, 1, o.ids.michael!))).toEqual(["SETTLED"]);
    });
  });
}
