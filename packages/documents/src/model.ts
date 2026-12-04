// One document model (DOC-3): every document is a header, lines and a status.
// A kind and a direction say which document it is. Spec: "One document model"
// in claude/gl-erp-documents-payments-design.md.

import type { Id, IsoDate, MileageUnit, PostalAddress } from "@flexy/ledger";
import type { AddressInputs } from "./addresses";
import type { AiSuggestion, FieldSuggestion, LineOrigin } from "./field-sources";
import type { CapturedFrom } from "./capture-checks";

export type DocumentKind = "invoice" | "credit_note" | "quote" | "order" | "expense_claim" | "cash" | "transfer";
/** Sales goes out to a customer; purchase comes in from a supplier or employee. */
export type Direction = "sales" | "purchase";

/**
 * The kinds this slice supports, by direction. Sales orders are left out on
 * purpose: "core documents (sales orders)" is still an open decision.
 */
export const DOCUMENT_TYPES: Readonly<Record<DocumentKind, Partial<Record<Direction, { label: string; prefix: string }>>>> = {
  invoice: { sales: { label: "Sales invoice", prefix: "INV" }, purchase: { label: "Bill", prefix: "BILL" } },
  credit_note: { sales: { label: "Credit note", prefix: "CN" }, purchase: { label: "Supplier credit", prefix: "SC" } },
  quote: { sales: { label: "Quote", prefix: "QU" } },
  order: { purchase: { label: "Purchase order", prefix: "PO" } },
  expense_claim: { purchase: { label: "Expense claim", prefix: "EXP" } },
  // Money that moves straight through the bank, with no invoice to pay (DOC-13, BNK-4).
  cash: { sales: { label: "Receive money", prefix: "RCV" }, purchase: { label: "Spend money", prefix: "SPD" } },
  transfer: { purchase: { label: "Transfer", prefix: "TRF" } },
};

/**
 * Where a filled-in field's value came from, shown beside the field, in the
 * design's order: entered, the item, the party, the account's or the person's
 * defaults, this party's history, an AI suggestion (DIM-5). A mileage line's
 * unit price is its mileage rate. Bank rules and templates count as entered;
 * the line's suggestion record names them (field-sources.ts).
 */
export type FieldSource = "entered" | "item" | "party" | "mileage_rate" | "account" | "user" | "history" | "ai" | "capture";

export interface DocumentHeader {
  entityId: Id;
  partyId?: Id | undefined;
  documentDate: IsoDate;
  dueDate?: IsoDate | undefined;
  currency: string;
  /** Prices exclude tax, include it, or carry none (LED-16). Tax itself is computed at approval. */
  taxMode: "exclusive" | "inclusive" | "none";
  reference?: string | undefined;
  memo?: string | undefined;
  /** Spend and receive money: the bank account the money moves through. A transfer: the account it leaves. */
  bankAccountId?: Id | undefined;
  /** A transfer: the account it arrives in, how much leaves, and how much arrives when the currencies differ. */
  toBankAccountId?: Id | undefined;
  amount?: string | undefined;
  toAmount?: string | undefined;
  /**
   * The addresses the document carries, as copies (DOC-25): a later change to
   * the party never changes a saved version. On a sales document, bill-to and
   * ship-to are the customer's. On a purchase document they are ours, and the
   * supplier's own address is supplierAddress. Null means deliberately none;
   * absent means never set. The ship-to will drive destination sales-tax
   * sourcing once tax jurisdictions exist.
   */
  billTo?: PostalAddress | null | undefined;
  shipTo?: PostalAddress | null | undefined;
  supplierAddress?: PostalAddress | null | undefined;
  /** The customer's shipping address the ship-to was copied from, when one was chosen. The copy is what counts. */
  shipToAddressId?: Id | undefined;
  /** Where each filled header field came from, as lines record theirs: addresses, and what a capture read. */
  sources?: Readonly<Record<string, FieldSource>> | undefined;
  /** What a captured bill's header fields were read as, judged at approval like a line's (BNK-5, AI-1). */
  suggestions?: Readonly<Record<string, FieldSuggestion>> | undefined;
  /** What a captured bill was made from, and the checks a person cleared (BNK-5). Set by the capture service only. */
  capture?: CapturedFrom | undefined;
}

