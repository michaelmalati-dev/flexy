// Drafts (M2 slice 1). A draft posts nothing. Each save is a new, unchanging
// version; numbers wait for approval; every field the system fills says where
// its value came from. Approval, posting and open items arrive in slice 2.

import { parseDecimal, pow10, roundDiv, uuidv7, type Id, type LedgerSetup, type Party, type PartyRole } from "@flexy/ledger";
import {
  DOCUMENT_TYPES,
  type DocumentError, type DocumentHeader, type DocumentLine, type DocumentRecord, type DocumentResult,
  type DocumentVersion, type FieldSource, type SaveDraftRequest,
} from "./model";
import type { DocumentStore } from "./store";

export interface DocumentServiceOptions {
  now?: () => string;
}

export class DocumentService {
  private readonly now: () => string;

  constructor(private readonly store: DocumentStore, options: DocumentServiceOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Creates a draft, or saves a new version of one. */
  async saveDraft(req: SaveDraftRequest): Promise<DocumentResult> {
    const s = await this.store.setup();
    if (!s.principal(req.principalId)) return refused({ code: "PRINCIPAL_UNKNOWN", message: "Unknown principal" });
    const type = DOCUMENT_TYPES[req.kind]?.[req.direction];
    if (!type) return refused({ code: "TYPE_UNSUPPORTED", message: `There is no ${req.direction} ${req.kind.replace("_", " ")} in this release`, field: "kind" });

    let existing: DocumentRecord | undefined;
    if (req.documentId) {
      existing = await this.store.loadDocument(req.documentId);
      if (!existing) return refused({ code: "DOCUMENT_UNKNOWN", message: "No such document", field: "documentId" });
      if (existing.status !== "draft") {
        return refused({ code: "NOT_A_DRAFT", message: `This document is ${existing.status}; only drafts are edited here` });
      }
      if (existing.kind !== req.kind || existing.direction !== req.direction || existing.entityId !== req.header.entityId) {
        return refused({ code: "DOCUMENT_CHANGED_TYPE", message: "A document keeps its type, direction and entity; start a new one instead" });
      }
      if (req.expectedVersion !== existing.currentVersion) {
        return refused({ code: "VERSION_STALE", message: "Someone saved this document since you opened it; reopen it to see their changes" });
      }
    }

    const built = build(s, req);
    if (built.errors.length) return { status: "refused", errors: built.errors };

    const id = existing?.id ?? uuidv7();
    const at = this.now();
    const record: DocumentRecord = existing
      ? { ...existing, currentVersion: existing.currentVersion + 1 }
      : {
        id, kind: req.kind, direction: req.direction, entityId: req.header.entityId, status: "draft",
        currentVersion: 1, flags: { sent: false, disputed: false, onHold: false }, createdBy: req.principalId, createdAt: at,
      };
    const version: DocumentVersion = {
      documentId: id, version: record.currentVersion, header: built.header, lines: built.lines,
      subtotal: built.lines.reduce((t, l) => t + l.amount, 0n), savedBy: req.principalId, savedAt: at,
    };
    try {
      await this.store.saveVersion(record, version, existing?.currentVersion ?? null);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Stale version")) {
        return refused({ code: "VERSION_STALE", message: "Someone saved this document at the same moment; reopen it to see their changes" });
      }
      throw e;
    }
    return { status: "saved", documentId: id, version: version.version, record, current: version };
  }

  /** Draft → submitted, for approval. Posting still waits for approval (slice 2). */
  async submit(documentId: Id, version: number): Promise<DocumentResult> {
    return this.move(documentId, version, "draft", "submitted", "NOT_A_DRAFT", "Only a draft can be submitted");
  }

  /** Submitted → draft, so it can be edited again. */
  async withdraw(documentId: Id, version: number): Promise<DocumentResult> {
    return this.move(documentId, version, "submitted", "draft", "NOT_SUBMITTED", "Only a submitted document can be withdrawn");
  }

  /** Only drafts can be deleted. Nothing that posted is ever removed; its versions stay. */
  async deleteDraft(documentId: Id, version: number): Promise<DocumentResult> {
    return this.move(documentId, version, "draft", "deleted", "NOT_A_DRAFT", "Only a draft can be deleted");
  }

  private async move(
    id: Id, version: number, from: DocumentRecord["status"], to: DocumentRecord["status"],
    code: DocumentError["code"], message: string,
  ): Promise<DocumentResult> {
    const r = await this.store.loadDocument(id);
    if (!r) return refused({ code: "DOCUMENT_UNKNOWN", message: "No such document" });
    if (r.status !== from) return refused({ code, message: `${message}; this one is ${r.status}` });
    if (r.currentVersion !== version) return refused({ code: "VERSION_STALE", message: "The document changed since you opened it" });
    try {
      await this.store.setStatus(id, from, to, version);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Stale version")) return refused({ code: "VERSION_STALE", message: "The document changed since you opened it" });
      throw e;
    }
    const current = (await this.store.loadVersion(id, version))!;
    return { status: "saved", documentId: id, version, record: { ...r, status: to }, current };
  }
}

/** The display number for a sequence value, such as INV-000042. */
export function formatNumber(prefix: string, n: number): string {
  return `${prefix}-${String(n).padStart(6, "0")}`;
}

// ---------------------------------------------------------------------------
// Building a version: defaults first, then exact amounts
// ---------------------------------------------------------------------------

