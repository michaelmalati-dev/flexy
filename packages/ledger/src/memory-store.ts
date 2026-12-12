import { bankDetailsChangeProblem, type BankDetailsRequest, type BankDetailsVersion, type PartyBankDetails } from "./bank-details";
import { ZERO_HASH } from "./canonical";
import { normalizeTaxComponents } from "./commands";
import { byDateUnitCurrency } from "./mileage";
import { BALANCE_MAX, BALANCE_MIN, withinAmountCap } from "./money";
import type {
  Account, AuditEntry, Book, DocumentState, ItemBalance, ItemDueDate, OpenItem, Settlement, TaxAuthority, TaxCode, TaxEntry, TaxRegistration, TaxReturn, BookLayer, Currency, Dimension, DimensionValue, Entity, FiscalCalendar, FiscalPeriod, Id, IsoDate,
  Item, MileageRate, Organization, Party, PeriodStatus, PostedJournal, PostingRecord, Principal, Proposal, Rate, ReopenRequest, RevaluationJob, RevaluationRun, RevaluationScope, SetupChange,
} from "./model";
import { inTaxEntryScope, taxEntryScopeKey as scopeKey, type AuditChainHead, type BalanceRow, type ChainHead, type CommitPlan, type CommitTx, type EntityChainHead, type LedgerSetup, type LedgerStore, type RevaluationRead, type TaxEntryScope } from "./store";

/**
 * An in-memory store for tests and for the engine's property tests. It
 * behaves like the Postgres store: commits are all-or-nothing, journals are
 * frozen once written, and there is no update or delete path.
 */
export class InMemoryLedgerStore implements LedgerStore {
  private readonly currencies = new Map<string, Currency>();
  private readonly principalMap = new Map<Id, Principal>();
  private readonly entityMap = new Map<Id, Entity>();
  private readonly layerMap = new Map<Id, BookLayer>();
  private readonly bookMap = new Map<Id, Book>();
  private readonly accounts = new Map<Id, Account>();
  private readonly dims = new Map<Id, Dimension>();
  private readonly dimValues = new Map<Id, DimensionValue>();
  private readonly calendars = new Map<Id, FiscalCalendar>();
  private readonly periodsById = new Map<Id, FiscalPeriod>();
  private readonly statuses = new Map<string, PeriodStatus>();
  private readonly lockHolders = new Map<string, Id>();
  private readonly lockEpochs = new Map<string, number>();
  private readonly reopenRequests = new Map<Id, ReopenRequest>();
  private readonly partyMap = new Map<Id, Party>();
  /** Bank-detail change requests, in the order they were made, and each party's versions, oldest first (CTL-7). */
  private readonly bankRequests = new Map<Id, BankDetailsRequest>();
  private readonly bankVersions = new Map<Id, BankDetailsVersion[]>();
  private readonly itemMap = new Map<Id, Item>();
  private readonly rates: Rate[] = [];
  private readonly mileage: MileageRate[] = [];
  private readonly taxCodes = new Map<string, TaxCode>();
  private readonly authorities = new Map<string, TaxAuthority>();
  private readonly registrations = new Map<Id, TaxRegistration>();
  private readonly taxEntryList: TaxEntry[] = [];
  private readonly taxReturns = new Map<Id, TaxReturn>();
  private readonly filed = new Map<Id, Id>();
  /** Zero-rated and exempt entries → the authorities filed returns reported them to. */
  private readonly reported = new Map<Id, Set<string>>();
  /** Every code an account has ever had → that account (LED-13). */
  private readonly codes = new Map<string, Id>();
  private baseLayer: Id | undefined;

  private readonly postings = new Map<string, PostingRecord>();
  private readonly proposals = new Map<Id, Proposal>();
  private readonly journals = new Map<Id, PostedJournal>();
  private readonly journalOrder: Id[] = [];
  private readonly reversed = new Set<Id>();
  private readonly heads = new Map<Id, ChainHead>();
  private readonly texts = new Map<string, { salt: string; body: string }>();
  private readonly cache = new Map<string, BalanceRow>();
  private readonly dimensionSets = new Map<string, Readonly<Record<Id, Id>>>();
  private readonly docStates = new Map<Id, DocumentState>();
  private readonly settlementMap = new Map<Id, Settlement>();
  private readonly docVersions = new Map<string, unknown>();
  private readonly settlementOrder: Id[] = [];
  private readonly releasedSet = new Set<Id>();
  /** Running totals per open item: its lines less its settlements. */
  private readonly itemTotals = new Map<Id, ItemBalance>();
  private readonly itemOpenings = new Map<Id, bigint>();
  private readonly sequences = new Map<string, number>();
  private readonly openItemMap = new Map<Id, OpenItem>();
  /** Due-date changes per item, oldest first. The item itself keeps the date it was opened with. */
  private readonly dueDates = new Map<Id, ItemDueDate[]>();
  private readonly audit: AuditEntry[] = [];
  private readonly auditHeads = new Map<string, ChainHead>();
  /** Revaluation runs, in the order they started (LED-9). */
  private readonly runs: RevaluationRun[] = [];
  private commitQueue: Promise<unknown> = Promise.resolve();

  /**
   * In strict mode a commit's reads see only what its CommitPlan lists, as
   * the Postgres store's do: that store loads the plan's rows under the locks
   * and nothing else. A read of anything unlisted throws, so a plan that
   * leaves something out fails here, not first in production (LED-14).
   * Setup reads are never limited: both stores read all of setup.
   */
  private readonly strict: boolean;

  constructor(private readonly org: Organization, options: { strict?: boolean } = {}) {
    this.strict = options.strict === true;
  }

  // ---- direct setup writes, for building fixtures. Live changes go through CommandEngine. ----

