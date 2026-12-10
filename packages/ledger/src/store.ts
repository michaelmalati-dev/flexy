import type { BankDetailsRequest, PartyBankDetails } from "./bank-details";
import type {
  Account, AuditEntry, Book, DocumentState, ItemBalance, ItemDueDate, OpenItem, Settlement, TaxAuthority, TaxCode, TaxEntry, TaxRegistration, TaxReturn, BookLayer, Currency, Dimension, DimensionValue, Entity, FiscalCalendar, FiscalPeriod, Id, IsoDate,
  Item, MileageRate, Organization, Party, PeriodStatus, PostedJournal, PostingRecord, Principal, Proposal, Rate, ReopenRequest, RevaluationJob, RevaluationRun, RevaluationScope, SetupChange,
} from "./model";

/**
 * What the engine reads. The engine never queries a database itself; a store
 * adapter (in-memory for tests, Postgres in packages/db) implements this.
 */
export interface LedgerSetup {
  organization(): Organization;
  currency(code: string): Currency | undefined;
  principal(id: Id): Principal | undefined;
  principals(): readonly Principal[];
  entity(id: Id): Entity | undefined;
  entities(): readonly Entity[];
  calendar(id: Id): FiscalCalendar | undefined;
  layer(id: Id): BookLayer | undefined;
  baseLayerId(): Id;
  layers(): readonly BookLayer[];
  book(id: Id): Book | undefined;
  books(): readonly Book[];
  account(id: Id): Account | undefined;
  /** Every account of the chart. */
  allAccounts(): readonly Account[];
  accountHasChildren(id: Id): boolean;
  dimension(id: Id): Dimension | undefined;
  dimensions(): readonly Dimension[];
  dimensionValue(id: Id): DimensionValue | undefined;
  periods(calendarId: Id): readonly FiscalPeriod[];
  period(id: Id): FiscalPeriod | undefined;
  periodStatus(entityId: Id, periodId: Id, module: string, layerId: Id): PeriodStatus;
  /** Who holds the lock on a closed period (CLS-1, CLS-2). */
  periodLockHolder(entityId: Id, periodId: Id, module: string, layerId: Id): Id | undefined;
  /**
   * Counts the changes to a period's status or lock holder; 0 before the
   * first. A reopen request made at one epoch is stale at any other (CLS-2).
   */
  periodLockEpoch(entityId: Id, periodId: Id, module: string, layerId: Id): number;
  reopenRequest(id: Id): ReopenRequest | undefined;
  party(id: Id): Party | undefined;
  parties(): readonly Party[];
  item(id: Id): Item | undefined;
  items(): readonly Item[];
  /** The latest rate on or before the date. */
  rate(from: string, to: string, date: IsoDate): Rate | undefined;
  /** Every mileage rate revision recorded for an entity, oldest first (DOC-15); `standingMileageRates` picks those that stand. */
  mileageRates(entityId: Id): readonly MileageRate[];
  /** Every rate from one currency to another, of every type and date. */
  ratesBetween(from: string, to: string): readonly Rate[];
  taxCodeExists(code: string): boolean;
  /** A tax code with its components and dated rates. */
  taxCode(code: string): TaxCode | undefined;
  /** Every tax code. */
  allTaxCodes(): readonly TaxCode[];
  /** A tax authority by its code (LED-15). */
  taxAuthority(code: string): TaxAuthority | undefined;
  /** Every tax authority, by code. */
  taxAuthorities(): readonly TaxAuthority[];
  /** A tax registration by its ID (LED-15). */
  taxRegistration(id: Id): TaxRegistration | undefined;
  /** An entity's tax registrations, or every entity's, by authority and start. */
  taxRegistrations(entityId?: Id): readonly TaxRegistration[];
  /** The account that holds or ever held this code (LED-13); codes are never reused. */
  codeOwner(code: string): Id | undefined;
  /** Every module status recorded for one entity, period and layer. */
  periodStatuses(entityId: Id, periodId: Id, layerId: Id): readonly { module: string; status: PeriodStatus }[];
  /** A party's payment details: its versions and its change requests, oldest first (CTL-7). */
  bankDetails(partyId: Id): PartyBankDetails;
  bankDetailsRequest(id: Id): BankDetailsRequest | undefined;
}

/**
 * One balance-cache row: period activity only, never an opening balance
 * (LED-14). A unit's quantities at different scales are kept in different
 * rows, so each row's quantity is an exact total at its own scale; add rows of
 * one unit only after bringing them to one scale. Lines with no quantity are
 * at scale 0.
 */