function build(s: LedgerSetup, req: SaveDraftRequest): { header: DocumentHeader; lines: DocumentLine[]; errors: DocumentError[] } {
  const errors: DocumentError[] = [];
  const fail = (e: DocumentError) => errors.push(e);
  const h = req.header;
  const entity = s.entity(h.entityId);
  if (!entity) fail({ code: "ENTITY_UNKNOWN", message: "Unknown entity", field: "entityId" });
  if (!isDate(h.documentDate)) fail({ code: "DATE_INVALID", message: "The document date is a calendar date, such as 2026-12-03", field: "documentDate" });
  if (h.dueDate !== undefined && !isDate(h.dueDate)) fail({ code: "DATE_INVALID", message: "The due date is a calendar date", field: "dueDate" });

  // The party, and the role this direction needs.
  let party: Party | undefined;
  let role: PartyRole | undefined;
  if (h.partyId) {
    party = s.party(h.partyId);
    if (!party) fail({ code: "PARTY_UNKNOWN", message: "Unknown customer or supplier", field: "partyId" });
    else if (party.archived) fail({ code: "PARTY_ARCHIVED", message: `${party.name} is archived and can't be chosen on a new document`, field: "partyId" });
    else {
      const wanted = req.direction === "sales" ? ["customer"] : req.kind === "expense_claim" ? ["employee"] : ["supplier"];
      role = party.roles.find((r) => wanted.includes(r.role));
      if (!role) fail({ code: "PARTY_ROLE_MISSING", message: `${party.name} isn't set up as a ${wanted[0]}`, field: "partyId" });
    }
  }

  const currency = h.currency ?? role?.currency ?? entity?.functionalCurrency ?? "";
  const scale = s.currency(currency)?.minorScale;
  if (scale === undefined) fail({ code: "CURRENCY_UNKNOWN", message: `Unknown currency ${currency}`, field: "currency" });
  const dueDate = h.dueDate ?? (role && isDate(h.documentDate) ? addDays(h.documentDate, role.termsDays) : undefined);
  const header: DocumentHeader = {
    entityId: h.entityId, partyId: h.partyId, documentDate: h.documentDate, dueDate, currency,
    taxMode: h.taxMode ?? "exclusive", reference: h.reference, memo: h.memo,
  };

  const lines = req.lines.map((input, i): DocumentLine => {
    const lineNo = i + 1;
    const lf = (code: DocumentError["code"], message: string, field: string) => fail({ code, message, line: lineNo, field });
    const sources: Record<string, FieldSource> = {};
    const pick = <T>(field: string, entered: T | undefined, ...fallbacks: [FieldSource, T | undefined][]): T | undefined => {
      if (entered !== undefined && entered !== "") { sources[field] = "entered"; return entered; }
      for (const [src, v] of fallbacks) if (v !== undefined && v !== "") { sources[field] = src; return v; }
      return undefined;
    };

    const item = input.itemId ? s.item(input.itemId) : undefined;
    if (input.itemId && !item) lf("ITEM_UNKNOWN", "Unknown item", "itemId");
    if (item?.archived) lf("ITEM_ARCHIVED", `Item ${item.code} is archived`, "itemId");
    const sales = req.direction === "sales";

    const accountId = pick("accountId", input.accountId,
      ["item", sales ? item?.incomeAccountId : item?.expenseAccountId], ["party", role?.defaultAccountId]);
    const description = pick("description", input.description, ["item", item?.name]) ?? "";
    const unitPrice = pick("unitPrice", input.unitPrice, ["item", sales ? item?.salePrice : item?.purchasePrice]) ?? "0";
    const taxCode = pick("taxCode", input.taxCode, ["item", sales ? item?.salesTaxCode : item?.purchaseTaxCode], ["party", role?.defaultTaxCode]);
    const quantity = input.quantity && input.quantity !== "" ? input.quantity : "1";
    const dimensions: Record<Id, Id> = { ...(input.dimensions ?? {}) };
    for (const d of Object.keys(dimensions)) sources[`dimensions.${d}`] = "entered";
    for (const [d, v] of Object.entries(role?.defaultDimensions ?? {})) {
      if (!(d in dimensions)) { dimensions[d] = v; sources[`dimensions.${d}`] = "party"; }
    }

    if (accountId) {
      const a = s.account(accountId);
      if (!a) lf("ACCOUNT_UNKNOWN", "Unknown account", "accountId");
      else if (a.controlSubledger) lf("CONTROL_ACCOUNT", `Account ${a.code} is a control account; the document posts to it for you`, "accountId");
    }
    if (taxCode && !s.taxCodeExists(taxCode)) lf("TAX_CODE_UNKNOWN", `Unknown tax code ${taxCode}`, "taxCode");
    for (const [d, v] of Object.entries(dimensions)) {
      const value = s.dimensionValue(v);
      if (!value || value.dimensionId !== d) lf("DIMENSION_VALUE_UNKNOWN", "Unknown dimension value", `dimensions.${d}`);
    }

    let amount = 0n;
    try {
      const q = parseDecimal(quantity);
      const p = parseDecimal(unitPrice);
      if (p.digits < 0n) lf("NUMBER_INVALID", "A unit price can't be negative; use a credit note", "unitPrice");
      if (scale !== undefined) amount = roundDiv(q.digits * p.digits * pow10(scale), pow10(q.scale + p.scale));
    } catch {
      lf("NUMBER_INVALID", "Quantity and unit price are numbers, such as 3 or 125.00", "quantity");
    }
    return {
      lineNo, itemId: input.itemId, accountId, description, quantity, unitPrice, amount, taxCode, dimensions, sources,
    };
  });

  return { header, lines, errors };
}

function refused(e: DocumentError): DocumentResult {
  return { status: "refused", errors: [e] };
}

function isDate(d: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
