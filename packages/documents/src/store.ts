import type { Id, LedgerSetup } from "@flexy/ledger";
import type { DocumentRecord, DocumentStatus, DocumentVersion } from "./model";

/**
 * What the document service reads and writes. A save writes the record and a
 * new version together, or nothing, and fails if someone else saved first.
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
  /**
   * The next number in a gapless sequence per entity and key, such as
   * entity + "INV". Approval calls this inside its own commit (slice 2).
   */
  allocateNumber(entityId: Id, key: string): Promise<number>;
}

export class InMemoryDocumentStore implements DocumentStore {
  private readonly records = new Map<Id, DocumentRecord>();
  private readonly versions = new Map<string, DocumentVersion>();
  private readonly sequences = new Map<string, number>();

  constructor(private readonly ledger: { setup(): Promise<LedgerSetup> }) {}

  setup(): Promise<LedgerSetup> { return this.ledger.setup(); }

  async loadDocument(id: Id) { const r = this.records.get(id); return r ? structuredClone(r) : undefined; }

  async loadVersion(id: Id, version: number) {
    const v = this.versions.get(`${id}#${version}`);
    return v ? structuredClone(v) : undefined;
  }

  async listDocuments(filter: { entityId?: Id; status?: DocumentStatus } = {}) {
    return [...this.records.values()]
      .filter((r) => (!filter.entityId || r.entityId === filter.entityId) && (!filter.status || r.status === filter.status))
      .map((r) => structuredClone(r));
  }

  async saveVersion(record: DocumentRecord, version: DocumentVersion, expected: number | null) {
    const current = this.records.get(record.id);
    if ((current?.currentVersion ?? null) !== expected) throw new Error("Stale version: the document was saved by someone else");
    this.versions.set(`${record.id}#${version.version}`, Object.freeze(structuredClone(version)));
    this.records.set(record.id, structuredClone(record));
  }

  async setStatus(id: Id, from: DocumentStatus, to: DocumentStatus, version: number) {
    const r = this.records.get(id);
    if (!r || r.status !== from || r.currentVersion !== version) throw new Error("Stale version: the document changed");
    this.records.set(id, { ...r, status: to });
  }

  async allocateNumber(entityId: Id, key: string) {
    const k = `${entityId}|${key}`;
    const n = (this.sequences.get(k) ?? 0) + 1;
    this.sequences.set(k, n);
    return n;
  }
}
