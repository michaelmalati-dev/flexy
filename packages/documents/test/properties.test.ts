// Property checks over random documents and money (#36 M9; DOC-3, CLS-11).
// With a tax code on the lines, unapprove and re-approve cycles, payments,
// releases, corrections and voids, after every step:
//   - each open item is on its own side or at zero;
//   - an approved document's item is open by its total less its settlements;
//   - settlementState says what the settlements say;
//   - a document that isn't approved has nothing open;
//   - each control account equals its items.

import { describe, expect, it } from "vitest";
import { checkInvariants, trialBalance, type SetupCommand } from "@flexy/ledger";
import type { Direction, DocumentKind, SettlementState } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, AP, PAPERCO, world } from "./world";

type World = Awaited<ReturnType<typeof world>>;
const TAX = "acct-2250";
const abs = (x: bigint) => (x < 0n ? -x : x);

interface Doc { id: string; kind: DocumentKind; direction: Direction; version: number; lines: { accountId: string; description: string; quantity: string; unitPrice: string; taxCode?: string }[] }

/** What the settlements say, worked out from the journals and settlement records alone. */
async function expected(w: World, d: Doc) {
  const record = (await w.docs.loadDocument(d.id))!;
  const control = record.journalIds.flatMap((id) => w.store.journal(id)!.lines).filter((l) => l.subledgerRecordId);
  const itemId = control[0]?.subledgerRecordId;
  const total = abs(control.reduce((t, l) => t + l.txAmount, 0n));
  const all = w.store.allSettlements();
  const released = new Set(all.flatMap((x) => (x.releasesSettlementId ? [x.releasesSettlementId] : [])));
  const active = all.filter((x) => !x.releasesSettlementId && !released.has(x.id) && (x.debitItemId === itemId || x.creditItemId === itemId));
  const settled = active.reduce((t, x) => t + x.amount, 0n);
  const state: SettlementState = settled === 0n ? "unpaid" : settled < total ? "part_paid" : "paid";
  return { record, itemId, total, settled, state, active };
}

async function check(w: World, docs: readonly Doc[], step: string) {
  for (const d of docs) {
    const e = await expected(w, d);
    const items = await w.docs.openItemsFor(d.id);
    // Sales invoices and supplier credits are owed to us (debit); the rest are owed by us (credit).
    const debit = (d.kind === "invoice" && d.direction === "sales") || (d.kind === "credit_note" && d.direction === "purchase");
    for (const i of items) expect([step, d.id, debit ? i.open >= 0n : i.open <= 0n]).toEqual([step, d.id, true]);
    const dial = await w.service.settlementState(d.id);
    if (e.record.status === "approved") {
      const item = items.find((i) => i.item.id === e.itemId)!;
      expect([step, abs(item.open)]).toEqual([step, e.total - e.settled]);
      expect([step, dial?.state]).toEqual([step, e.state]);
      // Any earlier item of the document (before an unapproval) is closed.
      for (const i of items) if (i.item.id !== e.itemId) expect([step, i.open]).toEqual([step, 0n]);
    } else {
      expect([step, dial]).toEqual([step, undefined]);
      for (const i of items) expect([step, d.id, e.record.status, i.open]).toEqual([step, d.id, e.record.status, 0n]);
    }
  }
  // Money items too: on the side they were opened on, or at zero.
  for (const i of await w.docs.openItems({ entityId: US })) {
    expect([step, i.item.id, i.open === 0n || (i.open > 0n) === (i.original > 0n)]).toEqual([step, i.item.id, true]);
  }
  for (const accountId of [A.receivables, AP]) {
    const row = trialBalance(w.store, { entityIds: [US] }).find((x) => x.accountId === accountId);
    const open = w.store.allOpenItems().filter((i) => i.controlAccountId === accountId && i.entityId === US).reduce((t, i) => t + w.store.itemBalance(i.id).functional, 0n);
    expect([step, accountId, open]).toEqual([step, accountId, row ? row.debit - row.credit : 0n]);
  }
}

