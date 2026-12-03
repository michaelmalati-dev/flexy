// Domain types for the ledger kernel. Mirrors packages/db/migrations/0001.

export type Id = string;
/** YYYY-MM-DD, compared as strings. */
export type IsoDate = string;

export type PrincipalKind = "person" | "app" | "api_client" | "rule" | "ai_agent" | "system_job";
export type AccountType = "asset" | "liability" | "equity" | "revenue" | "expense";
export type DimensionRule = "required" | "optional" | "not_allowed";
export type PeriodStatus = "not_yet_open" | "open" | "soft_closed" | "closed";
export type JournalType =
  | "standard" | "reversal" | "opening" | "revaluation" | "translation"
  | "elimination" | "allocation" | "migration" | "repair" | "restore_marker";

export interface Organization {
  id: Id;
  name: string;
  reportingCurrency: string;
}

export interface Currency {
  code: string;
  minorScale: number;
}

export interface Principal {
  id: Id;
  kind: PrincipalKind;
  name: string;
  /** Required for AI agents (AI-6). */
  ownerPrincipalId?: Id | undefined;
  /** e.g. "soft_close" lets a person post into a soft-closed period. */
  roles: readonly string[];
}

export interface Entity {
  id: Id;
  code: string;
  name: string;
  kind: "legal" | "elimination";
  functionalCurrency: string;
  calendarId: Id;
  /** Where the engine posts conversion rounding (LED-9). */
  roundingAccountId: Id;
}

export interface BookLayer {
  id: Id;
  code: string;
  kind: "base" | "adjustment" | "translation";
}

export interface Book {
  id: Id;
  code: string;
  layerIds: readonly Id[];
}

export interface Account {
  id: Id;
  code: string;
  name: string;
  type: AccountType;
  parentId?: Id | undefined;
  controlSubledger?: string | undefined;
  fixedCurrency?: string | undefined;
  statistical: boolean;
  activeFrom: IsoDate;
  activeTo?: IsoDate | undefined;
  lockedFrom?: IsoDate | undefined;
  /** Entities allowed to post; undefined = every entity. */
  entityIds?: readonly Id[] | undefined;
  /** Keyed by dimension ID. A dimension not listed is optional (DIM-3). */
  dimensionRules: Readonly<Record<Id, DimensionRule>>;
  version: number;
}

export interface Dimension {
  id: Id;
  code: string;
  name: string;
  /** A balancing dimension sums to zero per value in every journal (ENT-4). */
  balancing: boolean;
  balancingFrom?: IsoDate | undefined;
  /** Where the engine posts the lines that balance a value. */
  dueFromAccountId?: Id | undefined;
  dueToAccountId?: Id | undefined;
}

export interface DimensionValue {
  id: Id;
  dimensionId: Id;
  code: string;
  name: string;
  activeFrom: IsoDate;
  activeTo?: IsoDate | undefined;
  acceptsPostings: boolean;
  version: number;
}

export interface FiscalPeriod {
  id: Id;
  calendarId: Id;
  fiscalYear: number;
  number: number;
  kind: "normal" | "adjustment";
  start: IsoDate;
  end: IsoDate;
}