export interface BalanceRow {
  entityId: Id;
  layerId: Id;
  accountId: Id;
  dimensionSetId: string;
  txCurrency: string;
  unit: string;
  quantityScale: number;
  periodId: Id;
  txDebit: bigint;
  txCredit: bigint;
  functionalDebit: bigint;
  functionalCredit: bigint;
  reportingDebit: bigint;
  reportingCredit: bigint;
  quantity: bigint;
  lineCount: number;
}

/**
 * What a revaluation run reads (LED-9), as of the period end, in the base
 * book layer. Lines and settlements dated later are left out, and so are the
 * journals of the job's own runs for the same entity and period (and their
 * reversals, which carry the same source), so a run reads the same however
 * far an earlier run of the period got.
 *
 * For open items: the items on its accounts, in a currency other than the
 * entity's, with something still open in their own currency, and what names
 * each. For balances: each account's lines in a currency other than the
 * entity's, with anything left in either currency.
 */
export interface RevaluationRead {
  /** The entity's last journal sequence number in the same snapshot. */
  readThrough: number;
  items: readonly OpenItem[];
  /** Per item and dimension set: the lines' totals, and whether any of them moved the item's own currency. */
  lines: readonly { itemId: Id; dimensions: Readonly<Record<Id, Id>>; tx: bigint; functional: bigint; moves: boolean }[];
  /** Per item: what its settlements took off it (debit side) or put on it (credit side), net. */
  settlements: readonly { itemId: Id; tx: bigint; functional: bigint }[];
  /** Per account, transaction currency and dimension set: the lines' totals, and whether any moved the currency. */
  balances: readonly { accountId: Id; currency: string; dimensions: Readonly<Record<Id, Id>>; tx: bigint; functional: bigint; moves: boolean }[];
}

export interface ChainHead {
  sequenceNo: number;
  hash: string;
}

/** An entity's journal chain head as stored (entity_chain): its last sequence number and hash. */
export interface EntityChainHead extends ChainHead {
  entityId: Id;
}

/** An audit chain's head as stored (audit_chain). No scope is the organization's chain. */
export interface AuditChainHead extends ChainHead {
  scopeEntityId?: Id | undefined;
}

/** What a commit will touch, so a database store can lock and prefetch it. */
/**
 * The tax entries a return being filed is built from (#63): its entity's
 * entries dated on or before the return's end, for one of its authorities or
 * for none (zero-rated, exempt), and not waiting for a payment. Entries are
 * only ever added, so the same count means the same entries. No other entry
 * can join the return or change its figures: a later one is in a later
 * period, another authority's is on another return, and tax not yet due joins
 * through the entry its payment writes.
 */
export interface TaxEntryScope {
  entityId: Id;
  to: IsoDate;
  authorities: readonly string[];
}

/** A scope as a map key: the same entity, end and set of authorities give the same key. */
export function taxEntryScopeKey(scope: TaxEntryScope): string {
  return JSON.stringify([scope.entityId, scope.to, [...new Set(scope.authorities)].sort()]);
}

/** Whether a tax entry is in a return's scope (`TaxEntryScope`). */
export function inTaxEntryScope(e: Pick<TaxEntry, "entityId" | "taxDate" | "authority" | "notYetDue">, scope: TaxEntryScope): boolean {
  return e.entityId === scope.entityId && e.taxDate <= scope.to && !e.notYetDue && (e.authority === undefined || scope.authorities.includes(e.authority));
}

export interface CommitPlan {
  /** Entity chains to lock, taken in ID order. */
  entityIds: readonly Id[];
  /** Request keys the commit checks or inserts. */
  keys: readonly { keyScope: string; key: string }[];
  /** Journals the commit reads, such as the targets of reversals. */
  journalIds: readonly Id[];
  /** "exclusive" for changes to the chart, dimensions and other organization setup. Default "shared". */
  orgLock?: "shared" | "exclusive" | undefined;
  /** Audit chains the commit appends to; null = the organization's chain. */
  auditScopes?: readonly (Id | null)[] | undefined;
  /** A command's key, loaded under the locks for replay. */
  commandKey?: { keyScope: string; key: string } | undefined;
  /** Targets whose audit entries the commit reads under the locks (auditOf), such as a party's for who recorded its numbers. */
  auditTargets?: readonly { targetType: string; targetId: Id }[] | undefined;
  /** Documents the commit moves, locked for the commit (invariant 12). */
  documentIds?: readonly Id[] | undefined;
  /** Open items the commit's lines name. */
  openItemIds?: readonly Id[] | undefined;
  /** Tax entries and returns the commit files or pays, loaded under the locks. */
  taxEntryIds?: readonly Id[] | undefined;
  taxReturnIds?: readonly Id[] | undefined;
  /** The tax entries the commit counts under the locks: those a return being filed is built from. */
  taxEntryScopes?: readonly TaxEntryScope[] | undefined;
  /** Settlements the commit adds or releases, loaded under the locks. */
  settlementIds?: readonly Id[] | undefined;
  /**
   * Items of the commit's deposit settlements that post a difference: the
   * commit reads their document's accounts (documentAccounts), the journal
   * that opened them (openingJournal), and the items that journal names.
   */
  depositItemIds?: readonly Id[] | undefined;
  /** Number sequences the commit may draw from, per locked document's entity. */
  numberKeys?: readonly string[] | undefined;
  /**
   * A revaluation run the commit starts or posts for (LED-9). Under the
   * locks the store loads the job's runs for the entity and period (the
   * named run in full), which of their journals still stand, and what the
   * run reads as of the period end.
   */
  revaluation?: RevaluationScope | undefined;
}