  addCurrency(c: Currency): this { this.currencies.set(c.code, c); return this; }
  addPrincipal(p: Principal): this { this.principalMap.set(p.id, p); return this; }
  addEntity(e: Entity): this { this.entityMap.set(e.id, e); return this; }
  addLayer(l: BookLayer): this {
    this.layerMap.set(l.id, l);
    if (l.kind === "base" && !this.baseLayer) this.baseLayer = l.id;
    return this;
  }
  addBook(b: Book): this { this.bookMap.set(b.id, b); return this; }
  addAccount(a: Account): this {
    this.accounts.set(a.id, a);
    if (!this.codes.has(a.code)) this.codes.set(a.code, a.id);
    return this;
  }
  /** Records a historical code for an account, as loaded from account_code_history. */
  reserveCode(code: string, accountId: Id): this { this.codes.set(code, accountId); return this; }
  updateAccount(id: Id, change: Partial<Account>): this {
    const a = this.accounts.get(id);
    if (!a) throw new Error(`No account ${id}`);
    this.accounts.set(id, { ...a, ...change, version: a.version + 1 });
    return this;
  }
  addDimension(d: Dimension): this { this.dims.set(d.id, d); return this; }
  addDimensionValue(v: DimensionValue): this { this.dimValues.set(v.id, v); return this; }
  addCalendar(c: FiscalCalendar): this { this.calendars.set(c.id, c); return this; }
  addPeriods(ps: readonly FiscalPeriod[]): this { for (const p of ps) this.periodsById.set(p.id, p); return this; }
  /**
   * Without a lock epoch, the epoch rises by one if the status or the holder
   * changes. A given epoch is checked as the database checks it (migration
   * 0026): it never goes down, and it rises with any change of status or
   * holder. A row's first status may carry any epoch, as when rows are loaded.
   */
  setPeriodStatus(entityId: Id, periodId: Id, status: PeriodStatus, module = "gl", layerId?: Id, lockHolderId?: Id, lockEpoch?: number): this {
    const key = statusKey(entityId, periodId, module, layerId ?? this.baseLayerId());
    const before = this.lockEpochs.get(key) ?? 0;
    const changed = (this.statuses.get(key) ?? "not_yet_open") !== status || this.lockHolders.get(key) !== (lockHolderId || undefined);
    const problem = this.lockEpochProblem(entityId, periodId, status, module, layerId ?? this.baseLayerId(), lockHolderId, lockEpoch);
    if (problem) throw new Error(problem);
    this.lockEpochs.set(key, lockEpoch ?? (changed ? before + 1 : before));
    this.statuses.set(key, status);
    if (lockHolderId) this.lockHolders.set(key, lockHolderId);
    else this.lockHolders.delete(key);
    return this;
  }
  /** Why the database would refuse this status write for its lock epoch, in the database's words. */
  private lockEpochProblem(entityId: Id, periodId: Id, status: PeriodStatus, module: string, layerId: Id, lockHolderId: Id | undefined, lockEpoch: number | undefined): string | undefined {
    const key = statusKey(entityId, periodId, module, layerId);
    if (lockEpoch === undefined || !this.statuses.has(key)) return undefined;
    const before = this.lockEpochs.get(key) ?? 0;
    if (lockEpoch < before) return "LOCK_EPOCH: a period's lock epoch never goes down";
    const changed = this.statuses.get(key) !== status || this.lockHolders.get(key) !== (lockHolderId || undefined);
    if (changed && lockEpoch <= before) return "LOCK_EPOCH: a change of a period's status or lock holder starts a new lock epoch";
    return undefined;
  }
  addReopenRequest(r: ReopenRequest): this { this.reopenRequests.set(r.id, r); return this; }
  addParty(p: Party): this { this.partyMap.set(p.id, p); return this; }
  addBankDetailsRequest(r: BankDetailsRequest): this { this.bankRequests.set(r.id, r); return this; }
  addBankDetailsVersion(v: BankDetailsVersion): this {
    this.bankVersions.set(v.partyId, [...(this.bankVersions.get(v.partyId) ?? []), v]);
    return this;
  }
  addItem(i: Item): this { this.itemMap.set(i.id, i); return this; }
  addRate(r: Rate): this { this.rates.push(r); return this; }
  addMileageRate(r: MileageRate): this { this.mileage.push(r); return this; }
  /** Loads a tax code. Rate text is normalized here, so rows stored in an older form read like new ones (LED-9). */
  addTaxCode(code: string, setup?: Omit<TaxCode, "code" | "version"> & { version?: number }): this {
    this.taxCodes.set(code, { code, name: setup?.name ?? code, kind: setup?.kind ?? (code === "EXEMPT" ? "exempt" : "out_of_scope"), components: normalizeTaxComponents(setup?.components ?? []), version: setup?.version ?? 1 });
    return this;
  }
  /** Loads a tax authority, or replaces one with the same code (LED-15). */
  addTaxAuthority(a: TaxAuthority): this { this.authorities.set(a.code, stripUndefined(a)); return this; }
  /** Loads a tax registration, or replaces one with the same ID (LED-15). */
  addTaxRegistration(r: TaxRegistration): this { this.registrations.set(r.id, stripUndefined(r)); return this; }

  // ---- LedgerSetup ----

  organization(): Organization { return this.org; }
  currency(code: string): Currency | undefined { return this.currencies.get(code); }
  principal(id: Id): Principal | undefined { return this.principalMap.get(id); }
  principals(): readonly Principal[] { return [...this.principalMap.values()]; }
  entity(id: Id): Entity | undefined { return this.entityMap.get(id); }
  entities(): readonly Entity[] { return [...this.entityMap.values()]; }
  calendar(id: Id): FiscalCalendar | undefined {
    // Calendars built straight from periods (test fixtures) read as monthly, starting in January.
    return this.calendars.get(id)
      ?? (this.periods(id).length > 0 ? { id, name: id, kind: "monthly", startMonth: 1 } : undefined);
  }
  layer(id: Id): BookLayer | undefined { return this.layerMap.get(id); }
  layers(): readonly BookLayer[] { return [...this.layerMap.values()]; }
  baseLayerId(): Id {
    if (!this.baseLayer) throw new Error("No base layer");
    return this.baseLayer;
  }
  book(id: Id): Book | undefined { return this.bookMap.get(id); }
  books(): readonly Book[] { return [...this.bookMap.values()]; }
  account(id: Id): Account | undefined { return this.accounts.get(id); }
  allAccounts(): readonly Account[] { return [...this.accounts.values()]; }
  accountHasChildren(id: Id): boolean {
    for (const a of this.accounts.values()) if (a.parentId === id) return true;
    return false;
  }
  dimension(id: Id): Dimension | undefined { return this.dims.get(id); }
  dimensions(): readonly Dimension[] { return [...this.dims.values()]; }
  dimensionValue(id: Id): DimensionValue | undefined { return this.dimValues.get(id); }
  periods(calendarId: Id): readonly FiscalPeriod[] {
    return [...this.periodsById.values()].filter((p) => p.calendarId === calendarId);
  }
  period(id: Id): FiscalPeriod | undefined { return this.periodsById.get(id); }
  periodStatus(entityId: Id, periodId: Id, module: string, layerId: Id): PeriodStatus {
    return this.statuses.get(statusKey(entityId, periodId, module, layerId)) ?? "not_yet_open";
  }
  periodLockHolder(entityId: Id, periodId: Id, module: string, layerId: Id): Id | undefined {
    return this.lockHolders.get(statusKey(entityId, periodId, module, layerId));
  }
  periodLockEpoch(entityId: Id, periodId: Id, module: string, layerId: Id): number {
    return this.lockEpochs.get(statusKey(entityId, periodId, module, layerId)) ?? 0;
  }
  reopenRequest(id: Id): ReopenRequest | undefined { return this.reopenRequests.get(id); }
  party(id: Id): Party | undefined { return this.partyMap.get(id); }
  parties(): readonly Party[] { return [...this.partyMap.values()]; }
  bankDetails(partyId: Id): PartyBankDetails {
    return {
      versions: [...(this.bankVersions.get(partyId) ?? [])],
      requests: [...this.bankRequests.values()].filter((r) => r.partyId === partyId),
    };
  }
  bankDetailsRequest(id: Id): BankDetailsRequest | undefined { return this.bankRequests.get(id); }
  item(id: Id): Item | undefined { return this.itemMap.get(id); }
  items(): readonly Item[] { return [...this.itemMap.values()]; }
  rate(from: string, to: string, date: IsoDate): Rate | undefined {
    let best: Rate | undefined;
    for (const r of this.rates) {
      if (r.from === from && r.to === to && r.date <= date && (!best || r.date > best.date)) best = r;
    }
    return best;
  }
  /** Every revision recorded, oldest first, then by unit, currency and revision (`standingMileageRates` picks those that stand). */
  mileageRates(entityId: Id): readonly MileageRate[] {
    return this.mileage.filter((r) => r.entityId === entityId).sort(byDateUnitCurrency);
  }
  ratesBetween(from: string, to: string): readonly Rate[] { return this.rates.filter((r) => r.from === from && r.to === to); }
  taxCodeExists(code: string): boolean { return this.taxCodes.has(code); }
  allTaxCodes(): readonly TaxCode[] { return [...this.taxCodes.values()]; }
  taxCode(code: string): TaxCode | undefined { return this.taxCodes.get(code); }
  taxAuthority(code: string): TaxAuthority | undefined { return this.authorities.get(code); }
  taxAuthorities(): readonly TaxAuthority[] { return [...this.authorities.values()].sort((a, b) => compareText(a.code, b.code)); }
  taxRegistration(id: Id): TaxRegistration | undefined { return this.registrations.get(id); }
  taxRegistrations(entityId?: Id): readonly TaxRegistration[] {
    return [...this.registrations.values()].filter((r) => entityId === undefined || r.entityId === entityId)
      .sort((a, b) => compareText(a.authority, b.authority) || compareText(a.validFrom, b.validFrom) || compareText(a.id, b.id));
  }
  allTaxEntries(): readonly TaxEntry[] { return this.taxEntryList; }
  allTaxReturns(): readonly TaxReturn[] { return [...this.taxReturns.values()]; }
  filedIn(entryId: Id): Id | undefined { return this.filed.get(entryId); }
  reportedTo(entryId: Id): ReadonlySet<string> { return this.reported.get(entryId) ?? new Set(); }
  taxEntryExists(entryId: Id): boolean { return this.taxEntryList.some((e) => e.id === entryId); }
  taxReturn(id: Id): TaxReturn | undefined { return this.taxReturns.get(id); }
  codeOwner(code: string): Id | undefined { return this.codes.get(code); }
  periodStatuses(entityId: Id, periodId: Id, layerId: Id): readonly { module: string; status: PeriodStatus }[] {
    const prefix = `${entityId}|${periodId}|`;
    const out: { module: string; status: PeriodStatus }[] = [];
    for (const [k, status] of this.statuses) {
      if (!k.startsWith(prefix)) continue;
      const [, , module, layer] = k.split("|");
      if (layer === layerId) out.push({ module: module!, status });
    }
    return out;
  }

