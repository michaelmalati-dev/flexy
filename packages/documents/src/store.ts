import type { Id, InMemoryLedgerStore, LedgerSetup, OpenItem, PostedJournal } from "@flexy/ledger";
import type { DocumentRecord, DocumentStatus, DocumentVersion } from "./model";

/** An open item with what was owed and what is still open, worked out from the ledger lines that name it. */
export interface OpenItemBalance {
  item: OpenItem;
  /** The amount the document opened, in the item's currency. Signed: receivable positive, payable negative. */
  original: bigint;
  /** What is still open after every later line naming the item (reversals now; settlements from slice 3). */
  open: bigint;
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
   * the current version the save was built on, or null for a new document.
   * Throws an Error starting "Stale version" if the document has moved on.
   */
  saveVersion(record: DocumentRecord, version: DocumentVersion, expected: number | null): Promise<void>;
  /** Moves a document's status if it is still at `from` and `version`. Throws "Stale version" otherwise. */
  setStatus(id: Id, from: DocumentStatus, to: DocumentStatus, version: number): Promise<void>;
  /** The next number in a gapless sequence per entity and key, outside a posting. */
  allocateNumber(entityId: Id, key: string): Promise<number>;
  loadJournal(id: Id): Promise<PostedJournal | undefined>;
  /** The open items a document opened, with their balances. */
  openItemsFor(documentId: Id): Promise<OpenItemBalance[]>;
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
    const v = this.versions.get(`${id}#${version}`);
    return v ? structuredClone(v) : undefined;
  }

  async listDocuments(filter: { entityId?: Id; status?: DocumentStatus } = {}) {
    return [...this.records.keys()].map((id) => this.record(id)!)
      .filter((r) => (!filter.entityId || r.entityId === filter.entityId) && (!filter.status || r.status === filter.status));
  }

  async saveVersion(record: DocumentRecord, version: DocumentVersion, expected: number | null) {
    const state = this.ledger.documentStateOf(record.id);
    if ((state?.version ?? null) !== expected) throw new Error("Stale version: the document was saved by someone else");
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

  async openItemsFor(documentId: Id): Promise<OpenItemBalance[]> {
    return openItemBalances(this.ledger.allOpenItems().filter((i) => i.documentId === documentId), this.ledger.allJournals());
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
 * Balances worked out from the lines that name each item: the first line is
 * what the document opened; every line after it moves what is still open.
 */
export function openItemBalances(items: readonly OpenItem[], journals: readonly PostedJournal[]): OpenItemBalance[] {
  const byItem = new Map<Id, bigint[]>();
  for (const j of journals) {
    for (const l of j.lines) {
      if (l.subledgerRecordId) byItem.set(l.subledgerRecordId, [...(byItem.get(l.subledgerRecordId) ?? []), l.txAmount]);
    }
  }
  return items.map((item) => {
    const amounts = byItem.get(item.id) ?? [];
    return { item, original: amounts[0] ?? 0n, open: amounts.reduce((a, b) => a + b, 0n) };
  });
}