export interface Rate {
  from: string;
  to: string;
  date: IsoDate;
  type: "spot" | "daily" | "monthly_average" | "contract" | "manual";
  /** Exact decimal string, e.g. "0.8350". */
  rate: string;
  source: string;
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export interface DraftLine {
  accountId: Id;
  /** Transaction amount in minor units. Debit positive, credit negative. */
  amount: bigint;
  /** Defaults to the entity's functional currency. */
  currency?: string | undefined;
  /** Dimension ID → value ID. */
  dimensions?: Readonly<Record<Id, Id>> | undefined;
  partyId?: Id | undefined;
  taxCode?: string | undefined;
  quantity?: { value: bigint; scale: number; unit: string } | undefined;
  description?: string | undefined;
  /** Only opening, migration and reversal journals may state these. */
  functionalAmount?: bigint | undefined;
  reportingAmount?: bigint | undefined;
}

export interface DraftJournal {
  entityId: Id;
  /** Defaults to the organization's base layer. */
  layerId?: Id | undefined;
  effectiveDate: IsoDate;
  /** Needed only to post into an adjustment period. */
  periodId?: Id | undefined;
  type?: JournalType | undefined;
  description?: string | undefined;
  reversesJournalId?: Id | undefined;
  lines: readonly DraftLine[];
}

export interface PostingRequest {
  mode: "validate" | "propose" | "post";
  key: string;
  /** "caller" keys are scoped to the principal; "natural" keys to the organization (LED-12). */
  keyScope?: "caller" | "natural" | undefined;
  principalId: Id;
  /** Post exactly a validated snapshot; refused as stale if it no longer matches. */
  token?: string | undefined;
  source: { type: string; id?: string | undefined; version?: number | undefined };
  module?: string | undefined;
  journals: readonly DraftJournal[];
  /** Set by the engine for corrections: the reversal and replacement share it. */
  correctionId?: Id | undefined;
}

// ---------------------------------------------------------------------------
// Snapshot: exactly what will post (steps 3 and 4), before IDs and hashes.
// ---------------------------------------------------------------------------

export interface SnapshotLine {
  lineNo: number;
  accountId: Id;
  dimensionSetId: string;
  dimensions: Readonly<Record<Id, Id>>;
  partyId?: Id | undefined;
  txCurrency: string;
  txScale: number;
  txAmount: bigint;
  functionalRate?: Rate | undefined;
  functionalScale: number;
  functionalAmount: bigint;
  reportingRate?: Rate | undefined;
  reportingScale: number;
  reportingAmount: bigint;
  taxCode: string;
  quantity?: bigint | undefined;
  quantityScale?: number | undefined;
  unit?: string | undefined;
  description?: string | undefined;
  engineLine?: "rounding" | "balancing" | undefined;
}

export interface SnapshotJournal {
  entityId: Id;
  layerId: Id;
  effectiveDate: IsoDate;
  periodId: Id;
  type: JournalType;
  module: string;
  functionalCurrency: string;
  reportingCurrency: string;
  reversesJournalId?: Id | undefined;
  description?: string | undefined;
  lines: SnapshotLine[];
}

export interface Snapshot {
  source: PostingRequest["source"];
  module: string;
  correctionId?: Id | undefined;
  journals: SnapshotJournal[];
  /** Versions of setup rows the snapshot relied on, rechecked at commit. */
  setupVersions: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Posted rows
// ---------------------------------------------------------------------------

export interface PostedLine extends Omit<SnapshotLine, "description"> {
  id: Id;
  descriptionDigest?: string | undefined;
}

export interface PostedJournal {
  id: Id;
  postingId: Id;
  entityId: Id;
  layerId: Id;
  sequenceNo: number;
  effectiveDate: IsoDate;
  periodId: Id;
  recordedAt: string;
  type: JournalType;
  module: string;
  source: PostingRequest["source"];
  postingGroupId?: Id | undefined;
  reversesJournalId?: Id | undefined;
  correctionId?: Id | undefined;
  postedBy: Id;
  approvedBy: readonly Id[];
  functionalCurrency: string;
  reportingCurrency: string;
  descriptionDigest?: string | undefined;
  hashVersion: 1;
  prevHash: string;
  hash: string;
  lines: readonly PostedLine[];
}

export interface PostingRecord {
  id: Id;
  keyScope: string;
  key: string;
  requestHash: string;
  principalId: Id;
  journalIds: readonly Id[];
  committedAt: string;
}

export interface Proposal {
  id: Id;
  keyScope: string;
  key: string;
  requestHash: string;
  request: PostingRequest;
  snapshotHash: string;
  proposedBy: Id;
  status: "waiting" | "posted" | "returned" | "rejected";
  approvedBy: Id[];
}

// ---------------------------------------------------------------------------
// Results and errors
// ---------------------------------------------------------------------------

export type ErrorCode =
  | "PRINCIPAL_UNKNOWN" | "IDEMPOTENCY_CONFLICT" | "SNAPSHOT_STALE"
  | "ENTITY_UNKNOWN" | "LAYER_UNKNOWN" | "JOURNAL_EMPTY"
  | "PERIOD_NOT_FOUND" | "PERIOD_CLOSED" | "PERIOD_NOT_OPEN" | "PERIOD_SOFT_CLOSED"
  | "ACCOUNT_UNKNOWN" | "ACCOUNT_INACTIVE" | "ACCOUNT_IS_PARENT" | "ACCOUNT_LOCKED"
  | "ACCOUNT_NOT_ALLOWED_FOR_ENTITY" | "CONTROL_ACCOUNT"
  | "CURRENCY_UNKNOWN" | "CURRENCY_NOT_ALLOWED" | "RATE_MISSING"
  | "DIMENSION_UNKNOWN" | "DIMENSION_VALUE_UNKNOWN" | "DIMENSION_VALUE_INACTIVE"
  | "DIMENSION_REQUIRED" | "DIMENSION_NOT_ALLOWED" | "BALANCING_ACCOUNTS_MISSING"
  | "TAX_CODE_UNKNOWN" | "STATISTICAL_NEEDS_QUANTITY" | "STATISTICAL_HAS_AMOUNT"
  | "STATED_AMOUNT_NOT_ALLOWED" | "UNBALANCED_FUNCTIONAL" | "UNBALANCED_REPORTING"
  | "UNBALANCED_TRANSACTION" | "UNBALANCED_DIMENSION" | "ROUNDING_WITH_BALANCING_DIMENSION"
  | "JOURNAL_UNKNOWN" | "JOURNAL_ALREADY_REVERSED"
  | "NOT_AUTHORIZED" | "AI_PROPOSE_ONLY" | "SELF_APPROVAL" | "PROPOSAL_NOT_WAITING";

export interface LedgerError {
  code: ErrorCode;
  message: string;
  journal?: number | undefined;
  line?: number | undefined;
  field?: string | undefined;
}

export type PostingResult =
  | { status: "valid"; snapshot: Snapshot; token: string }
  | { status: "proposed"; proposalId: Id; token: string; replay: boolean }
  | { status: "posted"; postingId: Id; journalIds: readonly Id[]; token: string; replay: boolean }
  | { status: "refused"; errors: LedgerError[] };