export interface DocumentLine {
  lineNo: number;
  itemId?: Id | undefined;
  accountId?: Id | undefined;
  description: string;
  /** Exact decimals, such as "3" or "2.5". */
  quantity: string;
  /** Exact decimal in the document currency, such as "125.00" or "0.125". */
  unitPrice: string;
  /** quantity × unit price, rounded half away from zero to the currency's minor unit. Never typed. */
  amount: bigint;
  taxCode?: string | undefined;
  dimensions: Readonly<Record<Id, Id>>;
  /** The source of every field the system filled (design: "Each field remembers its source"). */
  sources: Readonly<Record<string, FieldSource>>;
  /** An expense claim line's receipt: a reference to its attachment, kept with the version. The file is stored elsewhere (DOC-15). */
  receipt?: string | undefined;
  /**
   * An expense claim's mileage line (DOC-15). The distance is the quantity,
   * in this unit; the unit price is the entity's mileage rate in force on the
   * trip date when the line was priced, which the claim keeps once approved.
   */
  mileage?: { unit: MileageUnit; tripDate: IsoDate } | undefined;
  /** Stays with the line from version to version, so a field's suggestion follows its line (field-sources.ts). */
  lineId?: Id | undefined;
  /**
   * What the system suggested for each field it filled, with the rule, template
   * or model version behind it: kept until approval, where it counts as kept or
   * changed (AI-1). Absent when nothing was suggested.
   */
  suggestions?: Readonly<Record<string, FieldSuggestion>> | undefined;
}

/** The full document as saved. A version never changes. */
export interface DocumentVersion {
  documentId: Id;
  version: number;
  header: DocumentHeader;
  lines: readonly DocumentLine[];
  /** Worked out from the lines and never typed. Tax totals arrive with approval. */
  subtotal: bigint;
  savedBy: Id;
  savedAt: string;
}

/** Approval status. Paid is worked out from open items; sent, disputed and on hold are flags (DOC-3). */
export type DocumentStatus = "draft" | "submitted" | "approved" | "voided" | "deleted";

export interface DocumentRecord {
  id: Id;
  kind: DocumentKind;
  direction: Direction;
  entityId: Id;
  status: DocumentStatus;
  /** Issued at approval, gapless per entity and type. A draft has none. */
  number?: string | undefined;
  currentVersion: number;
  /** The journals of the current posting, which unapprove or void reverses. */
  journalIds: readonly Id[];
  /** How many posting events the document has had; part of each posting's request key. */
  eventCount: number;
  /**
   * `onHold` holds payment: a captured bill whose bank details differ from its
   * supplier's record (BNK-5). `holdReleased` says who released it and why.
   */
  flags: { sent: boolean; disputed: boolean; onHold: boolean; holdReleased?: { by: Id; at: string; reason: string } | undefined };
  createdBy: Id;
  createdAt: string;
}

// ---------------------------------------------------------------------------

export interface DraftLineInput {
  itemId?: Id | undefined;
  accountId?: Id | undefined;
  description?: string | undefined;
  quantity?: string | undefined;
  unitPrice?: string | undefined;
  taxCode?: string | undefined;
  dimensions?: Readonly<Record<Id, Id>> | undefined;
  /** An expense claim line's receipt: a reference to its attachment. Blank is none. */
  receipt?: string | undefined;
  /**
   * Makes an expense claim line a mileage line: the quantity is the distance,
   * in mi or km, and the unit price comes from the entity's mileage rates on
   * the trip date, so it isn't typed.
   */
  mileage?: { unit: MileageUnit; tripDate: IsoDate } | undefined;
  /** The line's ID from the version the editor started from, so its suggestions follow it. Left out, lines match by position. */
  lineId?: Id | undefined;
  /** A new line's values came from a bank rule or a template: they count as entered, with it named. Read only on a new line. */
  origin?: LineOrigin | undefined;
  /** AI suggestions, used only for fields nothing else fills, each with its reason, source text and model version (AI-2). */
  aiSuggestions?: readonly AiSuggestion[] | undefined;
}

