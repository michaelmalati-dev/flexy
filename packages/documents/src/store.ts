import type { Id, InMemoryLedgerStore, IsoDate, LedgerSetup, OpenItem, PostedJournal, Settlement, TaxEntry, TaxReturn } from "@flexy/ledger";
import type { Direction, DocumentKind, DocumentRecord, DocumentStatus, DocumentVersion } from "./model";
import { countedOutcomes, type SuggestionOutcome } from "./field-sources";

/** An open item with what was owed and what is still open, worked out from the ledger lines that name it. */
export interface OpenItemBalance {
  item: OpenItem;
  /** The amount the document opened, in the item's currency. Signed: receivable positive, payable negative. */
  original: bigint;
  /** What is still open in the item's currency: every line naming it, less its settlements. */
  open: bigint;
  /** The same in home currency. */
  openFunctional: bigint;
}

/** Which open items to read. */
export interface OpenItemFilter {
  ids?: readonly Id[];
  documentId?: Id;
  entityId?: Id;
  partyId?: Id;
}

/**
 * What the document service reads and writes. A save writes the record and a
 * new version together, or nothing, and fails if someone else saved first.
 * Postings (approve, unapprove, void) go through the posting engine, which
 * moves the document's status, number and open items in its own commit.
 */
export interface DocumentStore {
  setup(): Promise<LedgerSetup>;
  loadDocument(id: Id): Promise<DocumentRecord | undefined>;
  loadVersion(id: Id, version: number): Promise<DocumentVersion | undefined>;
  listDocuments(filter?: { entityId?: Id; status?: DocumentStatus }): Promise<DocumentRecord[]>;
  /**
   * Writes the record and its new version in one transaction. `expected` is
   * the state the save was built on (version, status and event count), or
   * null for a new document. Throws an Error starting "Stale version" if the
   * document has moved on in any of them: approve, unapprove and void change
   * the status and event count without a new version.
   */
  saveVersion(record: DocumentRecord, version: DocumentVersion, expected: ExpectedState | null): Promise<void>;
  /** Moves a document's status if it is still at `from` and `version`. Throws "Stale version" otherwise. */
  setStatus(id: Id, from: DocumentStatus, to: DocumentStatus, version: number): Promise<void>;
  /** The next number in a gapless sequence per entity and key, outside a posting. */
  allocateNumber(entityId: Id, key: string): Promise<number>;
  loadJournal(id: Id): Promise<PostedJournal | undefined>;
  /** The journals one posting wrote, in the order it wrote them. */
  postingJournals(postingId: Id): Promise<PostedJournal[]>;
  /** Every journal with a line that names an open item, oldest first. */
  journalsNaming(itemId: Id): Promise<PostedJournal[]>;
  /** The open items a document opened, with their balances. */
  openItemsFor(documentId: Id): Promise<OpenItemBalance[]>;
  /** Open items with their balances, in the order they were opened. */
  openItems(filter: OpenItemFilter): Promise<OpenItemBalance[]>;
  /**
   * An item's due dates as dated history, oldest first: the date it was
   * opened with, then each change with the document version and posting
   * that made it. The item itself reads with the last one.
   */
  dueDatesFor(itemId: Id): Promise<DueDateEntry[]>;
  loadSettlement(id: Id): Promise<Settlement | undefined>;
  /** Every settlement and release naming an item, oldest first. */
  settlementsFor(itemId: Id): Promise<Settlement[]>;
  /** The tax entries a document's postings wrote, oldest first. */
  taxEntriesFor(documentId: Id): Promise<TaxEntry[]>;
  /** Every tax entry of an entity, by tax date. */
  taxEntriesForEntity(entityId: Id): Promise<TaxEntry[]>;
  /** Entries already in a filed return, and entries in a paid one. */
  filedTaxEntryIds(entityId: Id): Promise<Set<Id>>;
  paidTaxEntryIds(entityId: Id): Promise<Set<Id>>;
  /** A proposal waiting for approval under a request key, if any. */
  waitingProposalId(keyScope: string, key: string): Promise<Id | undefined>;
  /** Zero-rated and exempt entries filed returns reported without locking, with the authorities each was reported to. */
  reportedTaxEntries(entityId: Id): Promise<Map<Id, Set<string>>>;
  loadTaxReturn(id: Id): Promise<TaxReturn | undefined>;
  /** Every return filed for an entity, by period end. */
  taxReturnsForEntity(entityId: Id): Promise<TaxReturn[]>;
  /** An account's net balance in the entity's own currency, debit positive. */
  accountBalance(entityId: Id, accountId: Id): Promise<bigint>;
  /**
   * A party's approved documents of one type in one entity, at their current
   * versions, most recent first: by document date, then when they were made.
   * Only what history defaults read (field-sources.ts): each line's account and
   * dimensions. Every save reads this, so it carries no more.
   */
  partyHistory(filter: { entityId: Id; partyId: Id; kind: DocumentKind; direction: Direction; limit: number }): Promise<HistoryEntry[]>;
  /** Keeps the outcomes judged at an approval. The same outcome sent twice is kept once. */
  saveOutcomes(outcomes: readonly SuggestionOutcome[]): Promise<void>;
  /**
   * The outcomes that count: those of approvals that posted, and of each
   * suggestion only its latest (countedOutcomes), then those of this entity
   * or party.
   */
  outcomes(filter: { entityId?: Id; partyId?: Id }): Promise<SuggestionOutcome[]>;
  /** A party's documents of one type in one entity, at their current versions, deleted drafts left out: what the duplicate check reads (BNK-5). */
  partyDocuments(filter: { entityId: Id; partyId: Id; kind: DocumentKind; direction: Direction }): Promise<{ record: DocumentRecord; version: DocumentVersion }[]>;
  /** Sets a document's flags, such as a captured bill's payment hold, in any status. */
  setFlags(id: Id, flags: DocumentRecord["flags"]): Promise<void>;
}