  // ---- LedgerStore (async) ----

  async setup(): Promise<LedgerSetup> { return this; }
  async loadPosting(keyScope: string, key: string) { return this.findPosting(keyScope, key); }
  async loadProposalByKey(keyScope: string, key: string) { return this.findProposalByKey(keyScope, key); }
  async loadProposal(id: Id) { return this.proposal(id); }
  async loadJournal(id: Id) { return this.journal(id); }
  async loadIsReversed(journalId: Id) { return this.isReversed(journalId); }
  async loadTaxEntriesFor(documentId: Id) { return this.taxEntryList.filter((e) => e.documentId === documentId); }
  async loadCommand(keyScope: string, key: string) { return this.findCommand(keyScope, key); }
  async loadRevaluationRuns(job: RevaluationJob, entityId: Id, periodId: Id) { return structuredClone(this.runsOf({ job, entityId, periodId })); }
  async loadRevaluationRun(id: Id) { const r = this.runs.find((x) => x.id === id); return r && structuredClone(r); }
  async loadRevaluationRead(scope: RevaluationScope) { return this.revaluationReadNow(scope); }
  async loadStandingRevaluationJournals(job: RevaluationJob, entityId: Id, periodId: Id) {
    return structuredClone(this.standingRevaluation({ job, entityId, periodId }));
  }
  async loadForeignBalances(entityId: Id, accountIds: readonly Id[], asOf: IsoDate) {
    const currency = this.entity(entityId)?.functionalCurrency;
    const wanted = new Set(accountIds);
    const sums = new Map<string, { accountId: Id; layerId: Id; currency: string; tx: bigint; functional: bigint }>();
    for (const j of this.allJournals()) {
      if (j.entityId !== entityId || j.effectiveDate > asOf) continue;
      for (const l of j.lines) {
        if (!wanted.has(l.accountId) || l.txCurrency === currency) continue;
        const key = `${l.accountId}|${j.layerId}|${l.txCurrency}`;
        const b = sums.get(key) ?? { accountId: l.accountId, layerId: j.layerId, currency: l.txCurrency, tx: 0n, functional: 0n };
        sums.set(key, { ...b, tx: b.tx + l.txAmount, functional: b.functional + l.functionalAmount });
      }
    }
    return [...sums.values()].filter((b) => b.tx !== 0n || b.functional !== 0n);
  }

  // ---- synchronous reads, for tests and the checker ----

