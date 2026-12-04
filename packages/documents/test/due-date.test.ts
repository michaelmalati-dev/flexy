// A new due date re-ages the item (#36 M8; DOC-3). A due-date change is a
// words-only change: nothing posts and a new version is saved. The open item
// takes the new due date in the same commit, kept as dated history, and no
// posted ledger row changes.

import { describe, expect, it } from "vitest";
import { checkInvariants } from "@flexy/ledger";
import type { DocumentResult, SaveDraftRequest } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }

const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03", dueDate: "2027-01-02" };
const lines = [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: "500.00" }];

async function invoice(w: World) {
  const d = saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  const item = (await w.docs.openItemsFor(d.documentId))[0]!.item;
  expect(item.dueDate).toBe("2027-01-02");
  const edit = (extra: Partial<SaveDraftRequest> = {}): SaveDraftRequest =>
    ({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines, ...extra });
  return { id: d.documentId, item: item.id, edit };
}
const due = async (w: World, documentId: string) => (await w.docs.openItemsFor(documentId)).map((i) => i.item.dueDate);

describe("a due-date correction reaches the open item (#36 M8)", () => {
  it("only the due date: nothing posts, the item re-ages, and the old date stays as history", async () => {
    const w = await world();
    const inv = await invoice(w);
    const journals = show(w.store.allJournals());
    const change = inv.edit({ header: { ...header, dueDate: "2027-02-01" } });
    const preview = await w.service.previewCorrection(change);
    expect(preview).toMatchObject({ status: "preview", kind: "words" });

    const r = saved(await w.service.correct(change));
    expect(r.current.header.dueDate).toBe("2027-02-01");
    expect(await due(w, inv.id)).toEqual(["2027-02-01"]);
    expect(w.store.openItemById(inv.item)!.dueDate).toBe("2027-02-01");
    // No journal was posted or touched.
    expect(show(w.store.allJournals())).toBe(journals);
    expect(await w.docs.dueDatesFor(inv.item)).toMatchObject([
      { dueDate: "2027-01-02" },
      { dueDate: "2027-02-01", documentVersion: 2, recordedAt: expect.any(String), postingId: expect.any(String) },
    ]);
    expect(checkInvariants(w.store)).toEqual([]);

    // A retry replays and writes no second change.
    expect(saved(await w.service.correct(change)).record).toEqual(r.record);
    expect(await w.docs.dueDatesFor(inv.item)).toHaveLength(2);

    // A second change adds to the history.
    saved(await w.service.correct(inv.edit({ expectedVersion: 2, header: { ...header, dueDate: "2027-03-01" } })));
    expect((await w.docs.dueDatesFor(inv.item)).map((d) => [d.dueDate, d.documentVersion])).toEqual([["2027-01-02", undefined], ["2027-02-01", 2], ["2027-03-01", 3]]);
    expect(await due(w, inv.id)).toEqual(["2027-03-01"]);
  });

  it("a memo-only correction leaves the due date and its history alone", async () => {
    const w = await world();
    const inv = await invoice(w);
    saved(await w.service.correct(inv.edit({ header: { ...header, memo: "Per call" } })));
    expect(await due(w, inv.id)).toEqual(["2027-01-02"]);
    expect(await w.docs.dueDatesFor(inv.item)).toHaveLength(1);
  });

  it("a due date changed together with the amount: the same item takes both", async () => {
    const w = await world();
    const inv = await invoice(w);
    saved(await w.service.correct(inv.edit({ header: { ...header, dueDate: "2027-02-15" }, lines: [{ ...lines[0]!, unitPrice: "450.00" }] })));
    const [item] = await w.docs.openItemsFor(inv.id);
    expect([item!.item.id, item!.item.dueDate, item!.open]).toEqual([inv.item, "2027-02-15", 45000n]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("a refused correction changes nothing: the due date moves only with its version", async () => {
    const w = await world();
    const inv = await invoice(w);
    saved(await w.service.correct(inv.edit({ header: { ...header, memo: "First" } })));
    const stale = await w.service.correct(inv.edit({ header: { ...header, dueDate: "2027-02-01" } }));
    expect(stale.status === "refused" && stale.errors.map((e) => e.code)).toEqual(["VERSION_STALE"]);
    expect(await due(w, inv.id)).toEqual(["2027-01-02"]);
  });
});