/** One entry of an open item's due-date history. The first has only the date the item was opened with. */
export interface DueDateEntry {
  dueDate?: IsoDate | undefined;
  documentVersion?: number | undefined;
  postingId?: Id | undefined;
  recordedAt?: string | undefined;
}

/** What a party's history reads of one of its documents: each line's account and dimensions (DIM-5). */
export interface HistoryEntry {
  documentId: Id;
  version: number;
  lines: { accountId?: Id | undefined; dimensions: Readonly<Record<Id, Id>> }[];
}

/** A history entry of a version: its lines' accounts and dimensions, copied. */
export function historyEntryOf(v: Pick<DocumentVersion, "documentId" | "version" | "lines">): HistoryEntry {
  return {
    documentId: v.documentId, version: v.version,
    lines: v.lines.map((l) => ({ ...(l.accountId !== undefined ? { accountId: l.accountId } : {}), dimensions: { ...l.dimensions } })),
  };
}

/** The document state a save was built on, compared as a whole when it writes. */
export interface ExpectedState {
  version: number;
  status: DocumentStatus;
  eventCount: number;
}

/** The state a loaded record shows, to save against. */
export function expectedStateOf(r: DocumentRecord): ExpectedState {
  return { version: r.currentVersion, status: r.status, eventCount: r.eventCount };
}

type StaticPart = Omit<DocumentRecord, "status" | "currentVersion" | "number" | "journalIds" | "eventCount">;

/**
 * An in-memory document store that keeps each document's state (status,
 * version, number, journals) in the ledger store, so a posting commit can move
 * it atomically with the journal, as the Postgres store does in one transaction.
 */
export class InMemoryDocumentStore implements DocumentStore {
  private readonly records = new Map<Id, StaticPart>();
  private readonly versions = new Map<string, DocumentVersion>();
  private readonly outcomeRows: SuggestionOutcome[] = [];
  /**
   * Each document under every party a version of it named, by entity and
   * type, in the order the documents were made: a party's reads go through
   * its own documents, not every one (#131). Postgres has an index for it.
   */
  private readonly byParty = new Map<string, Set<Id>>();
  private readonly made = new Map<Id, number>();
  /** How many of the ledger store's document versions (a correction's, saved by its commit) are indexed. */
  private ledgerVersionsSeen = 0;

