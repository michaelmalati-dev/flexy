// Free text on the memory store (#99; LED-2, LED-12): every free-text field
// refuses text that Postgres can't keep, with the same code Postgres gives
// (packages/db/test/free-text.test.ts runs the same table), and keeps clean
// text exactly as typed.

import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { CommandEngine, sha256Hex, verifyChains, type PostingRequest } from "@flexy/ledger";
import { TaxReturnService, type DocumentResult } from "../src";
import { A, BOT, CAL, DEPT, MICHAEL, NOV, SALES_DEPT, US } from "../../ledger/test/fixtures";
import { ACME, ANN, BADDEBT, WIDGET, world } from "./world";
import { FREE_TEXT_CASES, mismatchesOf, type TextWorld } from "./free-text-cases";

function saved<T extends { status: string }>(r: T): T { if (r.status !== "saved" && r.status !== "done") throw new Error(JSON.stringify(r)); return r; }

async function textWorld() {
  const w = await world();
  const closer = "p-closer";
  w.store.addPrincipal({ id: closer, kind: "person", name: "Closer", roles: ["close_periods"] });
  // November is closed in the fixture with no lock holder: Michael takes it, so it can be asked to reopen.
  saved(await w.cmd({ type: "period.reassignLock", entityId: US, periodId: NOV, module: "gl", lockHolderId: MICHAEL, reason: "Year-end close" }));
  const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" },
    lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "100.00" }] })) as Extract<DocumentResult, { status: "saved" }>;
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  const invoiceItem = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
  const text: TextWorld = {
    engine: w.engine, commands: new CommandEngine(w.store), service: w.service, payments: w.payments, returns: new TaxReturnService(w.docs, w.engine), docs: w.docs,
    ids: {
      michael: MICHAEL, closer, us: US, cal: CAL, nov: NOV, cash: A.cash, software: A.software, receivables: A.receivables, rounding: A.rounding, badDebt: BADDEBT,
      acme: ACME, employee: ANN, dimension: DEPT, value: SALES_DEPT, item: WIDGET, invoice: d.documentId, invoiceItem,
    },
    fresh: () => randomUUID(),
  };
  return { ...w, text };
}

/** Clean text that a careless cleanup would change: a tab, a Windows line break, a combining accent, an emoji, a byte-order mark and a zero-width joiner. */
const AS_TYPED = "Tab\there\r\nNext line: Cafe\u0301 😀 \ufeffBOM \u200d end";

describe("free text on the memory store (#99): every field refuses unstorable text and text past its cap, with one code each, and takes clean text at its cap", () => {
  let w: Awaited<ReturnType<typeof textWorld>>;
  beforeAll(async () => { w = await textWorld(); });
  for (const c of FREE_TEXT_CASES) it(c.field, async () => expect(await mismatchesOf(w.text, c)).toEqual([]));
});

describe("free text on the memory store (#99)", () => {

  it("keeps clean text exactly as typed, and hashes what it keeps", async () => {
    const w = await textWorld();
    const r = await w.engine.submit({ mode: "post", key: "as-typed", principalId: MICHAEL, source: { type: "manual_journal" }, journals: [{
      entityId: US, effectiveDate: "2026-12-03", description: AS_TYPED, lines: [
        { accountId: A.cash, amount: 100n, currency: "USD", description: AS_TYPED },
        { accountId: A.software, amount: -100n, currency: "USD" }] }] });
    if (r.status !== "posted") throw new Error(JSON.stringify(r));
    const journal = w.store.journal(r.journalIds[0]!)!;
    for (const digest of [journal.descriptionDigest!, journal.lines[0]!.descriptionDigest!]) {
      const kept = w.store.text(digest)!;
      expect([kept.body, sha256Hex(`${kept.salt}:${kept.body}`)]).toEqual([AS_TYPED, digest]);
    }
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-03", memo: AS_TYPED, reference: "Cafe\u0301" },
      lines: [{ accountId: A.software, description: AS_TYPED, quantity: "1", unitPrice: "10.00" }] })) as Extract<DocumentResult, { status: "saved" }>;
    const v = (await w.docs.loadVersion(d.documentId, 1))!;
    expect([v.header.memo, v.header.reference, v.lines[0]!.description]).toEqual([AS_TYPED, "Cafe\u0301", AS_TYPED]);
    expect(verifyChains(w.store.allJournals(), w.store.chainHeads()).ok).toBe(true);
  });

  it("refuses a request nested deeper than its text can be checked, which Postgres would fail to keep (review of #115)", async () => {
    const w = await textWorld();
    const deep = (n: number, leaf: unknown): unknown => (n === 0 ? leaf : { a: deep(n - 1, leaf) });
    // An AI agent's posting becomes a proposal, which keeps the whole request.
    const request = { mode: "post", key: "deep", principalId: BOT, source: { type: "manual_journal" }, journals: [{ entityId: US, effectiveDate: "2026-12-03", lines: [
      { accountId: A.cash, amount: 100n, currency: "USD" }, { accountId: A.software, amount: -100n, currency: "USD" }] }], extra: deep(40, "a\u0000") } as unknown as PostingRequest;
    const r = await w.engine.submit(request);
    expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["TEXT_INVALID"]);
  });
});
