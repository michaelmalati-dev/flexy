// A correction can't turn a document's total to the other side (review of
// #56, S1): a negative invoice is a credit note, refused before it posts.
// Since #36 L4 the negative quantity itself is refused, with the same remedy;
// TOTAL_CHANGES_SIDE stays in the correction as a backstop behind it.

import { describe, expect, it } from "vitest";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, PAPERCO, world } from "./world";

describe("corrections keep the document's side", () => {
  it("refuses correcting a 375.00 invoice to -50.00, with a message about credit notes", async () => {
    const w = await world();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ accountId: A.software, description: "Work", quantity: "3", unitPrice: "125.00" }];
    const d = await w.draft("invoice", "sales", { header, lines });
    if (d.status !== "saved") throw new Error("draft");
    expect((await w.service.approve(d.documentId, 1, MICHAEL)).status).toBe("saved");
    const r = await w.service.correct({
      documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header,
      lines: [{ ...lines[0]!, quantity: "-1", unitPrice: "50.00" }],
    });
    expect(r.status === "refused" ? r.errors.map((e) => e.code) : r.status).toEqual(["NUMBER_INVALID"]);
    expect(r.status === "refused" ? r.errors[0]!.message : "").toContain("issue a credit note");
  });

  // The remedy named is the opposite document of the same direction (review of #56 follow-up).
  for (const [kind, direction, party, account, remedy] of [
    ["credit_note", "sales", ACME, A.software, "Sales invoice"],
    ["invoice", "purchase", PAPERCO, A.supplies, "Supplier credit"],
  ] as const) {
    it(`a ${kind} (${direction}) corrected past zero names a ${remedy} as the remedy`, async () => {
      const w = await world();
      const header = { entityId: US, partyId: party, documentDate: "2026-12-03" };
      const lines = [{ accountId: account, description: "Work", quantity: "1", unitPrice: "100.00" }];
      const d = await w.draft(kind, direction, { header, lines });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      expect((await w.service.approve(d.documentId, 1, MICHAEL)).status).toBe("saved");
      const r = await w.service.correct({
        documentId: d.documentId, expectedVersion: 1, kind, direction, principalId: MICHAEL, header,
        lines: [{ ...lines[0]!, quantity: "-1" }],
      });
      expect(r.status === "refused" ? r.errors.map((e) => e.code) : r.status).toEqual(["NUMBER_INVALID"]);
      const message = r.status === "refused" ? r.errors[0]!.message : "";
      expect(message).toContain(remedy.toLowerCase());
      expect(await w.docs.loadDocument(d.documentId)).toMatchObject({ currentVersion: 1, status: "approved" });
    });
  }
});
