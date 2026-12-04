// A new due date re-ages the item (#36 M8; DOC-3). A due-date change is a
// words-only change: nothing posts and a new version is saved. The open item
// takes the new due date in the same commit, kept as dated history, and no
// posted ledger row changes.

import { describe, expect, it } from "vitest";
import { checkInvariants } from "@flexy/ledger";
import type { DocumentResult, SaveDraftRequest } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, BOTH, world } from "./world";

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

describe("a document with two items: a correction reaches the item the document stands on now (review of #77, B1)", () => {
  // The second item is opened on an earlier date than the first, so a store that lists items by
  // date puts the old, closed item last.
  const late = { ...header, documentDate: "2026-12-10" };
  const draft = async (w: World) => saved(await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header: late, lines })).documentId;
  const live = async (w: World, id: string) => (await w.docs.openItemsFor(id)).filter((i) => i.open !== 0n);

  it("approved, unapproved and approved again with an earlier date: a new due date goes to the new item", async () => {
    const w = await world();
    const id = await draft(w);
    saved(await w.service.approve(id, 1, MICHAEL));
    const [old] = await w.docs.openItemsFor(id);
    saved(await w.service.unapprove(id, 1, MICHAEL));
    saved(await w.service.saveDraft({ documentId: id, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines }));
    saved(await w.service.approve(id, 2, MICHAEL));
    const [now] = await live(w, id);
    expect(now!.item.id).not.toBe(old!.item.id);
    saved(await w.service.correct({ documentId: id, expectedVersion: 2, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, dueDate: "2027-02-01" }, lines }));
    expect(w.store.openItemById(now!.item.id)!.dueDate).toBe("2027-02-01");
    expect(await w.docs.dueDatesFor(old!.item.id)).toEqual([{ dueDate: "2027-01-02" }]);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("after a change of party and an earlier date: a new due date, then a new amount, go to the new party's item", async () => {
    const w = await world();
    const id = await draft(w);
    saved(await w.service.approve(id, 1, MICHAEL));
    const edit = (version: number, extra: Partial<SaveDraftRequest["header"]>, unitPrice = "500.00"): SaveDraftRequest => ({
      documentId: id, expectedVersion: version, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { ...header, partyId: BOTH, ...extra }, lines: [{ ...lines[0]!, unitPrice }],
    });
    saved(await w.service.correct(edit(1, {})));
    const [northwind] = await live(w, id);
    expect(northwind!.item.partyId).toBe(BOTH);
    saved(await w.service.correct(edit(2, { dueDate: "2027-02-01" })));
    expect(w.store.openItemById(northwind!.item.id)!.dueDate).toBe("2027-02-01");
    saved(await w.service.correct(edit(3, { dueDate: "2027-02-01" }, "450.00")));
    expect((await live(w, id)).map((i) => [i.item.id, i.open])).toEqual([[northwind!.item.id, 45000n]]);
    expect(checkInvariants(w.store)).toEqual([]);
  });
});

describe("the engine changes a due date only on the document's own item, with a new version (review of #77)", () => {
  it("refuses a due date for another document's item, or without a new version", async () => {
    const w = await world();
    const a = await invoice(w);
    const b = await invoice(w);
    const record = (await w.docs.loadDocument(a.id))!;
    const event = (dueDates: { itemId: string; dueDate: string }[], withVersion = true) => w.engine.submit({
      mode: "post", key: `probe:${dueDates[0]!.itemId}:${withVersion}`, keyScope: "natural", principalId: MICHAEL, source: { type: "document.invoice.sales", id: a.id, version: 2 },
      module: "receivables", journals: [],
      documentEvent: {
        documentId: a.id, expect: { status: "approved", version: 1, eventCount: record.eventCount }, status: "approved", keepJournals: true, dueDates,
        ...(withVersion ? { version: { number: 2, payload: { header: { ...header, dueDate: "2027-03-01" } } } } : {}),
      },
    });
    const refusal = (r: Awaited<ReturnType<typeof event>>) => (r.status === "refused" ? r.errors.map((e) => [e.code, e.message]) : [r.status]);
    const wrong = [["SUBLEDGER_RECORD_MISSING", "A due date changes only on an item of this document, with a new version"]];
    expect(refusal(await event([{ itemId: b.item, dueDate: "2027-03-01" }]))).toEqual(wrong);
    expect(refusal(await event([{ itemId: a.item, dueDate: "2027-03-01" }], false))).toEqual(wrong);
    expect([w.store.openItemById(a.item)!.dueDate, w.store.openItemById(b.item)!.dueDate]).toEqual(["2027-01-02", "2027-01-02"]);
    expect(await w.docs.loadDocument(a.id)).toMatchObject({ currentVersion: 1, eventCount: record.eventCount });
  });
});