  findPosting(keyScope: string, key: string): PostingRecord | undefined {
    return this.postings.get(`${keyScope}\u0000${key}`);
  }
  findProposalByKey(keyScope: string, key: string): Proposal | undefined {
    for (const p of this.proposals.values()) {
      if (p.keyScope === keyScope && p.key === key && (p.status === "waiting" || p.status === "posted")) return p;
    }
    return undefined;
  }
  proposal(id: Id): Proposal | undefined { return this.proposals.get(id); }
  journal(id: Id): PostedJournal | undefined { return this.journals.get(id); }
  isReversed(journalId: Id): boolean { return this.reversed.has(journalId); }
  allJournals(): readonly PostedJournal[] { return this.journalOrder.map((id) => this.journals.get(id)!); }
  chainHead(entityId: Id): ChainHead { return this.heads.get(entityId) ?? { sequenceNo: 0, hash: ZERO_HASH }; }
  /** Every entity chain's head, for the verifier (LED-2). */
  chainHeads(): readonly EntityChainHead[] { return [...this.heads].map(([entityId, h]) => ({ entityId, ...h })); }
  findCommand(keyScope: string, key: string): AuditEntry | undefined {
    return this.audit.find((a) => a.keyScope === keyScope && a.key === key);
  }
  auditHead(scopeEntityId: Id | undefined): ChainHead {
    return this.auditHeads.get(scopeEntityId ?? "") ?? { sequenceNo: 0, hash: ZERO_HASH };
  }
  allAuditEntries(): readonly AuditEntry[] { return this.audit; }
  /** Every audit chain's head, for the verifier (CTL-6). */
  auditChainHeads(): readonly AuditChainHead[] {
    return [...this.auditHeads].map(([scope, h]) => ({ scopeEntityId: scope === "" ? undefined : scope, ...h }));
  }
  documentStateOf(id: Id): DocumentState | undefined { return this.docStates.get(id); }
  /** Document versions written by a posting commit, for the in-memory document store. */
  documentVersionOf(id: Id, version: number): unknown { return this.docVersions.get(`${id}#${version}`); }
  /** For the document store's own writes (drafts), which post nothing. */
  putDocumentState(state: DocumentState): void { this.docStates.set(state.id, structuredClone(state)); }
  allocateNumberNow(entityId: Id, key: string): number {
    const k = `${entityId}|${key}`;
    const n = (this.sequences.get(k) ?? 0) + 1;
    this.sequences.set(k, n);
    return n;
  }
  openItemById(id: Id): OpenItem | undefined { const i = this.openItemMap.get(id); return i && this.withDueDate(i); }
  /** The item as opened, before any change of due date. */
  openItemAsOpened(id: Id): OpenItem | undefined { return this.openItemMap.get(id); }
  /** An item's due-date changes, oldest first. */
  dueDateChanges(itemId: Id): readonly ItemDueDate[] { return this.dueDates.get(itemId) ?? []; }
  private withDueDate(item: OpenItem): OpenItem {
    const last = this.dueDates.get(item.id)?.at(-1);
    return last ? { ...item, dueDate: last.dueDate } : item;
  }
  itemBalance(id: Id): ItemBalance { return { ...(this.itemTotals.get(id) ?? { tx: 0n, functional: 0n }) }; }
  itemOpening(id: Id): bigint { return this.itemOpenings.get(id) ?? 0n; }
  settlement(id: Id): Settlement | undefined { return this.settlementMap.get(id); }
  isReleased(id: Id): boolean { return this.releasedSet.has(id); }
  settlementsOwning(journalId: Id): readonly Settlement[] {
    return this.allSettlements().filter((x) => x.differenceJournalId === journalId || x.taxJournalId === journalId);
  }
  openingJournal(itemId: Id): PostedJournal | undefined {
    return this.allJournals().find((j) => j.lines.some((l) => l.subledgerRecordId === itemId));
  }
  documentAccounts(itemId: Id): readonly Id[] {
    const documentId = this.openItemMap.get(itemId)?.documentId;
    const journalIds = documentId ? this.docStates.get(documentId)?.journalIds ?? [] : [];
    return [...new Set(journalIds.flatMap((id) => this.journal(id)?.lines.map((l) => l.accountId) ?? []))];
  }
  allSettlements(): readonly Settlement[] { return this.settlementOrder.map((id) => this.settlementMap.get(id)!); }
  allRevaluationRuns(): readonly RevaluationRun[] { return this.runs; }

  private runsOf(scope: Pick<RevaluationScope, "job" | "entityId" | "periodId">): RevaluationRun[] {
    return this.runs.filter((r) => r.job === scope.job && r.entityId === scope.entityId && r.periodId === scope.periodId);
  }

  /** The journals of a job's runs for an entity and period (type revaluation) that no journal reverses, in the order they posted. */
  private standingRevaluation(scope: Pick<RevaluationScope, "job" | "entityId" | "periodId">): PostedJournal[] {
    const runs = new Set(this.runsOf(scope).map((r) => r.id));
    return this.allJournals().filter((j) => j.type === "revaluation" && j.entityId === scope.entityId && j.source.type === scope.job
      && j.source.id !== undefined && runs.has(j.source.id) && !this.isReversed(j.id));
  }

  /**
   * What a revaluation run reads as committed (RevaluationRead), as the
   * Postgres store reads it: items with lines on or before the date, their
   * settlements by then, and only those with something left open; or each
   * account's foreign-currency lines by then.
   */
  private revaluationReadNow(scope: RevaluationScope): RevaluationRead {
    const currency = this.entity(scope.entityId)?.functionalCurrency;
    const accounts = new Set(scope.accountIds);
    if (scope.job === "revaluation.balances") {
      const own = new Set(this.runsOf(scope).map((r) => r.id));
      const sums = new Map<string, RevaluationRead["balances"][number]>();
      for (const j of this.allJournals()) {
        // The base layer only, as for open items.
        if (j.entityId !== scope.entityId || j.effectiveDate > scope.asOf || j.layerId !== this.baseLayerId()) continue;
        if (j.source.type === scope.job && j.source.id !== undefined && own.has(j.source.id)) continue;
        for (const l of j.lines) {
          if (!accounts.has(l.accountId) || l.txCurrency === currency) continue;
          const key = `${l.accountId}|${l.txCurrency}|${l.dimensionSetId}`;
          const b = sums.get(key) ?? { accountId: l.accountId, currency: l.txCurrency, dimensions: l.dimensions, tx: 0n, functional: 0n, moves: false };
          sums.set(key, { ...b, tx: b.tx + l.txAmount, functional: b.functional + l.functionalAmount, moves: b.moves || l.txAmount !== 0n });
        }
      }
      return { readThrough: this.chainHead(scope.entityId).sequenceNo, items: [], lines: [], settlements: [], balances: [...sums.values()].filter((b) => b.tx !== 0n || b.functional !== 0n) };
    }
    const candidates = new Map(this.allOpenItems()
      .filter((i) => i.entityId === scope.entityId && accounts.has(i.controlAccountId) && i.currency !== currency).map((i) => [i.id, i]));
    // The job's own runs for the period, and their reversals, which carry the same source.
    const own = new Set(this.runsOf(scope).map((r) => r.id));
    const sums = new Map<string, { itemId: Id; dimensions: Readonly<Record<Id, Id>>; tx: bigint; functional: bigint; moves: boolean }>();
    for (const j of this.allJournals()) {
      // The base layer only: an adjustment layer's lines are reported, not revalued into the base.
      if (j.entityId !== scope.entityId || j.effectiveDate > scope.asOf || j.layerId !== this.baseLayerId()) continue;
      if (j.source.type === scope.job && j.source.id !== undefined && own.has(j.source.id)) continue;
      for (const l of j.lines) {
        if (!l.subledgerRecordId || !candidates.has(l.subledgerRecordId)) continue;
        const key = `${l.subledgerRecordId}|${l.dimensionSetId}`;
        const sum = sums.get(key) ?? { itemId: l.subledgerRecordId, dimensions: l.dimensions, tx: 0n, functional: 0n, moves: false };
        sums.set(key, { ...sum, tx: sum.tx + l.txAmount, functional: sum.functional + l.functionalAmount, moves: sum.moves || l.txAmount !== 0n });
      }
    }
    const settled = new Map<Id, { itemId: Id; tx: bigint; functional: bigint }>();
    const move = (itemId: Id, tx: bigint, functional: bigint) => {
      const b = settled.get(itemId) ?? { itemId, tx: 0n, functional: 0n };
      settled.set(itemId, { itemId, tx: b.tx + tx, functional: b.functional + functional });
    };
    // Settlements of the items those lines name.
    const named = new Set([...sums.values()].map((x) => x.itemId));
    for (const st of this.allSettlements()) {
      if (st.entityId !== scope.entityId || st.date > scope.asOf) continue;
      if (named.has(st.debitItemId)) move(st.debitItemId, -st.amount, -st.functionalAmount);
      if (named.has(st.creditItemId)) move(st.creditItemId, st.amount, st.functionalAmount);
    }
    // Only items with something open in their own currency on the date.
    const open = new Map<Id, bigint>();
    for (const x of [...sums.values(), ...settled.values()]) open.set(x.itemId, (open.get(x.itemId) ?? 0n) + x.tx);
    const kept = (id: Id) => (open.get(id) ?? 0n) !== 0n;
    return {
      readThrough: this.chainHead(scope.entityId).sequenceNo,
      items: [...candidates.values()].filter((i) => kept(i.id)),
      lines: [...sums.values()].filter((x) => kept(x.itemId)),
      settlements: [...settled.values()].filter((x) => kept(x.itemId)),
      balances: [],
    };
  }
  allOpenItems(): readonly OpenItem[] { return [...this.openItemMap.values()].map((i) => this.withDueDate(i)); }
  text(digest: string): { salt: string; body: string } | undefined { return this.texts.get(digest); }