export interface SaveDraftRequest {
  /** Omit to create a document. */
  documentId?: Id | undefined;
  /** Required when saving over an existing document: the version the editor started from. */
  expectedVersion?: number | undefined;
  kind: DocumentKind;
  direction: Direction;
  principalId: Id;
  header: Omit<DocumentHeader, "currency" | "taxMode" | "billTo" | "shipTo" | "supplierAddress" | "shipToAddressId" | "sources" | "suggestions" | "capture">
    & { currency?: string | undefined; taxMode?: DocumentHeader["taxMode"] | undefined } & AddressInputs;
  lines: readonly DraftLineInput[];
}

export type DocumentErrorCode =
  | "PRINCIPAL_UNKNOWN" | "TYPE_UNSUPPORTED" | "ENTITY_UNKNOWN" | "PARTY_UNKNOWN" | "PARTY_ARCHIVED" | "PARTY_ROLE_MISSING"
  | "CURRENCY_UNKNOWN" | "ITEM_UNKNOWN" | "ITEM_ARCHIVED" | "ACCOUNT_UNKNOWN" | "CONTROL_ACCOUNT" | "TAX_CODE_UNKNOWN"
  | "DIMENSION_VALUE_UNKNOWN" | "NUMBER_INVALID" | "DATE_INVALID" | "DOCUMENT_UNKNOWN" | "VERSION_STALE"
  | "NOT_A_DRAFT" | "NOT_SUBMITTED" | "DOCUMENT_CHANGED_TYPE"
  | "PARTY_REQUIRED" | "ACCOUNT_REQUIRED" | "ACCOUNT_NOT_ALLOWED" | "DOCUMENT_EMPTY" | "NOT_APPROVED" | "SETTLED" | "TAX_RATE_MISSING" | "TAX_CODE_INVALID"
  | "POSTING_REFUSED" | "TOTAL_CHANGES_SIDE" | "TOTAL_WRONG_SIGN" | "AMOUNT_TOO_LARGE"
  | "ADDRESS_INVALID" | "ADDRESS_UNKNOWN" | "ADDRESS_NOT_APPLICABLE" | "COUNTRY_UNKNOWN"
  | "MILEAGE_INVALID" | "MILEAGE_RATE_MISSING" | "MILEAGE_RATE_CHANGED" | "MILEAGE_TRIP_AHEAD" | "RECEIPT_INVALID" | "CONTROL_ACCOUNT_INVALID"
  | "LINE_UNKNOWN" | "SUGGESTION_INVALID" | "CAPTURE_INVALID" | "CAPTURE_CHECK_FAILED" | "FLAGGED_ONE_AT_A_TIME" | "NOT_A_PERSON"
  | "CHECK_NOT_FAILING" | "PAYMENT_HOLD";

export interface DocumentError {
  /** A document code, or the posting engine's own code where the engine refused. */
  code: DocumentErrorCode | string;
  message: string;
  line?: number | undefined;
  field?: string | undefined;
}

export type DocumentResult =
  | { status: "saved"; documentId: Id; version: number; record: DocumentRecord; current: DocumentVersion }
  | { status: "proposed"; documentId: Id; proposalId: Id }
  | { status: "refused"; errors: DocumentError[] };

/** The settlement dial: worked out from the open item, never typed (DOC-3). */
export type SettlementState = "unpaid" | "part_paid" | "paid";