describe("random documents with tax, re-approvals and payments: items keep their side and the dial matches the settlements (DOC-3, CLS-11)", () => {
  const COUNT = Number(process.env.PROPERTY_COUNT ?? 200);
  for (const start of [3, 11, 2026]) {
    it(`holds after each of ${COUNT} random steps (seed ${start})`, async () => {
      const w = await world();
      const run = async (command: SetupCommand) => { const r = await w.cmd(command); if (r.status !== "done") throw new Error(JSON.stringify(r)); };
      await run({ type: "account.create", account: { id: TAX, code: "2250", name: "Sales tax", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {} } });
      await run({ type: "taxCode.create", code: "TAXED", name: "Tax 8.25%", kind: "taxable", components: [
        { id: "state", name: "State", authority: "State", accountId: TAX, rates: [{ from: "2026-01-01", rate: "0.0825" }] }] });

      let seed = start;
      // The high bits: the low bits of this generator repeat in short cycles.
      const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
      const kinds = [["invoice", "sales"], ["invoice", "purchase"], ["invoice", "sales"], ["credit_note", "sales"], ["credit_note", "purchase"]] as const;
      const docs: Doc[] = [];
      const header = (d: Pick<Doc, "direction">) => ({ entityId: US, partyId: d.direction === "sales" ? ACME : PAPERCO, documentDate: "2026-12-03" });
      const randomLines = () => Array.from({ length: 1 + rnd(3) }, () => ({
        accountId: rnd(2) ? A.supplies : A.software, description: "x", quantity: String(1 + rnd(9)),
        unitPrice: `${1 + rnd(900)}.${String(rnd(100)).padStart(2, "0")}`, taxCode: rnd(3) ? "TAXED" : "EXEMPT",
      }));
      const counts = { reapproved: 0, paid: 0, released: 0, corrected: 0, voided: 0, unapproveRefused: 0 };
      let n = 0;

      for (let i = 0; i < COUNT; i++) {
        const roll = rnd(12);
        const d = docs.length ? docs[rnd(docs.length)]! : undefined;
        const status = d ? (await w.docs.loadDocument(d.id))!.status : undefined;
        let step = `${i}: `;
        if (roll < 3 || !d) {
          const [kind, direction] = kinds[rnd(kinds.length)]!;
          const lines = randomLines();
          const s = await w.draft(kind, direction, { header: header({ direction }), lines });
          if (s.status !== "saved") throw new Error(JSON.stringify(s));
          const doc: Doc = { id: s.documentId, kind, direction, version: 1, lines };
          docs.push(doc);
          expect((await w.service.approve(doc.id, 1, MICHAEL)).status).toBe("saved");
          step += "approve";
        } else if (roll < 5 && status === "approved") {
          // Unapprove, sometimes edit, approve again; sometimes unapprove a second time, which must be refused.
          const e = await expected(w, d);
          const u = await w.service.unapprove(d.id, d.version, MICHAEL);
          if (e.settled > 0n) {
            expect(u.status === "refused" && u.errors.map((x) => x.code)).toEqual(["SETTLED"]);
            counts.unapproveRefused++;
            step += "unapprove refused";
          } else {
            expect(u.status).toBe("saved");
            if (rnd(2)) {
              // Unapproving twice is one unapproval: the second call replays and posts nothing more.
              const journals = w.store.allJournals().length;
              expect((await w.service.unapprove(d.id, d.version, MICHAEL)).status).toBe("saved");
              expect(w.store.allJournals()).toHaveLength(journals);
            }
            if (rnd(2)) {
              d.lines = randomLines();
              const s = await w.service.saveDraft({ documentId: d.id, expectedVersion: d.version, kind: d.kind, direction: d.direction, principalId: MICHAEL, header: header(d), lines: d.lines });
              if (s.status !== "saved") throw new Error(JSON.stringify(s));
              d.version = s.version;
            }
            if (rnd(4)) { expect((await w.service.approve(d.id, d.version, MICHAEL)).status).toBe("saved"); counts.reapproved++; }
            step += "unapprove and re-approve";
          }
        } else if (roll < 8 && status === "approved" && d.kind === "invoice") {
          // Pay part or all of what is open.
          const e = await expected(w, d);
          const open = e.total - e.settled;
          if (open === 0n) continue;
          const pay = rnd(2) ? open : 1n + BigInt(rnd(Number(open)));
          const amount = `${pay / 100n}.${String(pay % 100n).padStart(2, "0")}`;
          const r = await w.payments.record({
            key: `pay-${n++}`, principalId: MICHAEL, entityId: US, partyId: d.direction === "sales" ? ACME : PAPERCO, role: d.direction === "sales" ? "customer" : "supplier",
            direction: d.direction === "sales" ? "in" : "out", date: "2026-12-05", currency: "USD", amount, via: { accountId: A.cash }, applications: [{ itemId: e.itemId!, amount }],
          });
          expect(r.status).toBe("posted");
          counts.paid++;
          step += `pay ${amount}`;
        } else if (roll < 9 && status === "approved") {
          const e = await expected(w, d);
          if (!e.active.length) continue;
          const r = await w.payments.release({ key: `rel-${n++}`, principalId: MICHAEL, settlementId: e.active[rnd(e.active.length)]!.id, date: "2026-12-06" });
          expect(r.status).toBe("posted");
          counts.released++;
          step += "release";
        } else if (roll < 11 && status === "approved") {
          // An amount correction: settlements stay up to the new total; any excess becomes a credit.
          d.lines = randomLines();
          const r = await w.service.correct({ documentId: d.id, expectedVersion: d.version, kind: d.kind, direction: d.direction, principalId: MICHAEL, header: header(d), lines: d.lines });
          if (r.status !== "saved") throw new Error(JSON.stringify(r));
          d.version = r.version;
          counts.corrected++;
          step += "correct";
        } else if (status === "approved") {
          // Whether a void of a settled document goes through or is refused, the properties hold.
          const r = await w.service.void(d.id, d.version, MICHAEL);
          if (r.status === "saved") counts.voided++;
          step += `void ${r.status}`;
        } else continue;
        await check(w, docs, step);
      }
      expect(checkInvariants(w.store)).toEqual([]);
      // The run really exercised each kind of step.
      for (const [name, count] of Object.entries(counts)) expect([name, count > 0]).toEqual([name, true]);
    });
  }
});