  balanceRows(): readonly BalanceRow[] { return [...this.cache.values()]; }
  dimensionSet(id: string): Readonly<Record<Id, Id>> | undefined { return this.dimensionSets.get(id); }

  /** Test-only: simulates someone editing a row behind the engine's back. */
  tamperForTest(journalId: Id, edit: (j: PostedJournal) => PostedJournal): void {
    const j = this.journals.get(journalId);
    if (!j) throw new Error("No journal");
    this.journals.set(journalId, deepFreeze(edit(structuredClone(j))));
  }

  // ---- commit ----

  async commit<T>(plan: CommitPlan, work: (tx: CommitTx) => T): Promise<T> {
    // One commit at a time, like holding every chain lock (simplest safe model).
    const run = this.commitQueue.then(() => this.runCommit(plan, work));
    this.commitQueue = run.catch(() => undefined);
    return run;
  }

  private runCommit<T>(plan: CommitPlan, work: (tx: CommitTx) => T): T {
    const staged = {
      postings: new Map<string, PostingRecord>(),
      journals: [] as PostedJournal[],
      heads: new Map<Id, ChainHead>(),
      texts: new Map<string, { salt: string; body: string }>(),
      proposals: new Map<Id, Proposal>(),
      reversed: new Set<Id>(),
      audit: [] as AuditEntry[],
      auditHeads: new Map<string, ChainHead>(),
      setup: [] as SetupChange[],
      docStates: new Map<Id, DocumentState>(),
      sequences: new Map<string, number>(),
      openItems: new Map<Id, OpenItem>(),
      dueDates: [] as ItemDueDate[],
      settlements: [] as Settlement[],
      totals: new Map<Id, ItemBalance>(),
      openings: new Map<Id, bigint>(),
      versions: new Map<string, unknown>(),
      taxEntries: [] as TaxEntry[],
      returns: new Map<Id, TaxReturn>(),
      reported: [] as { entryId: Id; authority: string }[],
      runs: [] as RevaluationRun[],
    };
    const bump = (id: Id, tx: bigint, functional: bigint) => {
      const t = staged.totals.get(id) ?? store.itemBalance(id);
      staged.totals.set(id, { tx: t.tx + tx, functional: t.functional + functional });
    };
    const store = this;
    // Strict mode: what the plan lists, plus what this commit itself wrote.
    const listed = {
      keys: new Set(plan.keys.map((k) => `${k.keyScope}\u0000${k.key}`)),
      entities: new Set(plan.entityIds),
      journals: new Set(plan.journalIds),
      audit: new Set((plan.auditScopes ?? []).map((x) => x ?? "")),
      command: plan.commandKey ? `${plan.commandKey.keyScope}\u0000${plan.commandKey.key}` : undefined,
      auditTargets: new Set((plan.auditTargets ?? []).map((t) => `${t.targetType}\u0000${t.targetId}`)),
      documents: new Set(plan.documentIds ?? []),
      numberKeys: new Set(plan.numberKeys ?? []),
      openItems: new Set(plan.openItemIds ?? []),
      settlements: new Set(plan.settlementIds ?? []),
      taxEntries: new Set(plan.taxEntryIds ?? []),
      taxReturns: new Set(plan.taxReturnIds ?? []),
      depositItems: new Set(plan.depositItemIds ?? []),
      taxEntryScopes: new Set((plan.taxEntryScopes ?? []).map(scopeKey)),
    };
    const need = (ok: boolean, what: string): void => {
      if (store.strict && !ok) throw new Error(`Not in the commit plan: ${what}`);
    };
    // A revaluation run's reads need its scope in the plan, in every mode: they read nothing else.
    const revaluationScope = (): RevaluationScope => {
      if (!plan.revaluation) throw new Error("Not in the commit plan: revaluation scope");
      return plan.revaluation;
    };
    // The items named by the journals that opened the plan's deposit items, which the Postgres store loads with them.
    let named: Set<Id> | undefined;
    const openingNamed = (): Set<Id> => (named ??= new Set([...listed.depositItems].flatMap((id) =>
      store.openingJournal(id)?.lines.flatMap((l) => (l.subledgerRecordId ? [l.subledgerRecordId] : [])) ?? [])));
    const tx: CommitTx = Object.assign(Object.create(this) as InMemoryLedgerStore, {
      findPosting(keyScope: string, key: string) {
        need(listed.keys.has(`${keyScope}\u0000${key}`), `request key ${key}`);
        return staged.postings.get(`${keyScope}\u0000${key}`) ?? store.findPosting(keyScope, key);
      },
      chainHead(entityId: Id) {
        need(listed.entities.has(entityId), `entity chain ${entityId}`);
        return staged.heads.get(entityId) ?? store.chainHead(entityId);
      },
      settlementsOwning(journalId: Id) {
        // As the Postgres store reads it: for the journals the commit reverses, and the journals those reverse in turn.
        need(listed.journals.has(journalId) || [...listed.journals].some((j) => store.journal(j)?.reversesJournalId === journalId), `journal ${journalId}`);
        return store.settlementsOwning(journalId);
      },
      isReversed(id: Id) {
        // As the Postgres store reads it: the journals the commit reverses, and those its released settlements own.
        const owned = [...listed.settlements].some((s) => [store.settlement(s)?.differenceJournalId, store.settlement(s)?.taxJournalId].includes(id));
        need(listed.journals.has(id) || staged.reversed.has(id) || owned, `journal ${id}`);
        return staged.reversed.has(id) || store.isReversed(id);
      },
      journal(id: Id) {
        const own = staged.journals.find((j) => j.id === id);
        need(own !== undefined || listed.journals.has(id), `journal ${id}`);
        return own ?? store.journal(id);
      },
      findProposalByKey(keyScope: string, key: string) {
        need(listed.keys.has(`${keyScope}\u0000${key}`), `request key ${key}`);
        for (const p of staged.proposals.values()) {
          if (p.keyScope === keyScope && p.key === key && (p.status === "waiting" || p.status === "posted")) return p;
        }
        return store.findProposalByKey(keyScope, key);
      },
      insertPosting(record: PostingRecord) {
        const k = `${record.keyScope}\u0000${record.key}`;
        if (this.findPosting(record.keyScope, record.key)) throw new Error(`Unique violation: request key ${record.key}`);
        staged.postings.set(k, record);
      },
      appendJournal(j: PostedJournal) {
        const head = this.chainHead(j.entityId);
        if (j.sequenceNo !== head.sequenceNo + 1 || j.prevHash !== head.hash) {
          throw new Error("Chain violation: journal does not extend the entity's chain");
        }
        if (j.lines.some((l) => ![l.txAmount, l.functionalAmount, l.reportingAmount, l.quantity ?? 0n].every(withinAmountCap))) {
          throw new Error("Amount out of range: a line is above the amount cap");
        }
        if (j.reversesJournalId) {
          if (this.isReversed(j.reversesJournalId)) throw new Error("Unique violation: journal already reversed");
          staged.reversed.add(j.reversesJournalId);
        }
        staged.journals.push(deepFreeze(structuredClone(j)));
        staged.heads.set(j.entityId, { sequenceNo: j.sequenceNo, hash: j.hash });
        for (const l of j.lines) {
          if (!l.subledgerRecordId) continue;
          bump(l.subledgerRecordId, l.txAmount, l.functionalAmount);
          if (l.txAmount !== 0n && this.itemOpening(l.subledgerRecordId) === 0n) staged.openings.set(l.subledgerRecordId, l.txAmount);
        }
      },
      storeText(digest: string, salt: string, body: string) { staged.texts.set(digest, { salt, body }); },
      saveProposal(p: Proposal) { staged.proposals.set(p.id, structuredClone(p)); },
      findCommand(keyScope: string, key: string) {
        need(listed.command === `${keyScope}\u0000${key}`, `command key ${key}`);
        return staged.audit.find((a) => a.keyScope === keyScope && a.key === key) ?? store.findCommand(keyScope, key);
      },
      auditHead(scope: Id | undefined) {
        need(listed.audit.has(scope ?? ""), `audit chain ${scope ?? "of the organization"}`);
        return staged.auditHeads.get(scope ?? "") ?? store.auditHead(scope);
      },
      auditOf(targetType: string, targetId: Id) {
        need(listed.auditTargets.has(`${targetType}\u0000${targetId}`), `audit of ${targetType} ${targetId}`);
        return store.audit.filter((a) => a.targetType === targetType && a.targetId === targetId);
      },
      appendAudit(a: AuditEntry) {
        const head = this.auditHead(a.scopeEntityId);
        if (a.sequenceNo !== head.sequenceNo + 1 || a.prevHash !== head.hash) {
          throw new Error("Chain violation: audit entry does not extend its chain");
        }
        if (this.findCommand(a.keyScope, a.key)) throw new Error(`Unique violation: command key ${a.key}`);
        staged.audit.push(deepFreeze(structuredClone(a)));
        staged.auditHeads.set(a.scopeEntityId ?? "", { sequenceNo: a.sequenceNo, hash: a.hash });
      },
      applySetup(change: SetupChange) {
        if (change.kind === "periodStatus") {
          // Refused here, before anything is kept, as the database refuses the row.
          const problem = store.lockEpochProblem(change.entityId, change.periodId, change.status, change.module, change.layerId, change.lockHolderId, change.lockEpoch);
          if (problem) throw new Error(problem);
        }
        // Refused as the database refuses the row (0057): decided once, and versions in order.
        if (change.kind === "bankDetailsRequest" || change.kind === "bankDetailsVersion") {
          const problem = bankDetailsChangeProblem(store, change, staged.setup);
          if (problem) throw new Error(problem);
        }
        staged.setup.push(structuredClone(change));
      },
      documentState(id: Id) {
        need(listed.documents.has(id), `document ${id}`);
        return staged.docStates.get(id) ?? store.docStates.get(id);
      },
      setDocumentState(state: DocumentState) {
        need(listed.documents.has(state.id), `document ${state.id}`);
        staged.docStates.set(state.id, structuredClone(state)); },
      addTaxEntry(entry: TaxEntry) {
        if (staged.taxEntries.some((x) => x.id === entry.id) || store.taxEntryList.some((x) => x.id === entry.id)) throw new Error(`Unique violation: tax entry ${entry.id}`);
        staged.taxEntries.push(deepFreeze(structuredClone(entry)));
      },
      filedIn(entryId: Id) {
        need(listed.taxEntries.has(entryId) || staged.taxEntries.some((e) => e.id === entryId), `tax entry ${entryId}`);
        for (const r of staged.returns.values()) if (r.entryIds.includes(entryId)) return r.id;
        return store.filed.get(entryId);
      },
      reportedTo(entryId: Id) {
        need(listed.taxEntries.has(entryId) || staged.taxEntries.some((e) => e.id === entryId), `tax entry ${entryId}`);
        const out = new Set(store.reportedTo(entryId));
        for (const x of staged.reported) if (x.entryId === entryId) out.add(x.authority);
        return out;
      },
      taxEntry(entryId: Id) {
        const own = staged.taxEntries.find((e) => e.id === entryId);
        if (own) return own;
        need(listed.taxEntries.has(entryId), `tax entry ${entryId}`);
        return store.taxEntryList.find((e) => e.id === entryId);
      },
      taxEntryExists(entryId: Id) {
        if (staged.taxEntries.some((e) => e.id === entryId)) return true;
        need(listed.taxEntries.has(entryId), `tax entry ${entryId}`);
        return store.taxEntryExists(entryId);
      },
      taxEntryEntity(entryId: Id) {
        need(listed.taxEntries.has(entryId) || staged.taxEntries.some((e) => e.id === entryId), `tax entry ${entryId}`);
        return (staged.taxEntries.find((e) => e.id === entryId) ?? store.taxEntryList.find((e) => e.id === entryId))?.entityId;
      },
      taxEntryCount(scope: TaxEntryScope) {
        need(listed.taxEntryScopes.has(scopeKey(scope)), `tax entries of entity ${scope.entityId} to ${scope.to}`);
        return [...store.taxEntryList, ...staged.taxEntries].filter((e) => inTaxEntryScope(e, scope)).length;
      },
      taxReturn(id: Id) {
        need(listed.taxReturns.has(id) || staged.returns.has(id), `tax return ${id}`);
        return staged.returns.get(id) ?? store.taxReturns.get(id);
      },
      carriedInto(returnId: Id) {
        need(listed.taxReturns.has(returnId) || staged.returns.has(returnId), `tax return ${returnId}`);
        return [...staged.returns.values(), ...store.taxReturns.values()].find((r) => r.carriedReturnIds?.includes(returnId))?.id;
      },
      addTaxReturn(r: TaxReturn) {
        if (this.taxReturn(r.id)) throw new Error(`Unique violation: tax return ${r.id}`);
        for (const c of r.carriedReturnIds ?? []) if (this.carriedInto(c)) throw new Error(`Unique violation: the credit of return ${c} is already carried`);
        for (const e of r.entryIds) if (this.filedIn(e)) throw new Error(`Unique violation: tax entry already filed: ${e}`);
        // One row per entry and authority it is reported to, as the database's unique key.
        const rows = (r.reportedEntryIds ?? []).flatMap((e) => (r.reportedAuthorities?.[e] ?? r.authorities).map((authority) => ({ entryId: e, authority })));
        if (rows.some((x) => this.reportedTo(x.entryId).has(x.authority))) throw new Error("Unique violation: tax entry already reported to that authority");
        staged.reported.push(...rows);
        staged.returns.set(r.id, structuredClone(r));
      },
      revaluationRuns() {
        const scope = revaluationScope();
        return [...store.runsOf(scope), ...staged.runs.filter((r) => r.job === scope.job && r.entityId === scope.entityId && r.periodId === scope.periodId)]
          .map((r) => ({ id: r.id, runNumber: r.runNumber }));
      },
      revaluationRun(id: Id) {
        const own = staged.runs.find((r) => r.id === id);
        // As the Postgres store loads it: the plan's run in full.
        need(own !== undefined || revaluationScope().runId === id, `revaluation run ${id}`);
        const r = own ?? store.runs.find((x) => x.id === id);
        return r && structuredClone(r);
      },
      standingRevaluationJournals() {
        return store.standingRevaluation(revaluationScope()).map((j) => ({ journalId: j.id, runId: j.source.id! }));
      },
      revaluationRead() { return store.revaluationReadNow(revaluationScope()); },
      revaluationRunsElsewhere() {
        const scope = revaluationScope();
        if (scope.job !== "revaluation.balances") return [];
        const latest = new Map<Id, RevaluationRun>();
        for (const r of store.runs) {
          if (r.job !== scope.job || r.entityId !== scope.entityId || r.periodId === scope.periodId) continue;
          if ((latest.get(r.periodId)?.runNumber ?? 0) < r.runNumber) latest.set(r.periodId, r);
        }
        return [...latest.values()].map((r) => ({
          periodId: r.periodId, periodEnd: store.period(r.periodId)?.end ?? "", runNumber: r.runNumber, parts: r.parts,
          postedParts: new Set(store.allJournals().filter((j) => j.type === "revaluation" && j.source.type === r.job && j.source.id === r.id).map((j) => j.postingId)).size,
        }));
      },
      addRevaluationRun(run: RevaluationRun) {
        // The table's unique keys, whatever the plan lists.
        const all = [...store.runs, ...staged.runs];
        if (all.some((r) => r.id === run.id || r.postingId === run.postingId
          || (r.job === run.job && r.entityId === run.entityId && r.periodId === run.periodId && r.runNumber === run.runNumber))) {
          throw new Error("Unique violation: revaluation run");
        }
        staged.runs.push(structuredClone(run));
      },
      markTaxReturnPaid(id: Id, postingId: Id) {
        const r = this.taxReturn(id);
        if (!r || r.status !== "filed") throw new Error("Unique violation: return already paid");
        staged.returns.set(id, { ...structuredClone(r), status: "paid", remittancePostingId: postingId });
      },
      saveDocumentVersion(id: Id, version: number, payload: unknown) {
        need(listed.documents.has(id), `document ${id}`);
        const k = `${id}#${version}`;
        if (staged.versions.has(k) || store.docVersions.has(k)) throw new Error(`Unique violation: document version ${k}`);
        staged.versions.set(k, structuredClone(payload));
      },
      allocateNumber(entityId: Id, key: string) {
        // A sequence is locked per listed document's entity and listed number key.
        need(listed.numberKeys.has(key) && [...listed.documents].some((d) => (staged.docStates.get(d) ?? store.docStates.get(d))?.entityId === entityId),
          `number sequence ${key}`);
        const k = `${entityId}|${key}`;
        const n = (staged.sequences.get(k) ?? store.sequences.get(k) ?? 0) + 1;
        staged.sequences.set(k, n);
        return n;
      },
      openItem(id: Id) {
        const own = staged.openItems.get(id);
        need(own !== undefined || listed.openItems.has(id) || openingNamed().has(id), `open item ${id}`);
        return own ?? store.openItemById(id);
      },
      setItemDueDate(change: ItemDueDate) {
        // As in Postgres: the item is loaded, and its document locked, for this commit.
        const item = this.openItem(change.itemId);
        need(item?.documentId !== undefined && listed.documents.has(item.documentId), `document of open item ${change.itemId}`);
        const taken = (c: ItemDueDate) => c.itemId === change.itemId && c.documentVersion === change.documentVersion;
        if (staged.dueDates.some(taken) || store.dueDateChanges(change.itemId).some(taken)) throw new Error(`Unique violation: due date of ${change.itemId} at version ${change.documentVersion}`);
        staged.dueDates.push({ ...change });
      },
      addOpenItem(item: OpenItem) {
        // The unique key on the table, whatever the plan lists.
        if (staged.openItems.has(item.id) || store.openItemMap.has(item.id)) throw new Error(`Unique violation: open item ${item.id}`);
        staged.openItems.set(item.id, structuredClone(item));
      },
      itemBalance(id: Id) {
        need(listed.openItems.has(id), `open item ${id}`);
        return { ...(staged.totals.get(id) ?? store.itemBalance(id)) };
      },
      itemOpening(id: Id) {
        need(listed.openItems.has(id) || openingNamed().has(id), `open item ${id}`);
        return staged.openings.get(id) ?? store.itemOpening(id);
      },
      documentAccounts(itemId: Id) {
        need(listed.depositItems.has(itemId), `deposit item ${itemId}`);
        return store.documentAccounts(itemId);
      },
      openingJournal(itemId: Id) {
        need(listed.depositItems.has(itemId), `deposit item ${itemId}`);
        return store.openingJournal(itemId);
      },
      settlement(id: Id) {
        const own = staged.settlements.find((x) => x.id === id);
        need(own !== undefined || listed.settlements.has(id), `settlement ${id}`);
        return own ?? store.settlement(id);
      },
      isReleased(id: Id) {
        need(listed.settlements.has(id) || staged.settlements.some((x) => x.releasesSettlementId === id), `settlement ${id}`);
        return staged.settlements.some((x) => x.releasesSettlementId === id) || store.isReleased(id);
      },
      addSettlement(st: Settlement) {
        // The unique key on the table, whatever the plan lists.
        if (staged.settlements.some((x) => x.id === st.id) || store.settlementMap.has(st.id)) throw new Error(`Unique violation: settlement ${st.id}`);
        if (st.releasesSettlementId && this.isReleased(st.releasesSettlementId)) throw new Error("Unique violation: settlement already released");
        staged.settlements.push(deepFreeze(structuredClone(st)));
        bump(st.debitItemId, -st.amount, -st.functionalAmount);
        bump(st.creditItemId, st.amount, st.functionalAmount);
      },
    });

    const result = work(tx);

    // The balance cache's totals must fit 64-bit columns, as in Postgres,
    // where the commit would fail on overflow (LED-14). Postgres adds each
    // row's sum of this commit's lines to the stored total as one bigint, so
    // that sum must fit as well as the new total: a net quantity can come
    // back in range when the sum alone doesn't. Checked before anything is
    // applied, so a refused commit writes nothing.
    const own = new Map<string, BalanceRow>();
    const after = new Map<string, BalanceRow>();
    for (const j of staged.journals) {
      for (const l of j.lines) {
        const key = cacheKey(j, l);
        const stored = after.has(key) ? undefined : this.cache.get(key);
        if (stored) after.set(key, stored);
        addToCache(own, j, l);
        addToCache(after, j, l);
      }
    }
    for (const r of [...own.values(), ...after.values()]) {
      if ([r.txDebit, r.txCredit, r.functionalDebit, r.functionalCredit, r.reportingDebit, r.reportingCredit, r.quantity].some((v) => v > BALANCE_MAX || v < BALANCE_MIN)) {
        throw new Error("Balance out of range: a balance total would be past what a 64-bit column holds");
      }
    }

    // Apply atomically.
    for (const [k, v] of staged.postings) this.postings.set(k, v);
    for (const j of staged.journals) {
      this.journals.set(j.id, j);
      this.journalOrder.push(j.id);
      for (const l of j.lines) {
        this.dimensionSets.set(l.dimensionSetId, l.dimensions);
        addToCache(this.cache, j, l);
      }
    }
    for (const [k, v] of staged.heads) this.heads.set(k, v);
    for (const [k, v] of staged.texts) this.texts.set(k, v);
    for (const [k, v] of staged.proposals) this.proposals.set(k, v);
    for (const id of staged.reversed) this.reversed.add(id);
    for (const a of staged.audit) this.audit.push(a);
    for (const [k, v] of staged.auditHeads) this.auditHeads.set(k, v);
    for (const c of staged.setup) this.applyChange(c);
    for (const [k, v] of staged.docStates) this.docStates.set(k, v);
    for (const [k, v] of staged.sequences) this.sequences.set(k, v);
    for (const [k, v] of staged.openItems) this.openItemMap.set(k, v);
    for (const d of staged.dueDates) this.dueDates.set(d.itemId, [...(this.dueDates.get(d.itemId) ?? []), d]);
    for (const st of staged.settlements) {
      this.settlementMap.set(st.id, st);
      this.settlementOrder.push(st.id);
      if (st.releasesSettlementId) this.releasedSet.add(st.releasesSettlementId);
    }
    for (const [k, v] of staged.totals) this.itemTotals.set(k, v);
    for (const [k, v] of staged.openings) this.itemOpenings.set(k, v);
    for (const [k, v] of staged.versions) this.docVersions.set(k, v);
    for (const e of staged.taxEntries) this.taxEntryList.push(e);
    for (const [id, r] of staged.returns) {
      this.taxReturns.set(id, r);
      for (const e of r.entryIds) this.filed.set(e, id);
    }
    for (const x of staged.reported) this.reported.set(x.entryId, (this.reported.get(x.entryId) ?? new Set<string>()).add(x.authority));
    for (const r of staged.runs) this.runs.push(r);
    return result;
  }

