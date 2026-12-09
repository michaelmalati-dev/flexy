// Free text on Postgres (#99; LED-2, LED-12): the same table as the memory
// store's (packages/documents/test/free-text-cases.ts). Before this, NUL made
// Postgres throw, and an unpaired surrogate was either refused by jsonb or
// kept in a text column as U+FFFD, so the text kept wasn't the text hashed.
// Now every free-text field refuses them with the same code as the memory
// store, and clean text is kept exactly as typed.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex, verifyChains, type PostingRequest, type SetupCommand } from "@flexy/ledger";
import { DocumentService, PaymentService, TaxReturnService } from "@flexy/documents";
import { createOrganization, PgDocumentStore, type SqlPool } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";
import { FREE_TEXT_CASES, mismatchesOf, type TextWorld } from "../../documents/test/free-text-cases";

async function textWorld(o: Org, pool: SqlPool): Promise<TextWorld> {
  let n = 0;
  const run = async (command: SetupCommand) => {
    const r = await o.commands.execute({ key: `free-text-${n++}`, principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  const acme = randomUUID(), employee = randomUUID(), claims = randomUUID(), closer = randomUUID(), item = randomUUID(), badDebt = randomUUID();
  await run({ type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }] } });
  await run({ type: "account.create", account: { id: claims, code: "2150", name: "Employee claims payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "employee_claims" } });
  await run({ type: "party.create", party: { id: employee, name: "Ann Lee", roles: [{ role: "employee", controlAccountId: claims, termsDays: 0, noSignIn: true }] } });
  await run({ type: "principal.create", principal: { id: closer, kind: "person", name: "Closer", roles: ["close_periods"] } });
  await run({ type: "item.create", item: { id: item, code: "WIDGET", name: "Widget", unit: "each", currency: "USD", incomeAccountId: o.ids.software!, tracked: false } });
  await run({ type: "account.create", account: { id: badDebt, code: "6900", name: "Bad debts", type: "expense", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine);
  const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!, header: { entityId: o.ids.us!, partyId: acme, documentDate: "2026-12-03" },
    lines: [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "100.00" }] });
  if (d.status !== "saved") throw new Error(JSON.stringify(d));
  const a = await service.approve(d.documentId, 1, o.ids.michael!);
  if (a.status !== "saved") throw new Error(JSON.stringify(a));
  return {
    engine: o.engine, commands: o.commands, service, payments: new PaymentService(docs, o.engine), returns: new TaxReturnService(docs, o.engine), docs,
    ids: {
      // November is closed by Michael in newOrg, so he holds its lock.
      michael: o.ids.michael!, closer, us: o.ids.us!, cal: o.ids.cal!, nov: o.ids.nov!, cash: o.ids.cash!, software: o.ids.software!, receivables: o.ids.receivables!,
      rounding: o.ids.rounding!, badDebt, acme, employee, dimension: o.ids.dept!, value: o.ids.sales!, item, invoice: d.documentId, invoiceItem: (await docs.openItemsFor(d.documentId))[0]!.item.id,
    },
    fresh: () => randomUUID(),
  };
}

/** Clean text that a careless cleanup would change: a tab, a Windows line break, a combining accent, an emoji, a byte-order mark and a zero-width joiner. */
const AS_TYPED = "Tab\there\r\nNext line: Cafe\u0301 😀 \ufeffBOM \u200d end";

if (!DATABASE_URL) {
  describe("Free text on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Free text on Postgres (#99): every field refuses unstorable text and text past its cap, with the memory store's codes, and takes clean text at its cap", () => {
    let w: TextWorld;
    beforeAll(async () => { w = await textWorld(await newOrg(db.pool), db.pool); });
    for (const c of FREE_TEXT_CASES) it(c.field, async () => expect(await mismatchesOf(w, c)).toEqual([]));
  });

  describe("Free text on Postgres (#99)", () => {

    it("keeps clean text exactly as typed, and hashes what it keeps", async () => {
      const o = await newOrg(db.pool);
      const w = await textWorld(o, db.pool);
      const r = await o.engine.submit({ mode: "post", key: "as-typed", principalId: o.ids.michael!, source: { type: "manual_journal" }, journals: [{
        entityId: o.ids.us!, effectiveDate: "2026-12-03", description: AS_TYPED, lines: [
          { accountId: o.ids.cash!, amount: 100n, currency: "USD", description: AS_TYPED },
          { accountId: o.ids.software!, amount: -100n, currency: "USD" }] }] });
      if (r.status !== "posted") throw new Error(JSON.stringify(r));
      const journal = (await w.docs.loadJournal(r.journalIds[0]!))!;
      const { rows } = await db.owner.query("select digest, salt, body from journal_text where org_id = $1 and digest = any($2)",
        [o.orgId, [journal.descriptionDigest, journal.lines[0]!.descriptionDigest]]);
      expect(rows.map((t) => [t.body, sha256Hex(`${String(t.salt)}:${String(t.body)}`) === t.digest])).toEqual([[AS_TYPED, true], [AS_TYPED, true]]);
      const d = await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: o.ids.michael!,
        header: { entityId: o.ids.us!, partyId: w.ids.acme, documentDate: "2026-12-03", memo: AS_TYPED, reference: "Cafe\u0301" },
        lines: [{ accountId: o.ids.software!, description: AS_TYPED, quantity: "1", unitPrice: "10.00" }] });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      const v = (await w.docs.loadVersion(d.documentId, 1))!;
      expect([v.header.memo, v.header.reference, v.lines[0]!.description]).toEqual([AS_TYPED, "Cafe\u0301", AS_TYPED]);
      const reader = await o.store.reader();
      expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
    });

    it("refuses a request nested deeper than its text can be checked, instead of failing to keep it (review of #115)", async () => {
      const o = await newOrg(db.pool);
      const deep = (n: number, leaf: unknown): unknown => (n === 0 ? leaf : { a: deep(n - 1, leaf) });
      // An AI agent's posting becomes a proposal, which keeps the whole request as jsonb.
      const request = { mode: "post", key: "deep", principalId: o.ids.bot!, source: { type: "manual_journal" }, journals: [{ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [
        { accountId: o.ids.cash!, amount: 100n, currency: "USD" }, { accountId: o.ids.software!, amount: -100n, currency: "USD" }] }], extra: deep(40, "a\u0000") } as unknown as PostingRequest;
      const r = await o.engine.submit(request);
      expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["TEXT_INVALID"]);
      expect((await db.owner.query("select count(*)::int as n from proposal where org_id = $1", [o.orgId])).rows[0]!.n).toBe(0);
    });

    it("refuses an organization whose name can't be stored, before writing anything", async () => {
      const before = (await db.owner.query("select count(*)::int as n from organization")).rows[0]!.n as number;
      await expect(createOrganization(db.pool, { name: "Acme\u0000", reportingCurrency: "USD", owner: { name: "Michael" } })).rejects.toThrow(/^TEXT_INVALID: name/);
      await expect(createOrganization(db.pool, { name: "Acme", reportingCurrency: "USD", owner: { name: "Mi\ud800" } })).rejects.toThrow(/^TEXT_INVALID: owner\.name/);
      await expect(createOrganization(db.pool, { name: "x".repeat(201), reportingCurrency: "USD", owner: { name: "Michael" } })).rejects.toThrow(/^TEXT_TOO_LONG: name/);
      expect((await db.owner.query("select count(*)::int as n from organization")).rows[0]!.n).toBe(before);
    });
  });
}
