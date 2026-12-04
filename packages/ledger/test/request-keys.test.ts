// Request keys (LED-12, invariant 9): the request hash doesn't depend on
// whether a default was spelled out (#28 L1); a duplicate record is refused
// with a code that says what was duplicated (#28 L3); and one key names one
// outcome across proposals and postings (#23 L5).

import { describe, expect, it } from "vitest";
import { hashOf, requestHashOf, type OpenItem, type PostingRequest, type PostingResult, type SettlementDraft, type TaxEntryDraft } from "../src";
import { A, BASE, CLERK, TAXADJ, US, journal, line, post, setup, simple } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [r.status];
}

/** The same posting as post(key, [simple()]), with every default spelled out. */
const spelledOut = (key: string): PostingRequest => post(key, [journal([
  line(A.supplies, 10000n, { currency: "USD", taxCode: "OUT_OF_SCOPE", dimensions: {} }),
  line(A.cash, -10000n, { currency: "USD", taxCode: "OUT_OF_SCOPE", dimensions: {} }),
], { layerId: BASE, type: "standard" })], { keyScope: "caller", module: "gl", openItems: [], settlements: [], taxEntries: [] });

describe("the request hash is canonical over defaults (#28 L1)", () => {
  it("replays a retry that spells out the defaults, and the other way round", async () => {
    const { store, engine } = setup();
    const first = await engine.submit(post("k", [simple()]));
    expect(await engine.submit(spelledOut("k"))).toMatchObject({ status: "posted", replay: true, journalIds: first.status === "posted" ? first.journalIds : [] });
    expect((await engine.submit(spelledOut("k2"))).status).toBe("posted");
    expect(await engine.submit(post("k2", [simple()]))).toMatchObject({ status: "posted", replay: true });
    expect(store.allJournals()).toHaveLength(2);
  });

  it("each default hashes the same spelled out or left out", async () => {
    const { store } = setup();
    const s = await store.setup();
    const base = requestHashOf(post("k", [simple()]), s);
    expect(requestHashOf(spelledOut("k"), s)).toBe(base);
    const variants: PostingRequest[] = [
      post("k", [simple()], { keyScope: "caller" }),
      post("k", [simple()], { module: "gl" }),
      post("k", [simple(10000n, { layerId: BASE })]),
      post("k", [journal([line(A.supplies, 10000n, { currency: "USD" }), line(A.cash, -10000n)])]),
      post("k", [journal([line(A.supplies, 10000n, { taxCode: "OUT_OF_SCOPE" }), line(A.cash, -10000n)])]),
      { ...post("k", [simple()]), mode: "propose", token: "t" },
    ];
    for (const v of variants) expect(requestHashOf(v, s)).toBe(base);
  });

  it("still tells a different request apart", async () => {
    const { store, engine } = setup();
    const s = await store.setup();
    const base = requestHashOf(post("k", [simple()]), s);
    const different: PostingRequest[] = [
      post("k", [simple()], { keyScope: "natural" }),
      post("k", [simple()], { module: "ap" }),
      post("k", [simple(10000n, { layerId: TAXADJ })]),
      post("k", [journal([line(A.supplies, 10000n, { currency: "EUR" }), line(A.cash, -10000n)])]),
      post("k", [journal([line(A.supplies, 10000n, { taxCode: "EXEMPT" }), line(A.cash, -10000n)])]),
      post("k", [simple(10001n)]),
    ];
    for (const d of different) expect(requestHashOf(d, s)).not.toBe(base);
    expect((await engine.submit(post("k", [simple()]))).status).toBe("posted");
    expect(codes(await engine.submit(post("k", [simple(10000n, { layerId: TAXADJ })])))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(codes(await engine.submit(post("k", [journal([line(A.supplies, 10000n, { taxCode: "EXEMPT" }), line(A.cash, -10000n)])])))).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });

  it("a service's intent still stands for its request", async () => {
    const { store, engine } = setup();
    const s = await store.setup();
    const intent = hashOf({ ask: "pay 100" });
    // With or without setup, and whatever the content, the intent is the hash.
    expect(requestHashOf(post("k", [simple(1n)], { intentHash: intent }), s)).toBe(requestHashOf(post("k", [simple(2n)], { intentHash: intent })));
    expect((await engine.submit(post("k", [simple(10000n)], { intentHash: intent }))).status).toBe("posted");
    expect(await engine.submit(post("k", [simple(9000n)], { intentHash: intent }))).toMatchObject({ status: "posted", replay: true });
    expect(codes(await engine.submit(post("k", [simple(10000n)], { intentHash: hashOf({ ask: "pay 200" }) })))).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });
});

const item = (id: string): OpenItem => ({ id, entityId: US, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" });
const on = (itemId: string, amount: bigint) => line(A.receivables, amount, { subledgerRecordId: itemId, partyId: "party-1" });
const req = (key: string, lines: ReturnType<typeof line>[], extra: Partial<PostingRequest> = {}) =>
  post(key, [journal(lines)], { principalId: CLERK, source: { type: "test" }, ...extra });
const settle = (id: string, debitItemId: string, creditItemId: string, amount: bigint): SettlementDraft =>
  ({ id, entityId: US, type: "cash", debitItemId, creditItemId, amount, functionalAmount: amount, date: "2026-12-03" });

describe("a duplicate record is refused by name (#28 L3)", () => {
  it("refuses a second open item with the same ID as DUPLICATE_RECORD, not as a reversal", async () => {
    const { store, engine } = setup();
    expect((await engine.submit(req("inv", [on("item-d", 10000n), line(A.sales, -10000n)], { openItems: [item("item-d")] }))).status).toBe("posted");
    const again = await engine.submit(req("inv-2", [on("item-d", 500n), line(A.sales, -500n)], { openItems: [item("item-d")] }));
    expect(codes(again)).toEqual(["DUPLICATE_RECORD"]);
    expect(again.status === "refused" && again.errors[0]!.message).toMatch(/open item/);
    expect(store.allJournals()).toHaveLength(1);
  });

  it("refuses a second settlement with the same ID as SETTLEMENT_INVALID", async () => {
    const { store, engine } = setup();
    expect((await engine.submit(req("inv", [on("item-d", 10000n), line(A.sales, -10000n)], { openItems: [item("item-d")] }))).status).toBe("posted");
    expect((await engine.submit(req("pay", [on("item-c", -10000n), line(A.cash, 10000n)], { openItems: [item("item-c")], settlements: [settle("st-1", "item-d", "item-c", 4000n)] }))).status).toBe("posted");
    const again = await engine.submit(req("apply", [], { journals: [], settlements: [settle("st-1", "item-d", "item-c", 1000n)] }));
    expect(codes(again)).toEqual(["SETTLEMENT_INVALID"]);
    expect(store.allSettlements()).toHaveLength(1);
  });

  it("refuses a second tax entry with the same ID as DUPLICATE_RECORD", async () => {
    const { engine } = setup();
    const entry: TaxEntryDraft = { id: "tax-1", entityId: US, taxCode: "EXEMPT", direction: "sales", kind: "exempt", currency: "USD", base: 10000n, tax: 0n, taxDate: "2026-12-03" };
    expect((await engine.submit(post("a", [simple()], { taxEntries: [entry] }))).status).toBe("posted");
    const again = await engine.submit(post("b", [simple()], { taxEntries: [entry] }));
    expect(codes(again)).toEqual(["DUPLICATE_RECORD"]);
    expect(again.status === "refused" && again.errors[0]!.message).toMatch(/tax entry/);
  });
});

describe("one key, one outcome across proposals and postings (#23 L5)", () => {
  /** Runs `twin` once, inside the next commit, after the caller's own replay check and validation. */
  function twinBeforeCommit(store: ReturnType<typeof setup>["store"], twin: () => Promise<PostingResult>) {
    const commit = store.commit.bind(store);
    let raced = false;
    store.commit = async (plan, work) => {
      if (!raced) {
        raced = true;
        const t = await twin();
        expect(["posted", "proposed"]).toContain(t.status);
      }
      return commit(plan, work);
    };
  }

  it("a post that loses to a proposal with the same key replays the proposal and posts nothing", async () => {
    const { store, engine } = setup();
    twinBeforeCommit(store, () => engine.submit({ ...post("k", [simple()]), mode: "propose" }));
    const r = await engine.submit(post("k", [simple()]));
    expect(r).toMatchObject({ status: "proposed", replay: true });
    expect(store.allJournals()).toHaveLength(0);
    expect(store.findPosting(post("k", []).principalId, "k")).toBeUndefined();
    // Releasing the proposal posts it once; the key then names that posting.
    const proposalId = r.status === "proposed" ? r.proposalId : "";
    expect((await engine.approve(proposalId, CLERK)).status).toBe("posted");
    expect(await engine.submit(post("k", [simple()]))).toMatchObject({ status: "posted", replay: true });
    expect(store.allJournals()).toHaveLength(1);
  });

  it("a post that loses to a proposal with other content gets IDEMPOTENCY_CONFLICT", async () => {
    const { store, engine } = setup();
    twinBeforeCommit(store, () => engine.submit({ ...post("k", [simple(500n)]), mode: "propose" }));
    expect(codes(await engine.submit(post("k", [simple()])))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("a proposal that loses to a post with the same key replays the posting and stores no proposal", async () => {
    const { store, engine } = setup();
    twinBeforeCommit(store, () => engine.submit(post("k", [simple()])));
    const r = await engine.submit({ ...post("k", [simple()]), mode: "propose" });
    expect(r).toMatchObject({ status: "posted", replay: true });
    expect(store.findProposalByKey(post("k", []).principalId, "k")).toBeUndefined();
    expect(store.allJournals()).toHaveLength(1);
  });
});