/**
 * Reads and writes inside one commit. Reads are synchronous: the store has
 * locked and loaded everything in the plan before the work runs, and setup
 * reads come from a snapshot taken under the locks. Writes are append-only.
 */
export interface CommitTx extends LedgerSetup {
  findPosting(keyScope: string, key: string): PostingRecord | undefined;
  findProposalByKey(keyScope: string, key: string): Proposal | undefined;
  chainHead(entityId: Id): ChainHead;
  isReversed(journalId: Id): boolean;
  journal(id: Id): PostedJournal | undefined;
  insertPosting(record: PostingRecord): void;
  appendJournal(journal: PostedJournal): void;
  storeText(digest: string, salt: string, body: string): void;
  saveProposal(proposal: Proposal): void;
  findCommand(keyScope: string, key: string): AuditEntry | undefined;
  auditHead(scopeEntityId: Id | undefined): ChainHead;
  appendAudit(entry: AuditEntry): void;
  /** The audit entries about a target, oldest first, as committed: answered for the plan's auditTargets. */
  auditOf(targetType: string, targetId: Id): readonly AuditEntry[];
  applySetup(change: SetupChange): void;
  documentState(id: Id): DocumentState | undefined;
  setDocumentState(state: DocumentState): void;
  /** Writes a document version row in this commit (see DocumentEvent.version). */
  saveDocumentVersion(documentId: Id, version: number, payload: unknown): void;
  /** The next number in a gapless sequence per entity and key, inside this commit. */
  allocateNumber(entityId: Id, key: string): number;
  openItem(id: Id): OpenItem | undefined;
  addOpenItem(item: OpenItem): void;
  /** Records a new due date for an item, as history. The item then reads with this date. */
  setItemDueDate(change: ItemDueDate): void;
  /** What is open on an item as committed: its lines less its settlements. */
  itemBalance(id: Id): ItemBalance;
  /**
   * The transaction amount of the first line with an amount that named the
   * item, as committed: its opening, whose sign is the item's side. Lines
   * with no transaction amount are skipped, so an item opened at zero takes
   * its side from the first line that moves it. 0n if no such line exists yet.
   */
  itemOpening(id: Id): bigint;
  settlement(id: Id): Settlement | undefined;
  /** Whether a release already names this settlement. */
  isReleased(settlementId: Id): boolean;
  /**
   * The committed settlements that own a journal as their currency-difference
   * or tax journal. Answered for every journal the commit reverses, and for
   * the journal that one reverses in turn.
   */
  settlementsOwning(journalId: Id): readonly Settlement[];
  /**
   * The accounts on the lines of the current journals of the document that
   * opened an item, as committed. Empty when the item has no document.
   * Answered for the plan's depositItemIds.
   */
  documentAccounts(itemId: Id): readonly Id[];
  /**
   * The journal whose line first named an item, as committed. Answered for
   * the plan's depositItemIds; openItem and itemOpening then also answer for
   * every item that journal names.
   */
  openingJournal(itemId: Id): PostedJournal | undefined;
  addSettlement(settlement: Settlement): void;
  addTaxEntry(entry: TaxEntry): void;
  /** The return an entry was filed in, if any. */
  filedIn(entryId: Id): Id | undefined;
  /** The authorities an entry was reported to by filed returns without being filed (zero-rated, exempt). */
  reportedTo(entryId: Id): ReadonlySet<string>;
  taxEntryExists(entryId: Id): boolean;
  /** A stored tax entry. Answers for entries named in the plan. */
  taxEntry(entryId: Id): TaxEntry | undefined;
  /** The entity a tax entry belongs to, if it exists. */
  taxEntryEntity(entryId: Id): Id | undefined;
  /** How many tax entries are in a return's scope, counting this commit's. Answers for scopes named in the plan. */
  taxEntryCount(scope: TaxEntryScope): number;
  taxReturn(id: Id): TaxReturn | undefined;
  /** The filed return that carried this return's credit, if any. Answers for returns named in the plan. */
  carriedInto(returnId: Id): Id | undefined;
  /** Files a return. Each reported entry is recorded for the authorities the return reports it to: all of its own unless it lists fewer. */
  addTaxReturn(r: TaxReturn): void;
  markTaxReturnPaid(id: Id, postingId: Id): void;
  /** The plan's revaluation scope: every run of its job, entity and period, oldest first, without positions. */
  revaluationRuns(): readonly { id: Id; runNumber: number }[];
  /** The plan's revaluation run, with its positions, or one this commit added. */
  revaluationRun(id: Id): RevaluationRun | undefined;
  /** The plan's revaluation scope: journals of its runs (type revaluation) that no journal reverses. */
  standingRevaluationJournals(): readonly { journalId: Id; runId: Id }[];
  /** The plan's revaluation scope, read as committed (see RevaluationRead). */
  revaluationRead(): RevaluationRead;
  /**
   * For a balances run's scope: the latest run of the job for the entity in
   * each other period, with that period's end, and how many of its parts
   * have posted. Balances carry forward, so their runs go in period order
   * (LED-9). Empty for the open-items job, whose periods stand alone.
   */
  revaluationRunsElsewhere(): readonly { periodId: Id; periodEnd: IsoDate; runNumber: number; parts: number; postedParts: number }[];
  addRevaluationRun(run: RevaluationRun): void;
}