  private applyChange(c: SetupChange): void {
    switch (c.kind) {
      case "account": this.accounts.set(c.account.id, c.account); break;
      case "accountCode": this.codes.set(c.code, c.accountId); break;
      case "dimension": this.dims.set(c.dimension.id, c.dimension); break;
      case "dimensionValue": this.dimValues.set(c.value.id, c.value); break;
      case "periodStatus": this.setPeriodStatus(c.entityId, c.periodId, c.status, c.module, c.layerId, c.lockHolderId, c.lockEpoch); break;
      case "reopenRequest": this.addReopenRequest(c.request); break;
      case "rate": this.rates.push(c.rate); break;
      case "mileageRate": this.addMileageRate(c.rate); break;
      case "taxCode": this.taxCodes.set(c.code, c.taxCode ?? { code: c.code, name: c.name, kind: c.code === "EXEMPT" ? "exempt" : "out_of_scope", components: [], version: 1 }); break;
      case "taxAuthority": this.addTaxAuthority(c.authority); break;
      case "taxRegistration": this.addTaxRegistration(c.registration); break;
      case "calendar": this.addCalendar(c.calendar); break;
      case "period": this.addPeriods([c.period]); break;
      case "entity": this.addEntity(c.entity); break;
      case "entitySettings": {
        // An update never creates an entity.
        const e = this.entityMap.get(c.entityId);
        if (!e) throw new Error(`Entity ${c.entityId} doesn't exist`);
        this.addEntity({ ...e, name: c.name, roundingAccountId: c.roundingAccountId, realizedFxAccountId: c.realizedFxAccountId, unrealizedFxAccountId: c.unrealizedFxAccountId });
        break;
      }
      case "layer": this.addLayer(c.layer); break;
      case "book": this.addBook(c.book); break;
      case "principal": this.addPrincipal(c.principal); break;
      case "party": this.addParty(c.party); break;
      case "item": this.addItem(c.item); break;
      case "bankDetailsRequest": this.addBankDetailsRequest(c.request); break;
      case "bankDetailsVersion": this.addBankDetailsVersion(c.version); break;
    }
  }
}

