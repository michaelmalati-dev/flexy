// Reversals mirror their original and journal types come from their flows,
// on Postgres as in memory (LED-2, LED-9; #25, #26).

import { afterAll, describe, expect, it } from "vitest";
import { checkInvariants, reversalDraft, type CommandResult, type DraftJournal, type PostingRequest, type PostingResult } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: PostingResult | CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}
const req = (o: Org, key: string, journals: DraftJournal[], extra: Partial<PostingRequest> = {}): PostingRequest =>
  ({ mode: "post", key, principalId: o.ids.michael!, source: { type: "manual_journal" }, journals, ...extra });
const simple = (o: Org, amount: bigint, extra: Partial<DraftJournal> = {}): DraftJournal =>
  ({ entityId: o.ids.us!, effectiveDate: "2026-12-03", lines: [{ accountId: o.ids.supplies!, amount }, { accountId: o.ids.cash!, amount: -amount }], ...extra });

if (!DATABASE_URL) {
  describe("Postgres journal types", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres journal types (#25, #26)", () => {
    it("refuses a reversal that doesn't mirror its stored original, then reverses it for real", async () => {
      const o = await newOrg(db.pool);
      const r = await o.engine.submit(req(o, "orig", [simple(o, 10000n)]));
      if (r.status !== "posted") throw new Error(JSON.stringify(codes(r)));
      const original = (await o.store.loadJournal(r.journalIds[0]!))!;
      const draft = reversalDraft(original);
      const recoded = { ...draft, lines: draft.lines.map((l, i) => (i === 0 ? { ...l, accountId: o.ids.software! } : l)) };
      const bad = await o.engine.submit(req(o, "fake", [recoded]));
      expect(codes(bad)).toEqual(["REVERSAL_MISMATCH"]);
      expect(bad.status === "refused" ? bad.errors[0]!.field : undefined).toBe("accountId");
      expect((await o.engine.reverse({ journalId: original.id, key: "real", principalId: o.ids.michael! })).status).toBe("posted");
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("refuses an inflated currency difference on a USD item (the re-review's Postgres probe)", async () => {
      const o = await newOrg(db.pool);
      const i = o.ids;
      const party = crypto.randomUUID();
      const pr = await o.commands.execute({ key: "party", principalId: i.michael!, command: { type: "party.create", party: { id: party, name: "Acme", roles: [{ role: "customer", controlAccountId: i.receivables!, termsDays: 30 }] } } });
      expect(pr.status).toBe("done");
      const item = (id: string) => ({ id, entityId: i.us!, partyId: party, controlAccountId: i.receivables!, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" });
      const d = crypto.randomUUID(), c = crypto.randomUUID();
      const r = await o.engine.submit({
        mode: "post", key: "p3", principalId: i.controller!, source: { type: "money.in" }, openItems: [item(d), item(c)],
        settlements: [{ id: crypto.randomUUID(), entityId: i.us!, type: "cash", debitItemId: d, creditItemId: c, amount: 1n, functionalAmount: 1n, date: "2026-12-03", differenceJournal: 1 }],
        journals: [
          { entityId: i.us!, effectiveDate: "2026-12-03", lines: [{ accountId: i.receivables!, amount: 100n, subledgerRecordId: d, partyId: party }, { accountId: i.receivables!, amount: -100n, subledgerRecordId: c, partyId: party }] },
          { entityId: i.us!, effectiveDate: "2026-12-03", type: "settlement", lines: [
            { accountId: i.receivables!, amount: 0n, functionalAmount: 500000n, subledgerRecordId: d, partyId: party },
            { accountId: i.software!, amount: 0n, functionalAmount: -500000n }] },
        ],
      });
      expect(codes(r)).toContain("SETTLEMENT_DIFFERENCE_INVALID");
      expect((await o.store.reader()).allJournals()).toHaveLength(0);
    });

    it("refuses a release that carries a settlement journal (re-review 3, N1)", async () => {
      const o = await newOrg(db.pool);
      const i = o.ids;
      const party = crypto.randomUUID();
      expect((await o.commands.execute({ key: "party", principalId: i.michael!, command: { type: "party.create", party: { id: party, name: "Acme", roles: [{ role: "customer", controlAccountId: i.receivables!, termsDays: 30 }] } } })).status).toBe("done");
      const item = (id: string) => ({ id, entityId: i.us!, partyId: party, controlAccountId: i.receivables!, subledger: "receivables", currency: "USD", openedOn: "2026-12-01" });
      const d = crypto.randomUUID(), c = crypto.randomUUID(), s1 = crypto.randomUUID();
      const first = await o.engine.submit({ mode: "post", key: "a", principalId: i.controller!, source: { type: "money.in" }, openItems: [item(d), item(c)],
        settlements: [{ id: s1, entityId: i.us!, type: "cash", debitItemId: d, creditItemId: c, amount: 100n, functionalAmount: 100n, date: "2026-12-03" }],
        journals: [{ entityId: i.us!, effectiveDate: "2026-12-03", lines: [{ accountId: i.receivables!, amount: 100n, subledgerRecordId: d, partyId: party }, { accountId: i.receivables!, amount: -100n, subledgerRecordId: c, partyId: party }] }] });
      expect(first.status).toBe("posted");
      const r = await o.engine.submit({ mode: "post", key: "rel", principalId: i.controller!, source: { type: "money.in" },
        settlements: [{ id: crypto.randomUUID(), entityId: i.us!, type: "cash", debitItemId: d, creditItemId: c, amount: -100n, functionalAmount: -100n, date: "2026-12-03", releasesSettlementId: s1, differenceJournal: 0 }],
        journals: [{ entityId: i.us!, effectiveDate: "2026-12-03", type: "settlement", lines: [
          { accountId: i.receivables!, amount: 0n, functionalAmount: 500000n, subledgerRecordId: d, partyId: party },
          { accountId: i.software!, amount: 0n, functionalAmount: -500000n }] }] });
      expect(codes(r)).toContain("JOURNAL_TYPE_NOT_ALLOWED");
      expect((await o.store.reader()).allJournals()).toHaveLength(1);
      expect(checkInvariants(await o.store.reader())).toEqual([]);
    });

    it("refuses a caller-chosen reversal, opening or migration type", async () => {
      const o = await newOrg(db.pool);
      const stated = simple(o, 100000n, { type: "reversal" });
      stated.lines = stated.lines.map((l) => ({ ...l, functionalAmount: l.amount > 0n ? 1n : -1n, reportingAmount: l.amount > 0n ? 1n : -1n }));
      expect(codes(await o.engine.submit(req(o, "rev", [stated], { principalId: o.ids.controller! })))).toContain("JOURNAL_TYPE_NOT_ALLOWED");
      expect(codes(await o.engine.submit(req(o, "open", [simple(o, 500n, { type: "opening" })], { principalId: o.ids.controller!, source: { type: "opening_balances" } })))).toEqual(["JOURNAL_TYPE_NOT_ALLOWED"]);
      expect(codes(await o.engine.submit(req(o, "mig", [simple(o, 500n, { type: "migration" })])))).toEqual(["JOURNAL_TYPE_NOT_ALLOWED"]);
      expect((await o.engine.submit(req(o, "mig-ok", [simple(o, 500n, { type: "migration" })], { source: { type: "migration" } }))).status).toBe("posted");
      const reader = await o.store.reader();
      expect(reader.allJournals()).toHaveLength(1);
    });
  });
}