export interface LedgerStore {
  /** A consistent snapshot of the organization's setup. */
  setup(): Promise<LedgerSetup>;
  loadPosting(keyScope: string, key: string): Promise<PostingRecord | undefined>;
  /** A waiting or posted proposal for this key. */
  loadProposalByKey(keyScope: string, key: string): Promise<Proposal | undefined>;
  loadProposal(id: Id): Promise<Proposal | undefined>;
  loadJournal(id: Id): Promise<PostedJournal | undefined>;
  loadIsReversed(journalId: Id): Promise<boolean>;
  /** A document's stored tax entries. Stored entries are never changed or removed, so what one read finds still holds at commit. */
  loadTaxEntriesFor(documentId: Id): Promise<TaxEntry[]>;
  loadCommand(keyScope: string, key: string): Promise<AuditEntry | undefined>;
  /** A job's revaluation runs for an entity and period, oldest first. */
  loadRevaluationRuns(job: RevaluationJob, entityId: Id, periodId: Id): Promise<RevaluationRun[]>;
  loadRevaluationRun(id: Id): Promise<RevaluationRun | undefined>;
  /** What a revaluation run reads, in one snapshot (RevaluationRead). `runId` isn't used. */
  loadRevaluationRead(scope: RevaluationScope): Promise<RevaluationRead>;
  /**
   * The journals of a job's runs for an entity and period (type revaluation)
   * that no journal reverses, in the order they posted: what a new run's
   * start reverses (LED-9). The commit checks it again under the locks.
   */
  loadStandingRevaluationJournals(job: RevaluationJob, entityId: Id, periodId: Id): Promise<PostedJournal[]>;
  /**
   * Balances in a currency other than the entity's on the date, per account,
   * book layer and currency, for these accounts: what a revaluation run
   * reports it left alone (LED-9). Balances at nil in both currencies are left out.
   */
  loadForeignBalances(entityId: Id, accountIds: readonly Id[], asOf: IsoDate): Promise<{ accountId: Id; layerId: Id; currency: string; tx: bigint; functional: bigint }[]>;
  /**
   * Runs `work` as one transaction: the organization lock in shared mode,
   * then every entity chain in the plan, held to the end (LED-14). If `work`
   * throws, nothing it wrote is kept.
   *
   * One request key names one outcome across postings and proposals
   * (LED-12): the store holds every key in the plan for the whole commit, so
   * two commits with the same key run one after the other and the second
   * sees what the first stored.
   *
   * A duplicate throws an Error whose message starts with "Unique violation: "
   * and then says what was duplicated, in these words, so the engine can
   * refuse by name: "request key", "journal already reversed", "settlement
   * already released", "settlement", "tax entry already filed", "tax entry
   * already reported", "tax entry", "tax return", "return already paid",
   * "document version", "open item", "command key", "revaluation run". These words are the
   * whole contract. A violation of anything else (a chain sequence number,
   * a journal hash, a document number) means the store's own promises were
   * broken, not that the caller sent a duplicate: the store throws that
   * error as it is, and the engine doesn't turn it into a refusal.
   *
   * A line above the amount cap throws an Error whose message starts with
   * "Amount out of range" (LED-9). A balance-cache total that would leave
   * the signed 64-bit range throws one that starts with "Balance out of
   * range" (LED-14). That range binds each total the commit leaves, and each
   * row's sum of the commit's own lines, which Postgres sends as one bigint.
   * Nothing else is reported as out of range.
   */
  commit<T>(plan: CommitPlan, work: (tx: CommitTx) => T): Promise<T>;
}
