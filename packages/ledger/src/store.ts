import type {
  Account, Book, BookLayer, Currency, Dimension, DimensionValue, Entity, FiscalPeriod, Id, IsoDate,
  Organization, PeriodStatus, PostedJournal, PostingRecord, Principal, Proposal, Rate,
} from "./model";

/**
 * What the engine reads. The engine never queries a database itself; a store
 * adapter (in-memory for tests, Postgres in packages/db) implements this.
 */
export interface LedgerSetup {
  organization(): Organization;
  currency(code: string): Currency | undefined;
  principal(id: Id): Principal | undefined;
  entity(id: Id): Entity | undefined;
  layer(id: Id): BookLayer | undefined;
  baseLayerId(): Id;
  book(id: Id): Book | undefined;
  account(id: Id): Account | undefined;
  accountHasChildren(id: Id): boolean;
  dimension(id: Id): Dimension | undefined;
  dimensions(): readonly Dimension[];
  dimensionValue(id: Id): DimensionValue | undefined;
  periods(calendarId: Id): readonly FiscalPeriod[];
  period(id: Id): FiscalPeriod | undefined;
  periodStatus(entityId: Id, periodId: Id, module: string, layerId: Id): PeriodStatus;
  /** The latest rate on or before the date. */
  rate(from: string, to: string, date: IsoDate): Rate | undefined;
  taxCodeExists(code: string): boolean;
}

/** One balance-cache row: period activity only, never an opening balance (LED-14). */
export interface BalanceRow {
  entityId: Id;
  layerId: Id;
  accountId: Id;
  dimensionSetId: string;
  txCurrency: string;
  unit: string;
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

export interface ChainHead {
  sequenceNo: number;
  hash: string;
}

/** Writes allowed inside one commit. Everything here is append-only. */
export interface CommitTx extends LedgerSetup {
  findPosting(keyScope: string, key: string): PostingRecord | undefined;
  chainHead(entityId: Id): ChainHead;
  isReversed(journalId: Id): boolean;
  journal(id: Id): PostedJournal | undefined;
  insertPosting(record: PostingRecord): void;
  appendJournal(journal: PostedJournal): void;
  storeText(digest: string, salt: string, body: string): void;
  saveProposal(proposal: Proposal): void;
}

export interface LedgerStore extends LedgerSetup {
  findPosting(keyScope: string, key: string): PostingRecord | undefined;
  findProposalByKey(keyScope: string, key: string): Proposal | undefined;
  proposal(id: Id): Proposal | undefined;
  journal(id: Id): PostedJournal | undefined;
  isReversed(journalId: Id): boolean;
  /**
   * Runs `work` as one transaction: the organization lock in shared mode,
   * then every entity chain it touches, held to the end (LED-14). If `work`
   * throws, nothing it wrote is kept.
   */
  commit<T>(entityIds: readonly Id[], work: (tx: CommitTx) => T): Promise<T>;
}