  constructor(private readonly ledger: InMemoryLedgerStore) {}

  setup(): Promise<LedgerSetup> { return this.ledger.setup(); }

  async loadDocument(id: Id) { return this.record(id); }

  async loadVersion(id: Id, version: number) {
    // A correction saves its version inside the posting commit, in the ledger store.
    const v = this.versions.get(`${id}#${version}`) ?? (this.ledger.documentVersionOf(id, version) as DocumentVersion | undefined);
    return v ? structuredClone(v) : undefined;
  }

  async listDocuments(filter: { entityId?: Id; status?: DocumentStatus } = {}) {
    return [...this.records.keys()].map((id) => this.record(id)!)
      .filter((r) => (!filter.entityId || r.entityId === filter.entityId) && (!filter.status || r.status === filter.status));
  }

  async saveVersion(record: DocumentRecord, version: DocumentVersion, expected: ExpectedState | null) {
    const state = this.ledger.documentStateOf(record.id);
    const same = expected === null
      ? state === undefined
      : state !== undefined && state.version === expected.version && state.status === expected.status && state.eventCount === expected.eventCount;
    if (!same) throw new Error("Stale version: the document was saved by someone else");
    this.versions.set(`${record.id}#${version.version}`, Object.freeze(structuredClone(version)));
    const { status, currentVersion, number, journalIds, eventCount, ...rest } = record;
    if (!this.made.has(record.id)) this.made.set(record.id, this.made.size);
    this.records.set(record.id, structuredClone(rest));
    this.indexParty(record.id, version);
    this.ledger.putDocumentState({ id: record.id, entityId: record.entityId, status, version: currentVersion, number, journalIds, eventCount });
  }

  private indexParty(id: Id, version: Pick<DocumentVersion, "header">): void {
    const r = this.records.get(id);
    const partyId = version.header.partyId;
    if (!r || !partyId) return;
    const key = partyKey(r.entityId, r.kind, r.direction, partyId);
    const ids = this.byParty.get(key) ?? new Set<Id>();
    this.byParty.set(key, ids.add(id));
  }

  /** The documents of one type in one entity that any version named the party under, oldest first. */
  private namingParty(f: { entityId: Id; partyId: Id; kind: DocumentKind; direction: Direction }): Id[] {
    const saved = this.ledger.documentVersions();
    if (saved.size !== this.ledgerVersionsSeen) {
      for (const [key, v] of saved) this.indexParty(key.slice(0, key.lastIndexOf("#")), v as DocumentVersion);
      this.ledgerVersionsSeen = saved.size;
    }
    return [...(this.byParty.get(partyKey(f.entityId, f.kind, f.direction, f.partyId)) ?? [])].sort((a, b) => this.made.get(a)! - this.made.get(b)!);
  }

  async setStatus(id: Id, from: DocumentStatus, to: DocumentStatus, version: number) {
    const s = this.ledger.documentStateOf(id);
    if (!s || s.status !== from || s.version !== version) throw new Error("Stale version: the document changed");
    this.ledger.putDocumentState({ ...s, status: to });
  }

  async allocateNumber(entityId: Id, key: string) { return this.ledger.allocateNumberNow(entityId, key); }

  async loadJournal(id: Id) { return this.ledger.journal(id); }
  async postingJournals(postingId: Id) { return this.ledger.allJournals().filter((j) => j.postingId === postingId); }
  async journalsNaming(itemId: Id) { return this.ledger.allJournals().filter((j) => j.lines.some((l) => l.subledgerRecordId === itemId)); }

  async openItemsFor(documentId: Id): Promise<OpenItemBalance[]> { return this.openItems({ documentId }); }

