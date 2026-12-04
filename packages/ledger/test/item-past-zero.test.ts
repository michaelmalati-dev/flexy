// No posting takes an open item past zero (#53; CLS-11, DOC-3, BNK-8): an
// item that opened as a debit never ends as a credit, and the reverse, so two
// concurrent clears, payouts or chargebacks can't both post. Checked under the
// commit's locks. Deposit and advance items are exempt.

import { describe, expect, it } from "vitest";
import type { Account, OpenItem, PostingRequest, PostingResult, SettlementDraft } from "../src";
import { A, CLERK, UK, US, journal, line, post, setup } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

const DEPOSITS = "acct-2300";
const item = (id: string, extra: Partial<OpenItem> = {}): OpenItem => ({
  id, entityId: US, partyId: "party-1", controlAccountId: A.receivables, subledger: "receivables", currency: "USD", openedOn: "2026-12-01", ...extra,
});
const on = (itemId: string, amount: bigint, accountId: string = A.receivables) => line(accountId, amount, { subledgerRecordId: itemId, partyId: "party-1" });
const req = (key: string, lines: ReturnType<typeof line>[], extra: Partial<PostingRequest> = {}) =>
  post(key, [journal(lines)], { principalId: CLERK, source: { type: "test" }, ...extra });

async function world() {
  const s = setup();
  s.store.addAccount({ id: DEPOSITS, code: "2300", name: "Customer deposits", type: "liability", statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1, controlSubledger: "customer_deposits" } as Account);
  // An invoice: item D opens as a debit of 100.00.
  const r = await s.engine.submit(req("inv", [on("item-d", 10000n), line(A.sales, -10000n)], { openItems: [item("item-d")] }));
  expect(r.status).toBe("posted");
  return s;
}

describe("open items never pass zero (#53)", () => {
  it("refuses a second clear of the same item, and lets the first take it to zero", async () => {
    const { store, engine } = await world();
    expect((await engine.submit(req("clear-1", [on("item-d", -10000n), line(A.cash, 10000n)]))).status).toBe("posted");
    expect(codes(await engine.submit(req("clear-2", [on("item-d", -10000n), line(A.cash, 10000n)])))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
    expect(store.itemBalance("item-d").tx).toBe(0n);
  });

  it("refuses the loser of two clears that race past validation", async () => {
    const { store, engine } = await world();
    const commit = store.commit.bind(store);
    let raced = false;
    store.commit = async (plan, work) => {
      if (!raced) {
        raced = true;
        expect((await engine.submit(req("clear-a", [on("item-d", -10000n), line(A.cash, 10000n)]))).status).toBe("posted");
      }
      return commit(plan, work);
    };
    expect(codes(await engine.submit(req("clear-b", [on("item-d", -10000n), line(A.cash, 10000n)])))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
    expect(store.itemBalance("item-d").tx).toBe(0n);
  });

  it("refuses taking an item that opened as a debit to a credit balance", async () => {
    const { engine } = await world();
    const r = await engine.submit(req("flip", [on("item-n", 500n), line(A.sales, -500n)], { openItems: [item("item-n")] }));
    expect(r.status).toBe("posted");
    expect(codes(await engine.submit(req("flip-2", [on("item-n", -800n), line(A.sales, 800n)])))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
  });

  it("lets a settlement and its release move an item to zero and back", async () => {
    const { store, engine } = await world();
    const st: SettlementDraft = { id: "st-1", entityId: US, type: "cash", debitItemId: "item-d", creditItemId: "item-c", amount: 10000n, functionalAmount: 10000n, date: "2026-12-03" };
    expect((await engine.submit(req("pay", [on("item-c", -10000n), line(A.cash, 10000n)], { openItems: [item("item-c")], settlements: [st] }))).status).toBe("posted");
    expect(store.itemBalance("item-d").tx).toBe(0n);
    const release: SettlementDraft = { ...st, id: "st-1-r", amount: -10000n, functionalAmount: -10000n, releasesSettlementId: "st-1" };
    expect(codes(await engine.submit(req("release", [], { journals: [], settlements: [release] })))).toEqual([]);
    expect([store.itemBalance("item-d").tx, store.itemBalance("item-c").tx]).toEqual([10000n, -10000n]);
  });

  it("judges an item by its own currency: tx at zero with home-currency value left is not past zero, but is refused as unbalanced (#64)", async () => {
    const { store, engine } = await world();
    const eur = item("item-eur", { entityId: UK, currency: "EUR" });
    const uk = (key: string, lines: ReturnType<typeof line>[], extra: Partial<PostingRequest> = {}) =>
      post(key, [journal(lines, { entityId: UK })], { principalId: CLERK, source: { type: "test" }, ...extra });
    // Opens at 0.8350 (GBP 83.50) and clears at 0.8333 (GBP 83.33): EUR 0 left, GBP 0.17 left with no difference posted.
    const inv = await engine.submit(uk("inv-eur", [on("item-eur", 10000n, A.receivables), line(A.sales, -10000n, { currency: "EUR" })].map((l) => ({ ...l, currency: "EUR" })), { openItems: [eur] }));
    expect(codes(inv)).toEqual([]);
    expect(codes(await engine.submit(uk("clear-eur", [{ ...on("item-eur", -10000n), currency: "EUR", rate: "0.8333" }, line(A.cash, 8333n)])))).toEqual(["SETTLEMENT_UNBALANCED"]);
    // At the item's own rate it clears to nil in both currencies.
    expect((await engine.submit(uk("clear-own", [{ ...on("item-eur", -10000n), currency: "EUR", rate: "0.8350" }, line(A.cash, 8350n)]))).status).toBe("posted");
    expect(store.itemBalance("item-eur")).toEqual({ tx: 0n, functional: 0n });
  });

  it("holds deposit items to their side too: a deposit can't be used past what it holds", async () => {
    const { engine } = await world();
    const dep = item("item-dep", { controlAccountId: DEPOSITS, subledger: "customer_deposits" });
    expect((await engine.submit(req("dep", [on("item-dep", -5000n, DEPOSITS), line(A.cash, 5000n)], { openItems: [dep] }))).status).toBe("posted");
    expect(codes(await engine.submit(req("dep-2", [on("item-dep", 8000n, DEPOSITS), line(A.cash, -8000n)])))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
  });

  it("takes an item's side from its first line with an amount: a zero opening line sets no side", async () => {
    const { store, engine } = await world();
    expect((await engine.submit(req("zero", [on("item-z", 0n), line(A.sales, 0n)], { openItems: [item("item-z")] }))).status).toBe("posted");
    expect((await engine.submit(req("credit", [on("item-z", -300n), line(A.sales, 300n)]))).status).toBe("posted");
    expect(store.itemOpening("item-z")).toBe(-300n); // the Postgres store reads the same (db races.test.ts)
    expect(codes(await engine.submit(req("flip", [on("item-z", 500n), line(A.sales, -500n)])))).toEqual(["OPEN_ITEM_PAST_ZERO"]);
  });
});
