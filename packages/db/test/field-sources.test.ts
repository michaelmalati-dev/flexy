// Defaults and the accuracy count on Postgres (DIM-5, AI-1): dimension
// defaults read back as the memory store keeps them, history comes from the
// party's approved bills, and an outcome counts only once its approval has
// posted, each suggestion once, at its latest approval.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { CommandEngine, type SetupCommand } from "@flexy/ledger";
import { CodingService, DocumentService, type DocumentResult } from "@flexy/documents";
import { appTransaction, loadSetup, PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(`expected saved, got ${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  return r;
}

async function supplier(o: Org) {
  const x = { ap: randomUUID(), party: randomUUID() };
  const commands = new CommandEngine(o.store);
  const run = async (command: SetupCommand) => {
    const r = await commands.execute({ key: randomUUID(), principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await run({ type: "account.create", account: { id: x.ap, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
  await run({ type: "party.create", party: { id: x.party, name: "Supplier Inc", roles: [{ role: "supplier", controlAccountId: x.ap, termsDays: 30, defaultTaxCode: "OUT_OF_SCOPE" }] } });
  await run({ type: "dimensionDefaults.set", accountId: o.ids.rent!, entityId: o.ids.us!, values: { [o.ids.dept!]: o.ids.ops! } });
  await run({ type: "dimensionDefaults.set", accountId: o.ids.rent!, values: { [o.ids.dept!]: o.ids.sales! } });
  await run({ type: "dimensionDefaults.set", principalId: o.ids.michael!, values: { [o.ids.dept!]: o.ids.sales! } });
  return { ...x, run };
}

if (!DATABASE_URL) {
  describe("Field sources on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Field sources on Postgres (DIM-5, AI-1)", () => {
    it("dimension defaults read back as the memory store keeps them; a set replaced whole, or removed", async () => {
      const o = await newOrg(db.pool);
      const x = await supplier(o);
      const memory = await appTransaction(db.pool, o.orgId, (c) => loadSetup(c, o.orgId), { readOnly: true });
      const step: SetupCommand = { type: "dimensionDefaults.set", accountId: o.ids.rent!, values: {} };
      await x.run(step);
      expect((await new CommandEngine(memory).execute({ key: "same", principalId: o.ids.michael!, command: step })).status).toBe("done");
      const s = await o.store.setup();
      expect(new Set(s.dimensionDefaults().map((d) => JSON.stringify(d)))).toEqual(new Set(memory.dimensionDefaults().map((d) => JSON.stringify(d))));
      expect(s.dimensionDefaults()).toHaveLength(2);
    });

    it("a party's history is read through an index on the version's party, not by reading every document (#131's timeout)", async () => {
      const o = await newOrg(db.pool);
      const x = await supplier(o);
      const c = await db.owner.connect();
      try {
        await c.query("begin");
        // With scans off, the plan uses an index only where one serves the party's filter.
        await c.query("set local enable_seqscan = off");
        const { rows } = await c.query(
          `explain select v.document_id from document d
             join document_version v on v.org_id = d.org_id and v.document_id = d.id and v.version = d.current_version
            where d.org_id = $1 and d.entity_id = $2 and d.kind = 'invoice' and d.direction = 'purchase' and d.status = 'approved'
              and v.header->>'partyId' = $3`, [o.orgId, o.ids.us!, x.party]);
        expect(rows.map((r) => String(r["QUERY PLAN"])).join("\n")).toContain("document_version_party");
        await c.query("rollback");
      } finally {
        c.release();
      }
    });

    it("history comes from approved bills; a changed suggestion counts at approval, and only approvals that posted count", async () => {
      const o = await newOrg(db.pool);
      const x = await supplier(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const coding = new CodingService(docs, service, new CommandEngine(o.store));
      const bill = (date: string, lines: object[]) => service.saveDraft({
        kind: "invoice", direction: "purchase", principalId: o.ids.michael!,
        header: { entityId: o.ids.us!, partyId: x.party, documentDate: date }, lines,
      });
      for (const day of ["01", "02"]) {
        const b = saved(await bill(`2026-12-${day}`, [{ accountId: o.ids.software!, unitPrice: "9.00" }]));
        saved(await service.approve(b.documentId, 1, o.ids.michael!));
      }
      const next = saved(await bill("2026-12-03", [{ unitPrice: "9.00" }, { accountId: o.ids.rent!, unitPrice: "1.00" }]));
      const [h, rent] = next.current.lines;
      expect([h!.accountId, h!.sources.accountId, h!.suggestions!.accountId!.agreeing]).toEqual([o.ids.software, "history", 2]);
      expect([rent!.dimensions[o.ids.dept!], rent!.sources[`dimensions.${o.ids.dept}`]]).toEqual([o.ids.ops, "account"]);
      expect([h!.dimensions[o.ids.dept!], h!.sources[`dimensions.${o.ids.dept}`]]).toEqual([o.ids.sales, "user"]);

      // The person changes the history's account, then an agent approves: nothing counts until a person releases it.
      const changed = saved(await service.saveDraft({
        documentId: next.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: o.ids.michael!,
        header: { entityId: o.ids.us!, partyId: x.party, documentDate: "2026-12-03" },
        lines: [{ lineId: h!.lineId, accountId: o.ids.supplies!, unitPrice: "9.00", dimensions: h!.dimensions }, { lineId: rent!.lineId, accountId: o.ids.rent!, unitPrice: "1.00" }],
      }));
      const before = (await coding.accuracy({ by: ["source", "field"] })).map((r) => [r.source, r.field, r.suggested]);
      const proposed = await service.approve(next.documentId, changed.version, o.ids.bot!);
      expect(proposed.status).toBe("proposed");
      expect((await coding.accuracy({ by: ["source", "field"] })).map((r) => [r.source, r.field, r.suggested])).toEqual(before);
      if (proposed.status !== "proposed") return;
      expect((await o.engine.approve(proposed.proposalId, o.ids.controller!)).status).toBe("posted");
      const rows = await coding.accuracy({ partyId: x.party, by: ["source", "field"] });
      expect(rows.find((r) => r.source === "history")).toEqual({ source: "history", field: "accountId", suggested: 1, kept: 0, changed: 1, accuracyBasisPoints: 0 });
      expect(rows.find((r) => r.source === "account")).toMatchObject({ suggested: 1, kept: 1 });
      // A refused approval writes outcomes that never count.
      await o.closePeriod("US", "dec");
      const late = saved(await bill("2026-12-04", [{ accountId: o.ids.supplies!, unitPrice: "1.00" }]));
      expect((await service.approve(late.documentId, 1, o.ids.michael!)).status).toBe("refused");
      expect(await coding.accuracy({ partyId: x.party, by: ["source", "field"] })).toEqual(rows);
      const { rows: stored } = await db.owner.query("select count(*)::int as n from suggestion_outcome where org_id = $1 and document_id = $2", [o.orgId, late.documentId]);
      expect(stored[0]!.n).toBeGreaterThan(0);
    });
  });
}
