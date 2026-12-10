// Captured bills on Postgres (BNK-5): the draft, its flags and its header's
// captured fields read back as kept; the duplicate check reads the supplier's
// bills in one query; a captured bill with changed bank details can't be paid;
// and a corrected header field counts as a miss.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { CommandEngine, type BankAccount, type SetupCommand } from "@flexy/ledger";
import { BankDetailsService, CaptureService, DocumentService, PaymentService, type CaptureRequest, type CaptureResult } from "@flexy/documents";
import { PgDocumentStore } from "../src";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

const onRecord: BankAccount = { accountName: "Supplier Inc", country: "US", routingNumber: "021000021", accountNumber: "123456789" };
const changed: BankAccount = { ...onRecord, routingNumber: "011000015", accountNumber: "555000111" };

function saved(r: CaptureResult): Extract<CaptureResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(`expected saved, got ${JSON.stringify(r)}`);
  return r;
}

async function inbox(o: Org) {
  const x = { ap: randomUUID(), party: randomUUID(), jo: randomUUID(), anna: randomUUID(), ben: randomUUID(), app: randomUUID() };
  const commands = new CommandEngine(o.store);
  const run = async (command: SetupCommand) => {
    const r = await commands.execute({ key: randomUUID(), principalId: o.ids.michael!, command });
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await run({ type: "principal.create", principal: { id: x.anna, kind: "person", name: "Anna", roles: ["manage_parties"] } });
  await run({ type: "principal.create", principal: { id: x.ben, kind: "person", name: "Ben", roles: ["manage_parties"] } });
  await run({ type: "principal.create", principal: { id: x.app, kind: "app", name: "Inbox", roles: [] } });
  await run({ type: "account.create", account: { id: x.ap, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
  await run({ type: "party.create", party: {
    id: x.party, name: "Supplier Inc", email: "ap@supplier.example", taxId: "12-3456789",
    roles: [{ role: "supplier", controlAccountId: x.ap, termsDays: 30, defaultAccountId: o.ids.supplies!, defaultTaxCode: "OUT_OF_SCOPE" }],
    contacts: [{ id: x.jo, name: "Jo Park", email: "jo@supplier.example", phone: "+1 918 555 0100", roles: ["accounting"] }],
  } });
  const docs = new PgDocumentStore(db.pool, o.orgId);
  const service = new DocumentService(docs, o.engine);
  const bank = new BankDetailsService(docs, new CommandEngine(o.store, { now: () => "2026-12-03T20:00:00.000Z" }));
  const decider = new BankDetailsService(docs, new CommandEngine(o.store, { now: () => "2026-12-03T20:30:00.000Z" }));
  const first = await bank.propose({ key: "record", principalId: x.anna, partyId: x.party, details: { bankAccount: onRecord } });
  if (first.status !== "done") throw new Error(JSON.stringify(first));
  const ok = await decider.approve({ key: "ok", principalId: x.ben, requestId: first.requestId, callBack: { calledBy: x.ben, calledAt: "2026-12-03T20:15:00Z", phone: "+1 918 555 0100" } });
  if (ok.status !== "done") throw new Error(JSON.stringify(ok));
  const capture = new CaptureService(docs, service, bank);
  const payments = new PaymentService(docs, o.engine);
  const read = <T>(value: T, sourceText?: string) => ({ value, sourceText });
  const bill = (extra: Partial<CaptureRequest> = {}): CaptureRequest => ({
    key: randomUUID(), principalId: x.app, entityId: o.ids.us!, modelVersion: "reader-1",
    message: { channel: "inbox", sender: "jo@supplier.example", receivedAt: "2026-12-03T19:00:00Z", attachment: "att://1" },
    supplier: { taxId: read("12-3456789") }, number: read("INV-77", "Invoice INV-77"), documentDate: read("2026-12-01"),
    lines: [{ description: read("Paper"), quantity: read("3"), unitPrice: read("125.00"), amount: read("375.00") }],
    total: read("375.00"), bankAccount: read<unknown>(onRecord), ...extra,
  });
  return { ...x, docs, service, capture, payments, bill, read };
}

let db: Awaited<ReturnType<typeof scratchDatabase>>;

if (!DATABASE_URL) {
  describe("Captured bills on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Captured bills on Postgres (BNK-5)", () => {
    it("a bill with changed bank details holds payment, flagged on the document; its duplicate is found; a corrected header field counts as a miss", async () => {
      const o = await newOrg(db.pool);
      const w = await inbox(o);
      const r = saved(await w.capture.capture(w.bill({ bankAccount: w.read<unknown>(changed) })));
      expect(r.checks.map((c) => [c.check, c.outcome])).toEqual([[1, "pass"], [2, "pass"], [3, "fail"], [4, "pass"]]);
      expect(r.bankChange?.status).toBe("started");
      const loaded = (await w.docs.loadDocument(r.documentId))!;
      expect(loaded.flags).toEqual({ sent: false, disputed: false, onHold: true });
      const v = (await w.docs.loadVersion(r.documentId, r.version))!;
      expect(v.header).toMatchObject({ reference: "INV-77", sources: { reference: "capture", partyId: "capture" }, capture: { modelVersion: "reader-1", clearances: [] } });

      // The same number again, from the same supplier: blocked.
      const dup = saved(await w.capture.capture(w.bill({ number: w.read("inv-0077") })));
      expect(dup.checks.find((c) => c.check === 2)).toMatchObject({ outcome: "fail", matches: [r.documentId] });
      // Each blocks the other while both stand; the second is deleted.
      expect((await w.capture.checks(r.documentId)).find((c) => c.check === 2)).toMatchObject({ outcome: "fail", matches: [dup.documentId] });
      expect((await w.service.deleteDraft(dup.documentId, dup.version)).status).toBe("saved");

      // A person corrects the date the capture read; the bill is approved, and can't be paid.
      const fixed = await w.service.saveDraft({ documentId: r.documentId, expectedVersion: r.version, kind: "invoice", direction: "purchase", principalId: o.ids.michael!,
        header: { entityId: o.ids.us!, partyId: w.party, documentDate: "2026-12-02", reference: "INV-77" },
        lines: v.lines.map((l) => ({ lineId: l.lineId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, accountId: l.accountId, taxCode: l.taxCode })) });
      if (fixed.status !== "saved") throw new Error(JSON.stringify(fixed));
      expect((await w.service.approve(r.documentId, fixed.version, o.ids.michael!)).status).toBe("saved");
      const itemId = (await w.docs.openItemsFor(r.documentId))[0]!.item.id;
      const pay = await w.payments.record({
        key: "pay", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: w.party, role: "supplier", direction: "out",
        date: "2026-12-05", currency: "USD", amount: "375.00", via: { accountId: o.ids.cash! }, applications: [{ itemId, amount: "375.00" }],
      });
      expect(pay.status === "refused" && pay.errors.map((e) => e.code)).toEqual(["PAYMENT_HOLD"]);
      const rows = await w.capture.supplierAccuracy(w.party);
      expect(rows.find((x) => x.field === "header.documentDate")).toMatchObject({ suggested: 1, changed: 1 });
      expect(rows.find((x) => x.field === "header.reference")).toMatchObject({ suggested: 1, kept: 1 });

      // A person releases the bill's hold, with a reason, once the change is rejected: it pays.
      const hold = (await o.store.setup()).bankDetails(w.party).requests.find((q) => q.state === "waiting")!;
      const decider = new BankDetailsService(w.docs, new CommandEngine(o.store, { now: () => "2026-12-04T09:00:00.000Z" }));
      expect((await decider.reject({ key: "no", principalId: w.ben, requestId: hold.id, reason: "Not from the supplier" })).status).toBe("done");
      expect((await w.capture.releaseHold({ documentId: r.documentId, principalId: o.ids.michael!, reason: "Pay to the account on record" })).status).toBe("released");
      expect((await w.docs.loadDocument(r.documentId))!.flags).toMatchObject({ onHold: false, holdReleased: { by: o.ids.michael, reason: "Pay to the account on record" } });
      const paid = await w.payments.record({
        key: "pay-2", principalId: o.ids.michael!, entityId: o.ids.us!, partyId: w.party, role: "supplier", direction: "out",
        date: "2026-12-05", currency: "USD", amount: "375.00", via: { accountId: o.ids.cash! }, applications: [{ itemId, amount: "375.00" }],
      });
      expect(paid.status).toBe("posted");
    });

    it("the duplicate check's read finds the supplier's bills through the party index, not every bill (#131's timeout)", async () => {
      const o = await newOrg(db.pool);
      const w = await inbox(o);
      const c = await db.owner.connect();
      try {
        await c.query("begin");
        // With scans off, the plan uses an index only where one serves the party's filter.
        await c.query("set local enable_seqscan = off");
        const { rows } = await c.query(
          `explain select d.id from document d
             join document_version v on v.org_id = d.org_id and v.document_id = d.id and v.version = d.current_version
            where d.org_id = $1 and d.entity_id = $2 and d.kind = 'invoice' and d.direction = 'purchase' and d.status <> 'deleted'
              and v.header->>'partyId' = $3`, [o.orgId, o.ids.us!, w.party]);
        expect(rows.map((r) => String(r["QUERY PLAN"])).join("\n")).toContain("document_version_party");
        await c.query("rollback");
      } finally {
        c.release();
      }
    });
  });
}
