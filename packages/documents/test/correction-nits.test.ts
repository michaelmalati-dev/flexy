// Follow-ups from the reviews of #77 and #82 (#97; DOC-3, DOC-10, CTL-6):
// a correction keeps a quote's or purchase order's total on its side, as
// approval does; a correction to a zero total is told so; and an unknown
// principal reversing a settled document is told it is unknown, not that a
// period is closed or that something is settled.

import { describe, expect, it } from "vitest";
import type { DocumentResult } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, PAPERCO, world } from "./world";

const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
const codes = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]);
const messages = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => e.message) : []);

describe("corrections of documents that post nothing keep their total's side (#97)", () => {
  for (const [kind, direction, party, account, label] of [["quote", "sales", ACME, A.software, "quote"], ["order", "purchase", PAPERCO, A.supplies, "purchase order"]] as const) {
    it(`refuses correcting an approved ${label} of 100.00 to lines of 100.00 and -250.00, and takes one that comes to zero`, async () => {
      const w = await world();
      const header = { entityId: US, partyId: party, documentDate: "2026-12-03" };
      const line = (quantity: string, unitPrice: string) => ({ accountId: account, description: "Work", quantity, unitPrice });
      const d = saved(await w.draft(kind, direction, { header, lines: [line("1", "100.00")] }));
      saved(await w.service.approve(d.documentId, 1, MICHAEL));
      const correct = (lines: ReturnType<typeof line>[]) => w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind, direction, principalId: MICHAEL, header, lines });
      const r = await correct([line("1", "100.00"), line("-1", "250.00")]);
      expect([codes(r), messages(r)]).toEqual([["TOTAL_CHANGES_SIDE"], [`A correction can't take this ${label}'s total past zero; void it and enter the right document instead`]]);
      expect(await w.docs.loadDocument(d.documentId)).toMatchObject({ currentVersion: 1, status: "approved" });
      // Approval takes a quote or order of nothing, so a correction to nothing is saved.
      expect(codes(await correct([line("1", "100.00"), line("-1", "100.00")]))).toEqual(["saved"]);
    });
  }
});

describe("a correction to a zero total is told the corrected total is zero (#97)", () => {
  for (const [kind, direction, party, account, label] of [["invoice", "sales", ACME, A.software, "sales invoice"], ["invoice", "purchase", PAPERCO, A.supplies, "bill"]] as const) {
    it(`a ${label} corrected to lines that net to nothing`, async () => {
      const w = await world();
      const header = { entityId: US, partyId: party, documentDate: "2026-12-03" };
      const line = (quantity: string) => ({ accountId: account, description: "Work", quantity, unitPrice: "100.00" });
      const d = saved(await w.draft(kind, direction, { header, lines: [line("1")] }));
      saved(await w.service.approve(d.documentId, 1, MICHAEL));
      const r = await w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind, direction, principalId: MICHAEL, header, lines: [line("1"), line("-1")] });
      expect([codes(r), messages(r)]).toEqual([["DOCUMENT_EMPTY"], [`The corrected total comes to zero; to cancel this ${label}, void it instead`]]);
      expect(await w.docs.loadDocument(d.documentId)).toMatchObject({ currentVersion: 1, status: "approved" });
    });
  }
});

describe("an unknown principal reversing a settled document is told it is unknown (#97, CTL-6)", () => {
  it("void and unapprove of a paid invoice by nobody: PRINCIPAL_UNKNOWN, not PERIOD_CLOSED or SETTLED", async () => {
    const w = await world();
    const d = saved(await w.draft("invoice", "sales", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" },
      lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "100.00" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const item = (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
    expect((await w.payments.record({ key: "pay", principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date: "2026-12-05",
      currency: "USD", amount: "100.00", via: { accountId: A.cash }, applications: [{ itemId: item, amount: "100.00" }] })).status).toBe("posted");
    expect(codes(await w.service.void(d.documentId, 1, "p-nobody"))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await w.service.unapprove(d.documentId, 1, "p-nobody"))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(await w.docs.loadDocument(d.documentId)).toMatchObject({ currentVersion: 1, status: "approved" });
    // A known person is still told what stands in the way.
    expect(codes(await w.service.unapprove(d.documentId, 1, MICHAEL))).toEqual(["SETTLED"]);
  });
});

describe("every document command checks its principal first (review of #118, CTL-6)", () => {
  it("tells an unknown principal it is unknown when it corrects, previews or approves, before anything about the document", async () => {
    const w = await world();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const line = (quantity: string, unitPrice: string) => ({ accountId: A.software, description: "Work", quantity, unitPrice });
    const quote = saved(await w.draft("quote", "sales", { header, lines: [line("1", "100.00")] }));
    saved(await w.service.approve(quote.documentId, 1, MICHAEL));
    const invoice = saved(await w.draft("invoice", "sales", { header, lines: [line("1", "100.00")] }));
    saved(await w.service.approve(invoice.documentId, 1, MICHAEL));
    const negative = saved(await w.draft("invoice", "sales", { header, lines: [line("-1", "100.00")] }));
    const correct = (documentId: string, kind: "quote" | "invoice", principalId: string) =>
      ({ documentId, expectedVersion: 1, kind, direction: "sales" as const, principalId, header, lines: [line("1", "100.00"), line("-1", "250.00")] });
    // Below zero: a known person is told about the total; nobody is told nobody is known.
    expect(codes(await w.service.correct(correct(quote.documentId, "quote", MICHAEL)))).toEqual(["TOTAL_CHANGES_SIDE"]);
    expect(codes(await w.service.correct(correct(quote.documentId, "quote", "p-nobody")))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await w.service.correct(correct(invoice.documentId, "invoice", "p-nobody")))).toEqual(["PRINCIPAL_UNKNOWN"]);
    const preview = await w.service.previewCorrection(correct(invoice.documentId, "invoice", "p-nobody"));
    expect(preview.status === "refused" && preview.errors.map((e) => e.code)).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(codes(await w.service.approve(negative.documentId, 1, MICHAEL))).toEqual(["TOTAL_WRONG_SIGN"]);
    expect(codes(await w.service.approve(negative.documentId, 1, "p-nobody"))).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect([(await w.docs.loadDocument(quote.documentId))!.currentVersion, (await w.docs.loadDocument(invoice.documentId))!.currentVersion]).toEqual([1, 1]);
  });

  it("tells a correction with no lines to add one, not that its total is zero (review of #118)", async () => {
    const w = await world();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const d = saved(await w.draft("invoice", "sales", { header, lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "100.00" }] }));
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    const r = await w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [] });
    expect([codes(r), messages(r)]).toEqual([["DOCUMENT_EMPTY"], ["Add at least one line with an amount"]]);
  });
});