function cacheKey(j: PostedJournal, l: PostedJournal["lines"][number]): string {
  return [j.entityId, j.layerId, l.accountId, l.dimensionSetId, l.txCurrency, l.unit ?? "", l.quantityScale ?? 0, j.periodId].join("|");
}

function addToCache(cache: Map<string, BalanceRow>, j: PostedJournal, l: PostedJournal["lines"][number]): void {
  const unit = l.unit ?? "";
  const key = cacheKey(j, l);
  const row = cache.get(key) ?? {
    entityId: j.entityId, layerId: j.layerId, accountId: l.accountId, dimensionSetId: l.dimensionSetId,
    txCurrency: l.txCurrency, unit, quantityScale: l.quantityScale ?? 0, periodId: j.periodId,
    txDebit: 0n, txCredit: 0n, functionalDebit: 0n, functionalCredit: 0n,
    reportingDebit: 0n, reportingCredit: 0n, quantity: 0n, lineCount: 0,
  };
  const split = (v: bigint): [bigint, bigint] => (v >= 0n ? [v, 0n] : [0n, -v]);
  const [td, tc] = split(l.txAmount);
  const [fd, fc] = split(l.functionalAmount);
  const [rd, rc] = split(l.reportingAmount);
  cache.set(key, {
    ...row,
    txDebit: row.txDebit + td, txCredit: row.txCredit + tc,
    functionalDebit: row.functionalDebit + fd, functionalCredit: row.functionalCredit + fc,
    reportingDebit: row.reportingDebit + rd, reportingCredit: row.reportingCredit + rc,
    quantity: row.quantity + (l.quantity ?? 0n), lineCount: row.lineCount + 1,
  });
}

/** Plain code-unit order, the same in every store whatever the database's collation. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A copy without the keys whose value is undefined, so a row reads back as the Postgres store reads it. */
function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function statusKey(entityId: Id, periodId: Id, module: string, layerId: Id): string {
  return `${entityId}|${periodId}|${module}|${layerId}`;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}
