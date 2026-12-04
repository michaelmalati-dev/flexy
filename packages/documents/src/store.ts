import type { Id, InMemoryLedgerStore, LedgerSetup, OpenItem, PostedJournal, PostingRequest, Settlement, TaxEntry, TaxReturn } from "@flexy/ledger";
import type { DocumentRecord, DocumentStatus, DocumentVersion } from "./model";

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

/**
 * What a posting committed under a request key, so a retry whose twin
 * committed first can be answered with the twin's result (LED-12).
 */
export interface KeyedPosting {
  postingId: Id;
  principalId: Id;
  journalIds: readonly Id[];
  /** The source its journals carry; undefined when it posted no journal. */
  source?: PostingRequest["source"] | undefined;
  /** Items whose first line is in this posting, in line order. */
  openedItemIds: Id[];
  /** Settlements and releases it recorded. */
  settlements: Settlement[];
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
  /** The open items a document opened, with their balances. */
  openItemsFor(documentId: Id): Promise<OpenItemBalance[]>;
  /** Open items with their balances, in the order they were opened. */
  openItems(filter: OpenItemFilter): Promise<OpenItemBalance[]>;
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
  loadTaxReturn(id: Id): Promise<TaxReturn | undefined>;
  /** An account's net balance in the entity's own currency, debit positive. */
  accountBalance(entityId: Id, accountId: Id): Promise<bigint>;
  /** The posting committed under a request key, if any. */
  postingByKey(keyScope: string, key: string): Promise<KeyedPosting | undefined>;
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
    this.records.set(record.id, structuredClone(rest));
    this.ledger.putDocumentState({ id: record.id, entityId: record.entityId, status, version: currentVersion, number, journalIds, eventCount });
  }

  async setStatus(id: Id, from: DocumentStatus, to: DocumentStatus, version: number) {
    const s = this.ledger.documentStateOf(id);
    if (!s || s.status !== from || s.version !== version) throw new Error("Stale version: the document changed");
    this.ledger.putDocumentState({ ...s, status: to });
  }

  async allocateNumber(entityId: Id, key: string) { return this.ledger.allocateNumberNow(entityId, key); }

  async loadJournal(id: Id) { return this.ledger.journal(id); }

  async openItemsFor(documentId: Id): Promise<OpenItemBalance[]> { return this.openItems({ documentId }); }

  async openItems(f: OpenItemFilter): Promise<OpenItemBalance[]> {
    const items = this.ledger.allOpenItems().filter((i) =>
      (!f.ids || f.ids.includes(i.id)) && (!f.documentId || i.documentId === f.documentId)
      && (!f.entityId || i.entityId === f.entityId) && (!f.partyId || i.partyId === f.partyId));
    return openItemBalances(items, this.ledger.allJournals(), this.ledger.allSettlements());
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
  async loadTaxReturn(id: Id) { return this.ledger.taxReturn(id); }
  async accountBalance(entityId: Id, accountId: Id) {
    return this.ledger.balanceRows().filter((r) => r.entityId === entityId && r.accountId === accountId)
      .reduce((t, r) => t + r.functionalDebit - r.functionalCredit, 0n);
  }

  async postingByKey(keyScope: string, key: string): Promise<KeyedPosting | undefined> {
    const p = await this.ledger.loadPosting(keyScope, key);
    if (!p) return undefined;
    const mine = new Set(p.journalIds);
    const journals = p.journalIds.map((id) => this.ledger.journal(id)).filter((j): j is PostedJournal => j !== undefined);
    const firstJournal = new Map<Id, Id>();
    for (const j of this.ledger.allJournals()) for (const l of j.lines) {
      if (l.subledgerRecordId && !firstJournal.has(l.subledgerRecordId)) firstJournal.set(l.subledgerRecordId, j.id);
    }
    const openedItemIds: Id[] = [];
    for (const j of journals) for (const l of j.lines) {
      const id = l.subledgerRecordId;
      if (id && !openedItemIds.includes(id) && mine.has(firstJournal.get(id) ?? "")) openedItemIds.push(id);
    }
    return {
      postingId: p.id, principalId: p.principalId, journalIds: [...p.journalIds], source: journals[0]?.source, openedItemIds,
      settlements: this.ledger.allSettlements().filter((x) => x.postingId === p.id),
    };
  }

  async settlementsFor(itemId: Id) {
    return this.ledger.allSettlements().filter((x) => x.debitItemId === itemId || x.creditItemId === itemId);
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
