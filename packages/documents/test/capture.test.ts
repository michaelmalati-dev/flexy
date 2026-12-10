// Captured bills (BNK-5): a bill read from the inbox becomes a draft whose
// captured fields carry the source "capture", with the model and where each was
// read; the four checks run on every save and before approval; and a captured
// bill with changed bank details can't be paid.

import { describe, expect, it, vi } from "vitest";
import { CommandEngine, paymentHoldOf, type BankAccount } from "@flexy/ledger";
import { BankDetailsService, CaptureService, CodingService, fieldLabel, isLookalike, type CaptureRequest, type CaptureResult, type MoneyResult } from "../src";
import { A, BOT, MICHAEL, US } from "../../ledger/test/fixtures";
import { BOTH, PAPERCO, world } from "./world";

const ANNA = "p-anna", BEN = "p-ben";
const JO = "4b1f3a7e-0000-4000-8000-0000000000bb";
const onRecord: BankAccount = { accountName: "PaperCo", country: "US", routingNumber: "021000021", accountNumber: "123456789" };
const changed: BankAccount = { accountName: "PaperCo", country: "US", routingNumber: "011000015", accountNumber: "555000111" };

function saved(r: CaptureResult): Extract<CaptureResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(`expected saved, got ${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  return r;
}
function codes(r: { status: string; errors?: { code: string }[] }): string[] {
  return r.status === "refused" ? (r.errors ?? []).map((e) => e.code) : [];
}
function outcomes(r: Extract<CaptureResult, { status: "saved" }>) {
  return Object.fromEntries(r.checks.map((c) => [c.check, c.outcome]));
}

async function inbox() {
  const w = await world();
  w.store
    .addPrincipal({ id: ANNA, kind: "person", name: "Anna", roles: ["manage_parties"] })
    .addPrincipal({ id: BEN, kind: "person", name: "Ben", roles: ["manage_parties"] })
    .addPrincipal({ id: "p-inbox", kind: "app", name: "Inbox", roles: [] });
  const done = await w.cmd({ type: "party.update", partyId: PAPERCO, expectedVersion: 1, changes: {
    email: "ap@paperco.example", contacts: [{ id: JO, name: "Jo Park", email: "jo@paperco.example", phone: "+1 918 555 0100", roles: ["accounting"] }],
  } });
  if (done.status !== "done") throw new Error(JSON.stringify(done));
  const bank = new BankDetailsService(w.docs, new CommandEngine(w.store, { now: () => "2026-12-03T20:00:00.000Z" }));
  const decider = new BankDetailsService(w.docs, new CommandEngine(w.store, { now: () => "2026-12-03T20:30:00.000Z" }));
  const approveBank = (requestId: string) => decider.approve({
    key: `ok-${requestId}`, principalId: BEN, requestId, callBack: { calledBy: BEN, calledAt: "2026-12-03T20:15:00Z", phone: "+1 918 555 0100" },
  });
  // PaperCo's account on record.
  const first = await bank.propose({ key: "record", principalId: ANNA, partyId: PAPERCO, details: { bankAccount: onRecord } });
  if (first.status !== "done" || (await approveBank(first.requestId)).status !== "done") throw new Error("no bank record");
  const capture = new CaptureService(w.docs, w.service, bank, { now: () => "2026-12-03T21:00:00.000Z" });
  const coding = new CodingService(w.docs, w.service, new CommandEngine(w.store));
  const read = <T>(value: T, sourceText?: string, location?: string) => ({ value, sourceText, location });
  /** PaperCo's bill INV-1001: 3 reams at 125.00, no tax, 375.00, from Jo, with the account on record. */
  const bill = (extra: Partial<CaptureRequest> = {}): CaptureRequest => ({
    key: "msg-1", principalId: "p-inbox", entityId: US, modelVersion: "reader-2026-12",
    message: { channel: "inbox", sender: "jo@paperco.example", receivedAt: "2026-12-03T19:00:00Z", attachment: "att://msg-1/invoice.pdf" },
    supplier: { taxId: read("12-3456789", "EIN 12-3456789", "page 1, top right") },
    number: read("INV-1001", "Invoice INV-1001", "page 1, line 2"),
    documentDate: read("2026-12-01", "Dated 1 Dec 2026", "page 1, line 3"),
    lines: [{ description: read("Copy paper", "Copy paper A4"), quantity: read("3"), unitPrice: read("125.00", "125.00", "page 1, table row 1"), amount: read("375.00") }],
    total: read("375.00", "TOTAL 375.00", "page 1, bottom"),
    bankAccount: read<unknown>(onRecord, "Routing 021000021 Account 123456789", "page 1, footer"),
    ...extra,
  });
  const pay = (key: string, itemId: string) => w.payments.record({
    key, principalId: MICHAEL, entityId: US, partyId: PAPERCO, role: "supplier", direction: "out",
    date: "2026-12-05", currency: "USD", amount: "375.00", via: { accountId: A.cash }, applications: [{ itemId, amount: "375.00" }],
  });
  return { ...w, bank, approveBank, capture, coding, bill, read, pay };
}

describe("a captured bill becomes a draft that says where each field came from (BNK-5, AI-2)", () => {
  it("captured fields carry the source capture, with the model and where they were read; a retry names the same draft", async () => {
    const w = await inbox();
    const r = saved(await w.capture.capture(w.bill()));
    expect(r.replay).toBe(false);
    const h = r.current.header;
    expect(h).toMatchObject({ partyId: PAPERCO, reference: "INV-1001", documentDate: "2026-12-01" });
    expect(h.sources).toMatchObject({ partyId: "capture", reference: "capture", documentDate: "capture" });
    expect(h.suggestions!.reference).toMatchObject({ source: "capture", value: "INV-1001", modelVersion: "reader-2026-12", sourceText: "Invoice INV-1001", location: "page 1, line 2" });
    expect(h.capture).toMatchObject({ channel: "inbox", sender: "jo@paperco.example", attachment: "att://msg-1/invoice.pdf", total: "375.00", clearances: [] });
    const line = r.current.lines[0]!;
    expect(line.sources).toMatchObject({ description: "capture", unitPrice: "capture", accountId: "party" });
    expect(line.suggestions!.unitPrice).toMatchObject({ source: "capture", value: "125.00", location: "page 1, table row 1" });
    expect(fieldLabel("invoice", "purchase", line, "description")).toBe('Read from the bill: "Copy paper A4"');
    expect(outcomes(r)).toEqual({ 1: "pass", 2: "pass", 3: "pass", 4: "pass" });
    expect(r.record.flags.onHold).toBe(false);
    const again = saved(await w.capture.capture(w.bill()));
    expect([again.documentId, again.replay]).toEqual([r.documentId, true]);
  });

  it("refuses a capture it can't read, and matches the supplier by tax ID, email, sender's domain or name", async () => {
    const w = await inbox();
    expect(codes(await w.capture.capture(w.bill({ modelVersion: "" })))).toEqual(["CAPTURE_INVALID"]);
    expect(codes(await w.capture.capture(w.bill({ key: "m2", message: { channel: "inbox", receivedAt: "2026-12-03T19:00:00Z", attachment: "a" } })))).toEqual(["CAPTURE_INVALID"]);
    const byDomain = saved(await w.capture.capture(w.bill({ key: "m3", supplier: undefined })));
    expect(byDomain.current.header.partyId).toBe(PAPERCO);
    const byName = saved(await w.capture.capture(w.bill({ key: "m4", supplier: { name: w.read("paperco") }, message: { channel: "upload", receivedAt: "2026-12-03T19:00:00Z", attachment: "u" } })));
    expect(byName.current.header.partyId).toBe(PAPERCO);
    const nobody = saved(await w.capture.capture(w.bill({ key: "m5", supplier: { name: w.read("Unknown Ltd") }, message: { channel: "upload", receivedAt: "2026-12-03T19:00:00Z", attachment: "u" } })));
    expect(nobody.current.header.partyId).toBeUndefined();
    expect(outcomes(nobody)).toMatchObject({ 2: "warn", 3: "fail" });
  });
});

describe("the four checks", () => {
  it("1: lines that don't add up to the total block approval until fixed, or cleared by a person with a reason", async () => {
    const w = await inbox();
    const r = saved(await w.capture.capture(w.bill({ total: w.read("357.00") })));
    const one = r.checks.find((c) => c.check === 1)!;
    expect(one).toMatchObject({ outcome: "fail", blocks: true });
    expect(one.message).toContain("the bill's total is 357.00 USD");
    const refused = await w.service.approve(r.documentId, r.version, MICHAEL);
    expect(codes(refused)).toEqual(["CAPTURE_CHECK_FAILED"]);
    expect(codes(await w.capture.clear({ documentId: r.documentId, version: r.version, check: 1, reason: "Typo", principalId: BOT }))).toEqual(["NOT_A_PERSON"]);
    expect(codes(await w.capture.clear({ documentId: r.documentId, version: r.version, check: 1, reason: " ", principalId: MICHAEL }))).toEqual(["REASON_REQUIRED"]);
    expect(codes(await w.capture.clear({ documentId: r.documentId, version: r.version, check: 3, reason: "x", principalId: MICHAEL }))).toEqual(["CHECK_NOT_FAILING"]);
    const cleared = saved(await w.capture.clear({ documentId: r.documentId, version: r.version, check: 1, reason: "Supplier confirmed 375.00 by phone", principalId: MICHAEL }));
    expect(cleared.checks.find((c) => c.check === 1)).toMatchObject({ outcome: "fail", blocks: false, cleared: { by: MICHAEL, reason: "Supplier confirmed 375.00 by phone" } });
    expect((await w.service.approve(r.documentId, cleared.version, MICHAEL)).status).toBe("saved");
  });

  it("1: a line or its tax that doesn't match its rate fails, and a clearance covers only the failure it cleared", async () => {
    const w = await inbox();
    const r = saved(await w.capture.capture(w.bill({ lines: [{ description: w.read("Copy paper"), quantity: w.read("3"), unitPrice: w.read("125.00"), amount: w.read("365.00") }] })));
    expect(r.checks.find((c) => c.check === 1)!.message).toContain("line 1 comes to 375.00 USD; the bill shows 365.00 USD");
    const cleared = saved(await w.capture.clear({ documentId: r.documentId, version: r.version, check: 1, reason: "Read wrong", principalId: MICHAEL }));
    // An edit that fails differently needs clearing again.
    const edited = await w.service.saveDraft({ documentId: r.documentId, expectedVersion: cleared.version, kind: "invoice", direction: "purchase", principalId: MICHAEL,
      header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-01", reference: "INV-1001" },
      lines: [{ lineId: r.current.lines[0]!.lineId, description: "Copy paper", quantity: "4", unitPrice: "125.00", accountId: A.supplies }] });
    if (edited.status !== "saved") throw new Error(JSON.stringify(edited));
    expect((await w.capture.checks(r.documentId)).find((c) => c.check === 1)).toMatchObject({ outcome: "fail", blocks: true });
    expect(codes(await w.service.approve(r.documentId, edited.version, MICHAEL))).toEqual(["CAPTURE_CHECK_FAILED"]);
  });

  it("2: the same supplier and number blocks; the same amount within a week only warns", async () => {
    const w = await inbox();
    const first = saved(await w.capture.capture(w.bill()));
    expect((await w.service.approve(first.documentId, first.version, MICHAEL)).status).toBe("saved");
    const same = saved(await w.capture.capture(w.bill({ key: "msg-2", number: w.read("inv 1001") })));
    expect(same.checks.find((c) => c.check === 2)).toMatchObject({ outcome: "fail", blocks: true, matches: [first.documentId] });
    expect(codes(await w.service.approve(same.documentId, same.version, MICHAEL))).toEqual(["CAPTURE_CHECK_FAILED"]);
    const near = saved(await w.capture.capture(w.bill({ key: "msg-3", number: w.read("INV-1002"), documentDate: w.read("2026-12-05") })));
    expect(near.checks.find((c) => c.check === 2)).toMatchObject({ outcome: "warn", blocks: false });
    // A warning doesn't block approving it on its own, but it can't go in a batch (AI-2).
    expect(codes(await w.capture.approveBatch({ principalId: MICHAEL, documents: [{ documentId: near.documentId, version: near.version }] }))).toEqual(["FLAGGED_ONE_AT_A_TIME"]);
    expect((await w.service.approve(near.documentId, near.version, MICHAEL)).status).toBe("saved");
  });

  it("2: reads only the supplier's own bills, a bill corrected to it included (#131's timeout)", async () => {
    const w = await inbox();
    for (let i = 0; i < 40; i++) {
      const b = await w.draft("invoice", "purchase", { lines: [{ accountId: A.supplies, unitPrice: "1.00" }] });
      if (b.status !== "saved") throw new Error(JSON.stringify(b));
      expect((await w.service.approve(b.documentId, 1, MICHAEL)).status).toBe("saved");
    }
    // A bill from PaperCo, corrected to Northwind: its version is saved by the correction's commit.
    const header = { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03", reference: "NW-7" };
    const moved = await w.draft("invoice", "purchase", { header, lines: [{ accountId: A.supplies, unitPrice: "9.00" }] });
    if (moved.status !== "saved") throw new Error(JSON.stringify(moved));
    expect((await w.service.approve(moved.documentId, 1, MICHAEL)).status).toBe("saved");
    expect((await w.service.correct({ documentId: moved.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL,
      header: { ...header, partyId: BOTH }, lines: [{ accountId: A.supplies, unitPrice: "9.00" }] })).status).toBe("saved");
    const reads = vi.spyOn(w.store, "documentStateOf");
    const found = await w.docs.partyDocuments({ entityId: US, partyId: BOTH, kind: "invoice", direction: "purchase" });
    expect(found.map((x) => [x.record.id, x.version.version, x.version.header.reference])).toEqual([[moved.documentId, 2, "NW-7"]]);
    // PaperCo's 40 bills aren't read to find Northwind's one.
    expect(reads.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("3: changed bank details hold the bill and the party and start the change; the bill can't be paid", async () => {
    const w = await inbox();
    const r = saved(await w.capture.capture(w.bill({ bankAccount: w.read<unknown>(changed, "Routing 011000015 Account 555000111", "page 1, footer") })));
    expect(r.checks.find((c) => c.check === 3)).toMatchObject({ outcome: "fail", blocks: false });
    expect(r.record.flags.onHold).toBe(true);
    expect(r.bankChange).toMatchObject({ status: "started" });
    const s = await w.store.setup();
    const hold = paymentHoldOf(s, PAPERCO)!;
    expect(hold.requestId).toBe(r.bankChange!.requestId);
    expect(s.bankDetailsRequest(hold.requestId)).toMatchObject({ documentId: r.documentId, details: { bankAccount: { accountNumber: "555000111" } } });
    // Check 3 doesn't block approval.
    expect((await w.service.approve(r.documentId, r.version, MICHAEL)).status).toBe("saved");
    const itemId = (await w.docs.openItemsFor(r.documentId))[0]!.item.id;
    // Done when a captured bill with changed bank details can't be paid.
    expect(codes(await w.pay("pay-1", itemId))).toEqual(["PAYMENT_HOLD"]);
    // Rejected: the party's hold lifts, the bill's stays until a person releases it.
    expect((await w.bank.reject({ key: "no", principalId: BEN, requestId: hold.requestId, reason: "Jo says the bank didn't change" })).status).toBe("done");
    const blocked: MoneyResult = await w.pay("pay-2", itemId);
    expect(codes(blocked)).toEqual(["PAYMENT_HOLD"]);
    expect(blocked.status === "refused" && blocked.errors[0]!.message).toContain("release the bill with a reason");
    expect(await w.capture.paymentHold(r.documentId)).toMatchObject({ held: true });
    expect(codes(await w.capture.releaseHold({ documentId: r.documentId, principalId: BOT, reason: "x" }))).toEqual(["NOT_A_PERSON"]);
    expect((await w.capture.releaseHold({ documentId: r.documentId, principalId: MICHAEL, reason: "Pay to the account on record" })).status).toBe("released");
    expect(await w.capture.paymentHold(r.documentId)).toMatchObject({ held: false, released: { by: MICHAEL, reason: "Pay to the account on record" } });
    expect((await w.pay("pay-3", itemId)).status).toBe("posted");
  });

  it("3: once the change is approved, the bill's details match the record and its hold lifts by itself", async () => {
    const w = await inbox();
    const r = saved(await w.capture.capture(w.bill({ bankAccount: w.read<unknown>(changed) })));
    expect((await w.service.approve(r.documentId, r.version, MICHAEL)).status).toBe("saved");
    const itemId = (await w.docs.openItemsFor(r.documentId))[0]!.item.id;
    expect(codes(await w.pay("pay-1", itemId))).toEqual(["PAYMENT_HOLD"]);
    expect((await w.approveBank(r.bankChange!.requestId!)).status).toBe("done");
    expect(await w.capture.paymentHold(r.documentId)).toMatchObject({ held: false });
    expect((await w.pay("pay-2", itemId)).status).toBe("posted");
    // A second bill with the same new details matches the record now.
    const next = saved(await w.capture.capture(w.bill({ key: "msg-2", number: w.read("INV-1002"), documentDate: w.read("2026-12-20"), bankAccount: w.read<unknown>(changed) })));
    expect(next.checks.find((c) => c.check === 3)!.outcome).toBe("pass");
  });

  it("3: details that can't be read as an account hold payment and start nothing; a change already waiting is named", async () => {
    const w = await inbox();
    const unreadable = saved(await w.capture.capture(w.bill({ bankAccount: w.read<unknown>({ ...changed, routingNumber: "011000016" }) })));
    expect(unreadable.checks.find((c) => c.check === 3)).toMatchObject({ outcome: "fail" });
    expect(unreadable.record.flags.onHold).toBe(true);
    expect(unreadable.bankChange).toBeUndefined();
    const one = saved(await w.capture.capture(w.bill({ key: "msg-2", number: w.read("INV-2"), documentDate: w.read("2026-12-20"), bankAccount: w.read<unknown>(changed) })));
    const two = saved(await w.capture.capture(w.bill({ key: "msg-3", number: w.read("INV-3"), documentDate: w.read("2026-12-27"), bankAccount: w.read<unknown>(changed) })));
    expect(two.bankChange).toEqual({ status: "waiting", requestId: one.bankChange!.requestId });
  });

  it("4: a lookalike of the supplier's domain blocks approval; a subdomain is the supplier's; an unknown one warns", async () => {
    const w = await inbox();
    const fake = saved(await w.capture.capture(w.bill({ message: { channel: "inbox", sender: "jo@paperc0.example", receivedAt: "2026-12-03T19:00:00Z", attachment: "a" } })));
    expect(fake.checks.find((c) => c.check === 4)).toMatchObject({ outcome: "fail", blocks: true });
    expect(codes(await w.service.approve(fake.documentId, fake.version, MICHAEL))).toEqual(["CAPTURE_CHECK_FAILED"]);
    const sub = saved(await w.capture.capture(w.bill({ key: "m2", number: w.read("INV-2"), documentDate: w.read("2026-12-20"), message: { channel: "inbox", sender: "billing@mail.paperco.example", receivedAt: "2026-12-03T19:00:00Z", attachment: "a" } })));
    expect(sub.checks.find((c) => c.check === 4)!.outcome).toBe("pass");
    const other = saved(await w.capture.capture(w.bill({ key: "m3", number: w.read("INV-3"), documentDate: w.read("2026-12-27"), message: { channel: "inbox", sender: "jo@gmail.com", receivedAt: "2026-12-03T19:00:00Z", attachment: "a" } })));
    expect(other.checks.find((c) => c.check === 4)).toMatchObject({ outcome: "warn", blocks: false });
  });

  it("tells a lookalike from the real domain", () => {
    for (const fake of ["paperc0.example", "papercoo.example", "paperco.examp1e.com", "paperco.example.evil.io", "paperco-billing.example", "papreco.example", "xn--paperco-9za.example", "paperco.co"]) {
      expect([fake, isLookalike(fake, "paperco.example")]).toEqual([fake, true]);
    }
    for (const fine of ["paperco.example", "mail.paperco.example", "gmail.com", "staples.com"]) {
      expect([fine, isLookalike(fine, "paperco.example")]).toEqual([fine, false]);
    }
    expect(isLookalike("acrne.com", "acme.com")).toBe(true);
    expect(isLookalike("acme.co.uk", "acme.com")).toBe(true);
  });
});

describe("bulk approval and accuracy (AI-1, AI-2)", () => {
  it("a batch with a flagged bill is refused whole; one with none is approved", async () => {
    const w = await inbox();
    const good = saved(await w.capture.capture(w.bill()));
    const flagged = saved(await w.capture.capture(w.bill({ key: "m2", number: w.read("INV-2"), documentDate: w.read("2026-12-20"), total: w.read("1.00") })));
    const both = [{ documentId: good.documentId, version: good.version }, { documentId: flagged.documentId, version: flagged.version }];
    expect(codes(await w.capture.approveBatch({ principalId: MICHAEL, documents: both }))).toEqual(["FLAGGED_ONE_AT_A_TIME"]);
    expect((await w.docs.loadDocument(good.documentId))!.status).toBe("draft");
    const ok = await w.capture.approveBatch({ principalId: MICHAEL, documents: [both[0]!] });
    expect(ok.status === "done" && ok.results.map((x) => x.status)).toEqual(["saved"]);
  });

  it("a captured field a person corrects counts as a miss for the supplier", async () => {
    const w = await inbox();
    const r = saved(await w.capture.capture(w.bill({ documentDate: w.read("2026-12-01") })));
    const fixed = await w.service.saveDraft({ documentId: r.documentId, expectedVersion: r.version, kind: "invoice", direction: "purchase", principalId: MICHAEL,
      header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-02", reference: "INV-1001" },
      lines: r.current.lines.map((l) => ({ lineId: l.lineId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, accountId: l.accountId, taxCode: l.taxCode, dimensions: l.dimensions })) });
    if (fixed.status !== "saved") throw new Error(JSON.stringify(fixed));
    expect(fixed.current.header.sources).toMatchObject({ documentDate: "entered", reference: "capture" });
    expect((await w.service.approve(r.documentId, fixed.version, MICHAEL)).status).toBe("saved");
    const rows = await w.capture.supplierAccuracy(PAPERCO);
    expect(rows.find((x) => x.field === "header.documentDate")).toMatchObject({ suggested: 1, kept: 0, changed: 1 });
    expect(rows.find((x) => x.field === "header.reference")).toMatchObject({ suggested: 1, kept: 1, changed: 0 });
    expect(rows.find((x) => x.field === "unitPrice")).toMatchObject({ suggested: 1, kept: 1 });
    expect((await w.coding.accuracy({ partyId: PAPERCO, by: ["source"] })).find((x) => x.source === "capture")).toMatchObject({ changed: 1 });
  });
});
