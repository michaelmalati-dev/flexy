// A negative line is a credit note (#36 L4; DOC-1, DOC-3). A negative
// quantity is refused like a negative unit price, and a document whose total
// has the wrong sign for its kind never posts, however it was saved.

import { describe, expect, it } from "vitest";
import type { DocumentResult, DocumentVersion } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, CONSULT, PAPERCO, world } from "./world";

const errors = (r: DocumentResult) => (r.status === "refused" ? r.errors.map((e) => [e.code, e.field, e.message]) : [[r.status]]);

describe("a negative quantity is refused like a negative unit price (#36 L4)", () => {
  it("refuses a sales invoice line of -3 hours, and names the credit note", async () => {
    const w = await world();
    const r = await w.draft("invoice", "sales", { lines: [{ itemId: CONSULT, quantity: "-3" }] });
    expect(errors(r)).toEqual([["NUMBER_INVALID", "quantity", "A quantity can't be negative; issue a credit note instead"]]);
    expect(await w.docs.listDocuments()).toEqual([]);
  });

  for (const [kind, direction, remedy] of [
    ["credit_note", "sales", "issue a sales invoice instead"],
    ["invoice", "purchase", "issue a supplier credit instead"],
    ["credit_note", "purchase", "issue a bill instead"],
    ["cash", "purchase", "enter it as receive money instead"],
    ["cash", "sales", "enter it as spend money instead"],
  ] as const) {
    it(`a ${direction} ${kind}: ${remedy}`, async () => {
      const w = await world();
      const r = await w.draft(kind, direction, {
        header: { entityId: US, partyId: direction === "sales" ? ACME : PAPERCO, documentDate: "2026-12-03", bankAccountId: kind === "cash" ? A.cash : undefined },
        lines: [{ accountId: A.supplies, description: "x", quantity: "-1", unitPrice: "10.00" }, { accountId: A.supplies, description: "y", quantity: "5", unitPrice: "10.00" }],
      });
      expect(errors(r)).toEqual([["NUMBER_INVALID", "quantity", `A quantity can't be negative; ${remedy}`]]);
    });
  }

  it("still takes a zero quantity and a fractional one", async () => {
    const w = await world();
    const r = await w.draft("invoice", "sales", { lines: [{ itemId: CONSULT, quantity: "0" }, { itemId: CONSULT, quantity: "0.5" }] });
    expect(r.status === "saved" && r.current.subtotal).toBe(6250n);
  });

  it("refuses a correction that makes a line negative, before anything posts", async () => {
    const w = await world();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const d = await w.draft("invoice", "sales", { header, lines: [{ itemId: CONSULT, quantity: "3" }, { itemId: CONSULT, quantity: "1" }] });
    if (d.status !== "saved") throw new Error("draft");
    expect((await w.service.approve(d.documentId, 1, MICHAEL)).status).toBe("saved");
    const r = await w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines: [{ itemId: CONSULT, quantity: "3" }, { itemId: CONSULT, quantity: "-1" }] });
    expect(errors(r).map((e) => e[0])).toEqual(["NUMBER_INVALID"]);
    expect(w.store.allJournals()).toHaveLength(1);
  });
});

describe("a document whose total has the wrong sign for its kind never posts (#36 L4)", () => {
  /** A draft as an older release could have saved it: one line of -3 x 125.00. */
  async function negativeDraft(kind: "invoice" | "credit_note" | "cash", direction: "sales" | "purchase") {
    const w = await world();
    const d = await w.draft(kind, direction, {
      header: { entityId: US, partyId: direction === "sales" ? ACME : PAPERCO, documentDate: "2026-12-03", bankAccountId: kind === "cash" ? A.cash : undefined },
      lines: [{ accountId: A.supplies, description: "x", quantity: "3", unitPrice: "125.00" }],
    });
    if (d.status !== "saved") throw new Error(JSON.stringify(errors(d)));
    const v: DocumentVersion = { ...d.current, version: 2, lines: d.current.lines.map((l) => ({ ...l, quantity: "-3", amount: -l.amount })), subtotal: -d.current.subtotal };
    await w.docs.saveVersion({ ...d.record, currentVersion: 2 }, v, { version: 1, status: "draft", eventCount: 0 });
    return { w, id: d.documentId };
  }

  for (const [kind, direction, message] of [
    ["invoice", "sales", "A sales invoice can't have a negative total; issue a credit note instead"],
    ["invoice", "purchase", "A bill can't have a negative total; issue a supplier credit instead"],
    ["credit_note", "sales", "A credit note can't have a negative total; issue a sales invoice instead"],
    ["cash", "purchase", "Spend money can't have a negative total; enter it as receive money instead"],
  ] as const) {
    it(`${direction} ${kind} of -375.00: approval is refused, and no number or item is issued`, async () => {
      const { w, id } = await negativeDraft(kind, direction);
      const r = await w.service.approve(id, 2, MICHAEL);
      expect(errors(r)).toEqual([["TOTAL_WRONG_SIGN", "lines", message]]);
      expect([w.store.allJournals().length, w.store.allOpenItems().length]).toEqual([0, 0]);
      expect(await w.docs.loadDocument(id)).toMatchObject({ status: "draft", eventCount: 0 });
      expect((await w.docs.loadDocument(id))!.number).toBeUndefined();
    });
  }
});