  async openItems(f: OpenItemFilter): Promise<OpenItemBalance[]> {
    const items = this.ledger.allOpenItems().filter((i) =>
      (!f.ids || f.ids.includes(i.id)) && (!f.documentId || i.documentId === f.documentId)
      && (!f.entityId || i.entityId === f.entityId) && (!f.partyId || i.partyId === f.partyId));
    return openItemBalances(items, this.ledger.allJournals(), this.ledger.allSettlements());
  }

  async dueDatesFor(itemId: Id): Promise<DueDateEntry[]> {
    const opened = this.ledger.openItemAsOpened(itemId);
    if (!opened) return [];
    return [{ dueDate: opened.dueDate }, ...this.ledger.dueDateChanges(itemId).map(({ itemId: _i, ...rest }) => rest)];
  }

  async loadSettlement(id: Id) { return this.ledger.settlement(id); }

  async taxEntriesFor(documentId: Id) { return this.ledger.allTaxEntries().filter((e) => e.documentId === documentId); }
  async taxEntriesForEntity(entityId: Id) {
    return this.ledger.allTaxEntries().filter((e) => e.entityId === entityId).sort((a, b) => (a.taxDate < b.taxDate ? -1 : a.taxDate > b.taxDate ? 1 : 0));
  }
  async filedTaxEntryIds(entityId: Id) {
    return new Set(this.ledger.allTaxReturns().filter((r) => r.entityId === entityId).flatMap((r) => r.entryIds));
  }
  async paidTaxEntryIds(entityId: Id) {
    return new Set(this.ledger.allTaxReturns().filter((r) => r.entityId === entityId && r.status === "paid").flatMap((r) => r.entryIds));
  }
  async waitingProposalId(keyScope: string, key: string) {
    const p = await this.ledger.loadProposalByKey(keyScope, key);
    return p?.status === "waiting" ? p.id : undefined;
  }
  async reportedTaxEntries(entityId: Id) {
    const out = new Map<Id, Set<string>>();
    for (const r of this.ledger.allTaxReturns()) {
      if (r.entityId !== entityId) continue;
      for (const id of r.reportedEntryIds ?? []) out.set(id, new Set(this.ledger.reportedTo(id)));
    }
    return out;
  }
  async loadTaxReturn(id: Id) { return this.ledger.taxReturn(id); }
  async taxReturnsForEntity(entityId: Id) {
    return this.ledger.allTaxReturns().filter((r) => r.entityId === entityId).sort((a, b) => (a.to + a.id < b.to + b.id ? -1 : 1));
  }
  async accountBalance(entityId: Id, accountId: Id) {
    return this.ledger.balanceRows().filter((r) => r.entityId === entityId && r.accountId === accountId)
      .reduce((t, r) => t + r.functionalDebit - r.functionalCredit, 0n);
  }

  async settlementsFor(itemId: Id) {
    return this.ledger.allSettlements().filter((x) => x.debitItemId === itemId || x.creditItemId === itemId);
  }

  async partyHistory(f: { entityId: Id; partyId: Id; kind: DocumentKind; direction: Direction; limit: number }) {
    // Every save of a party's draft reads this: read in place, keep only the most recent `limit`, and copy those.
    const top: { v: DocumentVersion; key: string }[] = [];
    for (const id of this.namingParty(f)) {
      const state = this.ledger.documentStateOf(id);
      if (state?.status !== "approved") continue;
      const v = this.versions.get(`${id}#${state.version}`) ?? (this.ledger.documentVersionOf(id, state.version) as DocumentVersion | undefined);
      if (v?.header.partyId !== f.partyId) continue;
      const key = [v.header.documentDate, this.records.get(id)!.createdAt, id].join("|");
      if (top.length === f.limit && key < top.at(-1)!.key) continue;
      let at = top.length;
      while (at > 0 && top[at - 1]!.key < key) at--;
      top.splice(at, 0, { v, key });
      if (top.length > f.limit) top.pop();
    }
    return top.map((x) => historyEntryOf(x.v));
  }

