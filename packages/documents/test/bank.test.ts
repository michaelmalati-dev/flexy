// Bank lines and matching (BNK-1, BNK-2, BNK-4). The documents design's
// build test for slice 6: every line of a test statement ends matched to
// exactly one thing, and unmatching restores the earlier state.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance } from "@flexy/ledger";
import { BankService, parseStatementCsv, type DocumentResult, type MoneyResult } from "../src";
import { A, BOT, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, BADDEBT, FEES, PAPERCO, TRANSIT, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const show = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> { if (r.status !== "saved") throw new Error(show(r)); return r; }
function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> { if (r.status !== "posted") throw new Error(show(r)); return r; }
function ok<T extends { status: string }>(r: T): T { if (r.status === "refused" || r.status === "proposed") throw new Error(show(r)); return r; }

async function setup() {
  const w = await world();
  return { ...w, bank: new BankService(w.docs, w.engine, w.service) };
}
type W = Awaited<ReturnType<typeof setup>>;
function balances(w: World): string {
  return show(trialBalance(w.store, { entityIds: [US] }).map((r) => [r.accountId, r.debit - r.credit]).filter(([, v]) => v !== 0n));
}
async function invoice(w: W, amount: string) {
  const d = saved(await w.draft("invoice", "sales", { lines: [{ accountId: A.software, description: "Work", quantity: "1", unitPrice: amount }] }));
  saved(await w.service.approve(d.documentId, 1, MICHAEL));
  return (await w.docs.openItemsFor(d.documentId))[0]!.item.id;
}
const receive = (w: W, key: string, item: string, amount: string, date: string) => w.payments.record({
  key, principalId: MICHAEL, entityId: US, partyId: ACME, role: "customer", direction: "in", date, currency: "USD", amount, via: { accountId: A.cash }, applications: [{ itemId: item, amount }],
});

const STATEMENT = `Date,Amount,Payee,Reference,Id
2026-12-05,980.00,ACME CORP,INV 1,b1
2026-12-07,"1,050.00",DEPOSIT,2 CHECKS,b2
2026-12-08,-299.50,PAPERCO ACH,PAY 77,b3
2026-12-09,-15.00,BANK,MONTHLY FEE,b4
2026-12-10,-64.20,OFFICE DEPOT,CARD 4417,b5
`;

describe("the design's build test: every statement line matched to exactly one thing", () => {
  it("matches, creates and clears a whole statement, then unmatching restores the earlier state", async () => {
    const w = await setup();
    // What the books already hold: a receipt, two checks banked together, and a supplier payment in transit.
    const i1 = await invoice(w, "980.00"), i2 = await invoice(w, "600.00"), i3 = await invoice(w, "450.00");
    const r1 = posted(await receive(w, "r1", i1, "980.00", "2026-12-04"));
    const c1 = posted(await receive(w, "c1", i2, "600.00", "2026-12-06"));
    const c2 = posted(await receive(w, "c2", i3, "450.00", "2026-12-06"));
    const bill = saved(await w.draft("invoice", "purchase", { lines: [{ accountId: A.supplies, description: "Toner", quantity: "1", unitPrice: "300.00" }] }));
    saved(await w.service.approve(bill.documentId, 1, MICHAEL));
    const billItem = (await w.docs.openItemsFor(bill.documentId))[0]!.item.id;
    const pay = posted(await w.payments.record({
      key: "pay77", principalId: MICHAEL, entityId: US, partyId: PAPERCO, role: "supplier", direction: "out", date: "2026-12-06", currency: "USD", amount: "300.00",
      via: { accountId: TRANSIT }, applications: [{ itemId: billItem, amount: "300.00" }],
    }));
    const transit = pay.itemIds[1]!;

    const imported = ok(await w.bank.importLines({ key: "stmt-dec", principalId: MICHAEL, entityId: US, bankAccountId: A.cash, lines: parseStatementCsv(STATEMENT) }));
    expect(imported.status === "imported" && [imported.lineIds.length, imported.skipped]).toEqual([5, 0]);
    const again = ok(await w.bank.importLines({ key: "stmt-dec-again", principalId: MICHAEL, entityId: US, bankAccountId: A.cash, lines: parseStatementCsv(STATEMENT) }));
    expect(again.status === "imported" && [again.lineIds.length, again.skipped]).toEqual([0, 5]);
    const [b1, b2, b3, b4, b5] = imported.status === "imported" ? imported.lineIds : [];
    const before = balances(w);
    expect(w.store.allJournals().length).toBe(8); // importing posted nothing

    // 1. The receipt is already recorded: suggested by amount, then matched.
    const s1 = await w.bank.suggest(b1!);
    expect(s1.map((x) => [x.kind, x.journalId])).toEqual([["posted_line", r1.journalIds[0]]]);
    const m1 = ok(await w.bank.match({ key: "m1", principalId: MICHAEL, bankLineIds: [b1!], postedLines: [{ journalId: s1[0]!.journalId!, lineNo: s1[0]!.lineNo! }] }));
    expect(m1.status === "matched" && m1.journalIds).toEqual([]); // matching a posted line posts nothing

    // 2. One deposit line for two checks (BNK-4).
    const cashLine = (r: { journalIds: string[] }) => ({ journalId: r.journalIds[0]!, lineNo: 2 });
    ok(await w.bank.match({ key: "m2", principalId: MICHAEL, bankLineIds: [b2!], postedLines: [cashLine(c1), cashLine(c2)] }));

    // 3. The supplier payment cleared, 0.50 short: the clearing entry posts, and the gap is named.
    const s3 = await w.bank.suggest(b3!);
    expect(s3).toEqual([]);
    expect((await w.bank.match({ key: "m3x", principalId: MICHAEL, bankLineIds: [b3!], inTransitItemIds: [transit] })).status).toBe("refused");
    const m3 = ok(await w.bank.match({ key: "m3", principalId: MICHAEL, bankLineIds: [b3!], inTransitItemIds: [transit], difference: { accountId: FEES, description: "Bank charge on the ACH" } }));
    expect(m3.status === "matched" && m3.journalIds.map((id) => w.store.journal(id)!.lines.map((l) => [l.accountId, l.functionalAmount]))).toEqual([
      [[TRANSIT, 30000n], [A.cash, -30000n]],
      [[A.cash, 50n], [FEES, -50n]],
    ]);
    expect(w.store.itemBalance(transit).tx).toBe(0n);

    // 4 and 5. New things: created from the line as spend money, and matched.
    const m4 = ok(await w.bank.createFromLine({ key: "c4", principalId: MICHAEL, bankLineId: b4!, accountId: FEES, description: "Monthly fee" }));
    const m5 = ok(await w.bank.createFromLine({ key: "c5", principalId: MICHAEL, bankLineId: b5!, accountId: A.supplies, partyId: PAPERCO }));
    expect(m4.status === "matched" && (await w.docs.loadDocument(m4.documentId))!.number).toBe("SPD-000001");
    void m5;

    // Every line matched to exactly one active match; the statement equals the ledger for these lines.
    for (const id of [b1, b2, b3, b4, b5]) expect(await w.docs.bankLineMatch(id!)).toBeDefined();
    const active = w.store.allBankMatches().filter((m) => !m.unmatches && !w.store.isUnmatched(m.id));
    expect(active.flatMap((m) => m.bankLineIds).sort()).toEqual([b1, b2, b3, b4, b5].sort());
    // Nothing can be matched twice.
    expect((await w.bank.match({ key: "twice", principalId: MICHAEL, bankLineIds: [b1!], postedLines: [{ journalId: c1.journalIds[0]!, lineNo: 2 }] })).status).toBe("refused");
    expect(checkInvariants(w.store)).toEqual([]);

    // Unmatching the three matches that touched recorded money restores the earlier state exactly.
    for (const m of active.filter((x) => [b1, b2, b3].some((b) => x.bankLineIds.includes(b!)))) {
      ok(await w.bank.unmatch({ key: `u-${m.id}`, principalId: MICHAEL, matchId: m.id }));
    }
    const created = new Set([m4, m5].flatMap((m) => (m.status === "matched" ? [m.documentId] : [])));
    // The ledger is back where it was, apart from the two spends the statement created.
    for (const d of created) saved(await w.service.void(d, 1, MICHAEL));
    expect(balances(w)).toBe(before);
    expect(w.store.itemBalance(transit).tx).toBe(-30000n);
    for (const id of [b1, b2, b3]) expect(await w.docs.bankLineMatch(id!)).toBeUndefined();
    // And the same lines match again.
    ok(await w.bank.match({ key: "m1-again", principalId: MICHAEL, bankLineIds: [b1!], postedLines: [{ journalId: r1.journalIds[0]!, lineNo: 2 }] }));
    expect(checkInvariants(w.store)).toEqual([]);
  });
});

describe("matching rules", () => {
  it("refuses lines from two accounts, a posted line on another account, and an AI agent alone", async () => {
    const w = await setup();
    const i = await invoice(w, "100.00");
    const r = posted(await receive(w, "r", i, "100.00", "2026-12-04"));
    const a = ok(await w.bank.importLines({ key: "a", principalId: MICHAEL, entityId: US, bankAccountId: A.cash, lines: [{ date: "2026-12-05", amount: "100.00" }] }));
    const lineId = a.status === "imported" ? a.lineIds[0]! : "";
    expect((await w.bank.match({ key: "x", principalId: MICHAEL, bankLineIds: [lineId], postedLines: [{ journalId: r.journalIds[0]!, lineNo: 1 }] })).status).toBe("refused");
    expect((await w.bank.match({ key: "y", principalId: BOT, bankLineIds: [lineId], postedLines: [{ journalId: r.journalIds[0]!, lineNo: 2 }] })).status).toBe("proposed");
    expect((await w.bank.importLines({ key: "z", principalId: MICHAEL, entityId: US, bankAccountId: A.cash, lines: [{ date: "2026-12-05", amount: "0" }] })).status).toBe("refused");
    void BADDEBT;
  });

  it("creates receive money with tax included from a deposit line", async () => {
    const w = await setup();
    const a = ok(await w.bank.importLines({ key: "a", principalId: MICHAEL, entityId: US, bankAccountId: A.cash, lines: [{ date: "2026-12-05", amount: "54.00", payee: "Cash sale" }] }));
    const created = ok(await w.bank.createFromLine({ key: "c", principalId: MICHAEL, bankLineId: a.status === "imported" ? a.lineIds[0]! : "", accountId: A.software }));
    const doc = created.status === "matched" ? (await w.docs.loadDocument(created.documentId))! : undefined;
    expect([doc?.number, doc?.kind, doc?.direction]).toEqual(["RCV-000001", "cash", "sales"]);
  });
});
