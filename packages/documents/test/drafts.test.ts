// M2 slice 1: parties, items, numbering and drafts. Nothing posts.
// Done when a draft of every type saves, keeps its versions and takes no number.

import { describe, expect, it } from "vitest";
import { CommandEngine, type CommandResult, type SetupCommand } from "@flexy/ledger";
import {
  DOCUMENT_TYPES, DocumentService, InMemoryDocumentStore, formatNumber,
  type Direction, type DocumentKind, type DocumentResult, type SaveDraftRequest,
} from "../src";
import { A, DEPT, MICHAEL, OPS_DEPT, SALES_DEPT, UK, US, setup } from "../../ledger/test/fixtures";

const AP = "acct-2000";
const ACME = "party-acme", PAPERCO = "party-paperco", BOTH = "party-both", ANN = "party-ann";
const CONSULT = "item-consult", WIDGET = "item-widget";

function codes(r: DocumentResult | CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

async function world() {
  const { store } = setup();
  const commands = new CommandEngine(store);
  let n = 0;
  const cmd = (command: SetupCommand) => commands.execute({ key: `c${n++}`, principalId: MICHAEL, command });
  const must = async (command: SetupCommand) => {
    const r = await cmd(command);
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await must({ type: "account.create", account: { id: AP, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
  await must({ type: "party.create", party: { id: ACME, name: "Acme Corp", email: "ap@acme.example", roles: [
    { role: "customer", controlAccountId: A.receivables, termsDays: 30, defaultDimensions: { [DEPT]: SALES_DEPT } },
  ] } });
  await must({ type: "party.create", party: { id: PAPERCO, name: "PaperCo", taxId: "12-3456789", roles: [
    { role: "supplier", controlAccountId: AP, termsDays: 15, defaultAccountId: A.supplies, defaultTaxCode: "EXEMPT" },
  ] } });
  await must({ type: "party.create", party: { id: BOTH, name: "Northwind", roles: [
    { role: "customer", controlAccountId: A.receivables, termsDays: 10 },
    { role: "supplier", controlAccountId: AP, termsDays: 45 },
  ] } });
  await must({ type: "party.create", party: { id: ANN, name: "Ann Lee", roles: [{ role: "employee", controlAccountId: AP, termsDays: 0 }] } });
  await must({ type: "item.create", item: { id: CONSULT, code: "CONSULT", name: "Consulting hour", unit: "hour", salePrice: "125.00", currency: "USD", incomeAccountId: A.software, salesTaxCode: "OUT_OF_SCOPE", tracked: false } });
  await must({ type: "item.create", item: { id: WIDGET, code: "WIDGET", name: "Widget", unit: "each", salePrice: "0.125", purchasePrice: "0.08", currency: "USD", incomeAccountId: A.software, expenseAccountId: A.supplies, tracked: true } });

  const docs = new InMemoryDocumentStore(store);
  const service = new DocumentService(docs, { now: () => "2026-12-03T20:00:00.000Z" });
  const draft = (kind: DocumentKind, direction: Direction, extra: Partial<SaveDraftRequest> = {}) =>
    service.saveDraft({
      kind, direction, principalId: MICHAEL,
      header: { entityId: US, partyId: direction === "sales" ? ACME : kind === "expense_claim" ? ANN : PAPERCO, documentDate: "2026-12-03" },
      lines: [{ itemId: CONSULT, quantity: "3" }],
      ...extra,
    });
  return { store, cmd, docs, service, draft };
}

describe("parties and items (DOC-1, DOC-19, CTL-6)", () => {
  it("creates them through audited commands", async () => {
    const { store } = await world();
    expect(store.party(BOTH)!.roles.map((r) => r.role)).toEqual(["customer", "supplier"]);
    expect(store.item(WIDGET)).toMatchObject({ salePrice: "0.125", tracked: true, version: 1 });
    expect(store.allAuditEntries().filter((e) => e.targetType === "party" || e.targetType === "item")).toHaveLength(6);
  });

  it("refuses a role without a control account, a parent loop and bad item data", async () => {
    const { cmd } = await world();
    expect(codes(await cmd({ type: "party.create", party: { id: "p-x", name: "X", roles: [{ role: "customer", controlAccountId: A.cash, termsDays: 30 }] } }))).toEqual(["PARTY_INVALID"]);
    await cmd({ type: "party.update", partyId: PAPERCO, changes: { parentId: BOTH } });
    expect(codes(await cmd({ type: "party.update", partyId: BOTH, changes: { parentId: PAPERCO } }))).toEqual(["PARTY_INVALID"]);
    expect(codes(await cmd({ type: "item.create", item: { id: "i-x", code: "WIDGET", name: "Dup", unit: "each", salePrice: "abc", currency: "USD", incomeAccountId: A.receivables, tracked: false } })))
      .toEqual(["ITEM_EXISTS", "ITEM_INVALID", "ITEM_INVALID"]);
  });

  it("records old and new values when a party changes", async () => {
    const { store, cmd } = await world();
    expect((await cmd({ type: "party.update", partyId: ACME, changes: { name: "Acme Corporation" } })).status).toBe("done");
    const entry = store.allAuditEntries().at(-1)!;
    expect(entry.oldValue).toEqual({ name: "Acme Corp" });
    expect(entry.newValue).toEqual({ name: "Acme Corporation" });
    expect(store.party(ACME)!.version).toBe(2);
  });
});

describe("one document shape, every type (DOC-3)", () => {
  it("saves a draft of every supported type, with no number and nothing posted", async () => {
    const { store, draft } = await world();
    const kinds = Object.entries(DOCUMENT_TYPES).flatMap(([kind, dirs]) => Object.keys(dirs).map((d) => [kind, d] as [DocumentKind, Direction]));
    expect(kinds).toHaveLength(7);
    for (const [kind, direction] of kinds) {
      const r = await draft(kind, direction, { lines: [{ accountId: A.software, description: "Line", quantity: "1", unitPrice: "10.00" }] });
      expect(r.status).toBe("saved");
      if (r.status === "saved") {
        expect(r.record.status).toBe("draft");
        expect(r.record.number).toBeUndefined();
      }
    }
    expect(store.allJournals()).toHaveLength(0);
  });

  it("has no sales order, which is still an open decision", async () => {
    const { draft } = await world();
    expect(codes(await draft("order", "sales"))).toEqual(["TYPE_UNSUPPORTED"]);
  });

  it("needs the right role on the party", async () => {
    const { draft, cmd } = await world();
    expect(codes(await draft("invoice", "purchase", { header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" } }))).toEqual(["PARTY_ROLE_MISSING"]);
    expect((await draft("invoice", "purchase", { header: { entityId: US, partyId: BOTH, documentDate: "2026-12-03" } })).status).toBe("saved");
    await cmd({ type: "party.update", partyId: PAPERCO, changes: { archived: true } });
    expect(codes(await draft("invoice", "purchase"))).toEqual(["PARTY_ARCHIVED"]);
  });
});

describe("coding without typing (DOC-4, DIM-5)", () => {
  it("fills account, price, description and tax from the item, and terms and dimensions from the party", async () => {
    const { draft } = await world();
    const r = await draft("invoice", "sales");
    if (r.status !== "saved") throw new Error(JSON.stringify(r));
    const line = r.current.lines[0]!;
    expect(line).toMatchObject({ accountId: A.software, description: "Consulting hour", unitPrice: "125.00", taxCode: "OUT_OF_SCOPE", amount: 37500n });
    expect(line.dimensions).toEqual({ [DEPT]: SALES_DEPT });
    expect(line.sources).toEqual({ accountId: "item", description: "item", unitPrice: "item", taxCode: "item", [`dimensions.${DEPT}`]: "party" });
    expect(r.current.header.dueDate).toBe("2027-01-02"); // 30 days
    expect(r.current.subtotal).toBe(37500n);
  });

  it("lets entered values win, and uses the party's defaults where the item has none", async () => {
    const { draft } = await world();
    const r = await draft("invoice", "purchase", { lines: [
      { description: "Toner", quantity: "2", unitPrice: "39.995" },
      { itemId: WIDGET, quantity: "250", accountId: A.software, dimensions: { [DEPT]: OPS_DEPT } },
    ] });
    if (r.status !== "saved") throw new Error(JSON.stringify(r));
    const [toner, widgets] = r.current.lines;
    expect(toner).toMatchObject({ accountId: A.supplies, taxCode: "EXEMPT", amount: 7999n }); // 2 × 39.995 = 79.99
    expect(toner!.sources).toMatchObject({ accountId: "party", taxCode: "party", unitPrice: "entered" });
    expect(widgets).toMatchObject({ accountId: A.software, unitPrice: "0.08", amount: 2000n });
    expect(widgets!.sources).toMatchObject({ accountId: "entered", unitPrice: "item", [`dimensions.${DEPT}`]: "entered" });
    expect(r.current.header.dueDate).toBe("2026-12-18"); // PaperCo's 15 days
  });

  it("rounds each line half away from zero, with no floating point", async () => {
    const { draft } = await world();
    const r = await draft("invoice", "sales", { lines: [
      { itemId: WIDGET, quantity: "3" },     // 0.375 → 0.38
      { itemId: WIDGET, quantity: "2.5" },   // 0.3125 → 0.31
      { description: "Big", quantity: "1000000", unitPrice: "9999999.99" },
    ] });
    if (r.status !== "saved") throw new Error(JSON.stringify(r));
    expect(r.current.lines.map((l) => l.amount)).toEqual([38n, 31n, 999999999000000n]);
  });

  it("refuses a control account, an unknown item and a bad number, all at once", async () => {
    const { draft } = await world();
    const r = await draft("invoice", "sales", { lines: [
      { accountId: A.receivables, quantity: "1", unitPrice: "5" },
      { itemId: "nope" },
      { description: "x", quantity: "two", unitPrice: "5" },
    ] });
    expect(r.status === "refused" && r.errors.map((e) => [e.code, e.line])).toEqual([["CONTROL_ACCOUNT", 1], ["ITEM_UNKNOWN", 2], ["NUMBER_INVALID", 3]]);
  });

  it("takes the currency from the party role or the entity", async () => {
    const { draft } = await world();
    const r = await draft("invoice", "sales", { header: { entityId: UK, partyId: ACME, documentDate: "2026-12-03" }, lines: [{ description: "Fee", quantity: "1", unitPrice: "100" }] });
    expect(r.status === "saved" && r.current.header.currency).toBe("GBP");
  });
});

describe("versions and status (DOC-3)", () => {
  it("keeps every version, and refuses a save over someone else's", async () => {
    const { service, docs, draft } = await world();
    const v1 = await draft("invoice", "sales");
    if (v1.status !== "saved") throw new Error("expected saved");
    const edit = (expectedVersion: number, qty: string) => service.saveDraft({
      documentId: v1.documentId, expectedVersion, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" }, lines: [{ itemId: CONSULT, quantity: qty }],
    });
    const v2 = await edit(1, "4");
    expect(v2.status === "saved" && v2.version).toBe(2);
    expect(codes(await edit(1, "5"))).toEqual(["VERSION_STALE"]);
    const [a, b] = await Promise.all([edit(2, "6"), edit(2, "7")]);
    expect([a.status, b.status].sort()).toEqual(["refused", "saved"]);
    expect((await docs.loadVersion(v1.documentId, 1))!.subtotal).toBe(37500n);
    expect((await docs.loadVersion(v1.documentId, 2))!.subtotal).toBe(50000n);
    expect((await docs.loadDocument(v1.documentId))!.currentVersion).toBe(3);
  });

  it("submits, withdraws and deletes only drafts", async () => {
    const { service, docs, draft } = await world();
    const d = await draft("invoice", "purchase");
    if (d.status !== "saved") throw new Error("expected saved");
    expect((await service.submit(d.documentId, 1)).status).toBe("saved");
    expect(codes(await service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL, header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03" }, lines: [] }))).toEqual(["NOT_A_DRAFT"]);
    expect(codes(await service.deleteDraft(d.documentId, 1))).toEqual(["NOT_A_DRAFT"]);
    expect((await service.withdraw(d.documentId, 1)).status).toBe("saved");
    expect((await service.deleteDraft(d.documentId, 1)).status).toBe("saved");
    expect((await docs.loadDocument(d.documentId))!.status).toBe("deleted");
    expect(await docs.loadVersion(d.documentId, 1)).toBeDefined(); // versions stay
  });

  it("keeps a document's type and entity", async () => {
    const { service, draft } = await world();
    const d = await draft("invoice", "sales");
    if (d.status !== "saved") throw new Error("expected saved");
    const r = await service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "credit_note", direction: "sales", principalId: MICHAEL, header: { entityId: US, partyId: ACME, documentDate: "2026-12-03" }, lines: [] });
    expect(codes(r)).toEqual(["DOCUMENT_CHANGED_TYPE"]);
  });
});

describe("numbering", () => {
  it("runs gapless per entity and type", async () => {
    const { docs } = await world();
    const us = await Promise.all(Array.from({ length: 5 }, () => docs.allocateNumber(US, "INV")));
    expect(us.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(await docs.allocateNumber(UK, "INV")).toBe(1);
    expect(await docs.allocateNumber(US, "BILL")).toBe(1);
    expect(formatNumber("INV", 42)).toBe("INV-000042");
  });
});