  async partyDocuments(f: { entityId: Id; partyId: Id; kind: DocumentKind; direction: Direction }) {
    const out: { record: DocumentRecord; version: DocumentVersion }[] = [];
    for (const [id, r] of this.records) {
      if (r.entityId !== f.entityId || r.kind !== f.kind || r.direction !== f.direction) continue;
      const state = this.ledger.documentStateOf(id);
      if (!state || state.status === "deleted") continue;
      const v = this.versions.get(`${id}#${state.version}`) ?? (this.ledger.documentVersionOf(id, state.version) as DocumentVersion | undefined);
      if (v?.header.partyId === f.partyId) out.push({ record: this.record(id)!, version: structuredClone(v) });
    }
    return out;
  }

  async setFlags(id: Id, flags: DocumentRecord["flags"]) {
    const r = this.records.get(id);
    if (!r) throw new Error(`No document ${id}`);
    this.records.set(id, { ...r, flags: structuredClone(flags) });
  }

  async saveOutcomes(outcomes: readonly SuggestionOutcome[]) {
    for (const o of outcomes) {
      const same = this.outcomeRows.some((x) => x.suggestionId === o.suggestionId && x.approvalKey === o.approvalKey && x.approvalHash === o.approvalHash);
      if (!same) this.outcomeRows.push(structuredClone(o));
    }
  }

  async outcomes(f: { entityId?: Id; partyId?: Id }) {
    // In the order Postgres reads them: when recorded, then by suggestion.
    return countedOutcomes(this.outcomeRows, (key) => this.ledger.findPosting("natural", key)?.requestHash)
      .filter((o) => (!f.entityId || o.entityId === f.entityId) && (!f.partyId || o.partyId === f.partyId))
      .sort((a, b) => (a.recordedAt + a.suggestionId < b.recordedAt + b.suggestionId ? -1 : 1))
      .map((o) => structuredClone(o));
  }

  private record(id: Id): DocumentRecord | undefined {
    const r = this.records.get(id);
    const s = this.ledger.documentStateOf(id);
    if (!r || !s) return undefined;
    return {
      ...structuredClone(r), status: s.status as DocumentStatus, currentVersion: s.version, number: s.number,
      journalIds: [...s.journalIds], eventCount: s.eventCount,
    };
  }
}

/**
 * Balances worked out from the lines that name each item and its
 * settlements: the first line is what was opened; every later line and
 * every settlement moves what is still open. Nothing is stored.
 */
export function openItemBalances(
  items: readonly OpenItem[], journals: readonly PostedJournal[], settlements: readonly Settlement[] = [],
): OpenItemBalance[] {
  const wanted = new Set(items.map((i) => i.id));
  const acc = new Map<Id, { original?: bigint; open: bigint; openFunctional: bigint }>();
  const at = (id: Id) => {
    let a = acc.get(id);
    if (!a) { a = { open: 0n, openFunctional: 0n }; acc.set(id, a); }
    return a;
  };
  for (const j of journals) {
    for (const l of j.lines) {
      if (!l.subledgerRecordId || !wanted.has(l.subledgerRecordId)) continue;
      const a = at(l.subledgerRecordId);
      if (a.original === undefined) a.original = l.txAmount;
      a.open += l.txAmount;
      a.openFunctional += l.functionalAmount;
    }
  }
  for (const st of settlements) {
    if (wanted.has(st.debitItemId)) { const a = at(st.debitItemId); a.open -= st.amount; a.openFunctional -= st.functionalAmount; }
    if (wanted.has(st.creditItemId)) { const a = at(st.creditItemId); a.open += st.amount; a.openFunctional += st.functionalAmount; }
  }
  return items.map((item) => {
    const a = acc.get(item.id);
    return { item, original: a?.original ?? 0n, open: a?.open ?? 0n, openFunctional: a?.openFunctional ?? 0n };
  });
}

function partyKey(entityId: Id, kind: DocumentKind, direction: Direction, partyId: Id): string {
  return [entityId, kind, direction, partyId].join("\u0000");
}
