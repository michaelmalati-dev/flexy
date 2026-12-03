import { ZERO_HASH } from "./canonical";
import type {
  Account, Book, BookLayer, Currency, Dimension, DimensionValue, Entity, FiscalPeriod, Id, IsoDate,
  Organization, PeriodStatus, PostedJournal, PostingRecord, Principal, Proposal, Rate,
} from "./model";
import type { BalanceRow, ChainHead, CommitPlan, CommitTx, LedgerSetup, LedgerStore } from "./store";

/**
 * An in-memory store for tests and for the engine's property tests. It
 * behaves like the Postgres store: commits are all-or-nothing, journals are
 * frozen once written, and there is no update or delete path.
 */
export class InMemoryLedgerStore implements LedgerStore {
  private readonly currencies = new Map<string, Currency>();
  private readonly principals = new Map<Id, Principal>();
  private readonly entities = new Map<Id, Entity>();
  private readonly layers = new Map<Id, BookLayer>();
  private readonly books = new Map<Id, Book>();
  private readonly accounts = new Map<Id, Account>();
  private readonly dims = new Map<Id, Dimension>();
  private readonly dimValues = new Map<Id, DimensionValue>();
  private readonly periodsById = new Map<Id, FiscalPeriod>();
  private readonly statuses = new Map<string, PeriodStatus>();
  private readonly rates: Rate[] = [];
  private readonly taxCodes = new Set<string>();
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
  private commitQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly org: Organization) {}

  // ---- setup writes (commands with audit come in a later step) ----

  addCurrency(c: Currency): this { this.currencies.set(c.code, c); return this; }
  addPrincipal(p: Principal): this { this.principals.set(p.id, p); return this; }
  addEntity(e: Entity): this { this.entities.set(e.id, e); return this; }
  addLayer(l: BookLayer): this {
    this.layers.set(l.id, l);
    if (l.kind === "base" && !this.baseLayer) this.baseLayer = l.id;
    return this;
  }
  addBook(b: Book): this { this.books.set(b.id, b); return this; }
  addAccount(a: Account): this { this.accounts.set(a.id, a); return this; }
  updateAccount(id: Id, change: Partial<Account>): this {
    const a = this.accounts.get(id);
    if (!a) throw new Error(`No account ${id}`);
    this.accounts.set(id, { ...a, ...change, version: a.version + 1 });
    return this;
  }
  addDimension(d: Dimension): this { this.dims.set(d.id, d); return this; }
  addDimensionValue(v: DimensionValue): this { this.dimValues.set(v.id, v); return this; }
  addPeriods(ps: readonly FiscalPeriod[]): this { for (const p of ps) this.periodsById.set(p.id, p); return this; }
  setPeriodStatus(entityId: Id, periodId: Id, status: PeriodStatus, module = "gl", layerId?: Id): this {
    this.statuses.set(statusKey(entityId, periodId, module, layerId ?? this.baseLayerId()), status);
    return this;
  }
  addRate(r: Rate): this { this.rates.push(r); return this; }
  addTaxCode(code: string): this { this.taxCodes.add(code); return this; }

  // ---- LedgerSetup ----

  organization(): Organization { return this.org; }
  currency(code: string): Currency | undefined { return this.currencies.get(code); }
  principal(id: Id): Principal | undefined { return this.principals.get(id); }
  entity(id: Id): Entity | undefined { return this.entities.get(id); }
  layer(id: Id): BookLayer | undefined { return this.layers.get(id); }
  baseLayerId(): Id {
    if (!this.baseLayer) throw new Error("No base layer");
    return this.baseLayer;
  }
  book(id: Id): Book | undefined { return this.books.get(id); }
  account(id: Id): Account | undefined { return this.accounts.get(id); }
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
  rate(from: string, to: string, date: IsoDate): Rate | undefined {
    let best: Rate | undefined;
    for (const r of this.rates) {
      if (r.from === from && r.to === to && r.date <= date && (!best || r.date > best.date)) best = r;
    }
    return best;
  }
  taxCodeExists(code: string): boolean { return this.taxCodes.has(code); }

  // ---- LedgerStore (async) ----

  async setup(): Promise<LedgerSetup> { return this; }
  async loadPosting(keyScope: string, key: string) { return this.findPosting(keyScope, key); }
  async loadProposalByKey(keyScope: string, key: string) { return this.findProposalByKey(keyScope, key); }
  async loadProposal(id: Id) { return this.proposal(id); }
  async loadJournal(id: Id) { return this.journal(id); }
  async loadIsReversed(journalId: Id) { return this.isReversed(journalId); }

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

  async commit<T>(_plan: CommitPlan, work: (tx: CommitTx) => T): Promise<T> {
    // One commit at a time, like holding every chain lock (simplest safe model).
    const run = this.commitQueue.then(() => this.runCommit(work));
    this.commitQueue = run.catch(() => undefined);
    return run;
  }

  private runCommit<T>(work: (tx: CommitTx) => T): T {
    const staged = {
      postings: new Map<string, PostingRecord>(),
      journals: [] as PostedJournal[],
      heads: new Map<Id, ChainHead>(),
      texts: new Map<string, { salt: string; body: string }>(),
      proposals: new Map<Id, Proposal>(),
      reversed: new Set<Id>(),
    };
    const store = this;
    const tx: CommitTx = Object.assign(Object.create(this) as InMemoryLedgerStore, {
      findPosting(keyScope: string, key: string) {
        return staged.postings.get(`${keyScope}\u0000${key}`) ?? store.findPosting(keyScope, key);
      },
      chainHead(entityId: Id) { return staged.heads.get(entityId) ?? store.chainHead(entityId); },
      isReversed(id: Id) { return staged.reversed.has(id) || store.isReversed(id); },
      journal(id: Id) { return staged.journals.find((j) => j.id === id) ?? store.journal(id); },
      findProposalByKey(keyScope: string, key: string) {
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
        if (j.reversesJournalId) {
          if (this.isReversed(j.reversesJournalId)) throw new Error("Unique violation: journal already reversed");
          staged.reversed.add(j.reversesJournalId);
        }
        staged.journals.push(deepFreeze(structuredClone(j)));
        staged.heads.set(j.entityId, { sequenceNo: j.sequenceNo, hash: j.hash });
      },
      storeText(digest: string, salt: string, body: string) { staged.texts.set(digest, { salt, body }); },
      saveProposal(p: Proposal) { staged.proposals.set(p.id, structuredClone(p)); },
    });

    const result = work(tx);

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
    return result;
  }
}

function addToCache(cache: Map<string, BalanceRow>, j: PostedJournal, l: PostedJournal["lines"][number]): void {
  const unit = l.unit ?? "";
  const key = [j.entityId, j.layerId, l.accountId, l.dimensionSetId, l.txCurrency, unit, j.periodId].join("|");
  const row = cache.get(key) ?? {
    entityId: j.entityId, layerId: j.layerId, accountId: l.accountId, dimensionSetId: l.dimensionSetId,
    txCurrency: l.txCurrency, unit, periodId: j.periodId,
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
