// The Postgres store for the posting engine (LED-14).
//
// One posting is one transaction on one connection:
//   1. BEGIN, scope row-level security to the organization
//   2. take the organization lock in shared mode (a transaction advisory lock)
//   3. lock each entity's chain row, in entity-ID order, held to COMMIT
//   4. load setup, keys and journals under those locks
//   5. run the engine's commit step against that loaded state
//   6. insert what it wrote (a trigger checks and advances each chain head),
//      update the balance cache, COMMIT
//
// Lock order, the same for every commit so none can deadlock another: the
// organization, then request keys, then each entity's chain by entity ID, then
// the audit chain, then rows: documents by ID, number sequences by entity and
// key, the one tax return, then dimension sets by ID.
//
// Unique constraints back up the locks: a duplicate request key or a second
// reversal raises 23505, which this store reports as "Unique violation".
// Plain Postgres only, so Netlify Database and Supabase both work.

import {
  InMemoryLedgerStore, inTaxEntryScope, isMonetary, normalizeDecimal, taxEntryScopeKey, withinAmountCap,
  type AuditChainHead, type AuditEntry, type BalanceRow, type ChainHead, type CommitPlan, type CommitTx, type DocumentState, type EntityChainHead, type Id, type ItemBalance, type ItemDueDate, type LedgerReader, type OpenItem, type Settlement, type TaxAuthority, type TaxCode, type TaxEntry, type TaxRegistration, type TaxReturn,
  type LedgerSetup, type LedgerStore, type PostedJournal, type PostedLine, type PostingRecord,
  type PartyRole, type Proposal, type Rate, type RevaluationJob, type RevaluationRead, type RevaluationRun, type RevaluationScope, type SetupChange, type TaxEntryScope,
} from "@flexy/ledger";
import { beginAppTransaction } from "./app-role";
import { fromJson, toJson } from "./json";
import { loadBankDetails, saveBankDetailsChange } from "./bank-details";
import { loadPartyDetails, savePartyDetails } from "./party-contacts";

/** The part of node-postgres this store uses, so tests can swap the driver. */
export interface SqlClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}
export interface SqlPool extends SqlClient {
  connect(): Promise<SqlClient & { release(err?: unknown): void }>;
}
type Row = Record<string, unknown>;

export class PgLedgerStore implements LedgerStore {
  constructor(private readonly pool: SqlPool, private readonly orgId: Id) {}

  // ---- reads outside a commit --------------------------------------------

  async setup(): Promise<LedgerSetup> {
    return this.withClient((c) => loadSetup(c, this.orgId));
  }

  async loadPosting(keyScope: string, key: string): Promise<PostingRecord | undefined> {
    return this.withClient((c) => loadPosting(c, this.orgId, keyScope, key));
  }

  async loadProposalByKey(keyScope: string, key: string): Promise<Proposal | undefined> {
    return this.withClient((c) => loadProposalByKey(c, this.orgId, keyScope, key));
  }

  async loadProposal(id: Id): Promise<Proposal | undefined> {
    return this.withClient(async (c) => {
      const { rows } = await c.query(`${PROPOSAL_SELECT} where org_id = $1 and id = $2`, [this.orgId, id]);
      return rows[0] ? toProposal(rows[0]) : undefined;
    });
  }

  async loadJournal(id: Id): Promise<PostedJournal | undefined> {
    return this.withClient(async (c) => (await loadJournals(c, this.orgId, [id]))[0]);
  }

  async loadIsReversed(journalId: Id): Promise<boolean> {
    return this.withClient(async (c) => (await reversedAmong(c, this.orgId, [journalId])).has(journalId));
  }

  async loadTaxEntriesFor(documentId: Id): Promise<TaxEntry[]> {
    return this.withClient((c) => loadTaxEntries(c, this.orgId, "and document_id = $2", [documentId]));
  }

  async loadCommand(keyScope: string, key: string): Promise<AuditEntry | undefined> {
    return this.withClient(async (c) => (await loadAudit(c, this.orgId, "and key_scope = $2 and request_key = $3", [keyScope, key]))[0]);
  }

  async loadRevaluationRuns(job: RevaluationJob, entityId: Id, periodId: Id): Promise<RevaluationRun[]> {
    return this.withClient((c) => loadRevaluationRuns(c, this.orgId, "and job = $2 and entity_id = $3 and period_id = $4", [job, entityId, periodId], () => true));
  }

  async loadRevaluationRun(id: Id): Promise<RevaluationRun | undefined> {
    return this.withClient(async (c) => (await loadRevaluationRuns(c, this.orgId, "and id = $2", [id], () => true))[0]);
  }

  /** What a revaluation run reads, in one read-only transaction: one snapshot. */
  async loadRevaluationRead(scope: RevaluationScope): Promise<RevaluationRead> {
    return this.withClient((c) => loadRevaluationRead(c, this.orgId, scope));
  }

  /** The journals of a job's runs for an entity and period that no journal reverses, in the order they posted. */
  async loadStandingRevaluationJournals(job: RevaluationJob, entityId: Id, periodId: Id): Promise<PostedJournal[]> {
    return this.withClient(async (c) => {
      const { rows } = await c.query(STANDING_REVALUATION_SQL, [this.orgId, job, entityId, periodId]);
      return (await loadJournals(c, this.orgId, rows.map((r) => str(r.id)))).sort((a, b) => a.sequenceNo - b.sequenceNo);
    });
  }

  /** Foreign-currency balances per account, layer and currency on a date: what a run reports it left alone. */
  async loadForeignBalances(entityId: Id, accountIds: readonly Id[], asOf: string): Promise<{ accountId: Id; layerId: Id; currency: string; tx: bigint; functional: bigint }[]> {
    if (!accountIds.length) return [];
    return this.withClient(async (c) => {
      const { rows } = await c.query(
        `select l.account_id, l.book_layer_id, l.tx_currency, sum(l.tx_amount)::text as tx, sum(l.functional_amount)::text as fn
           from journal_line l join entity e on e.id = l.entity_id and e.org_id = l.org_id
          where l.org_id = $1 and l.entity_id = $2 and l.account_id = any($3::uuid[]) and l.effective_date <= $4
            and l.tx_currency <> e.functional_currency
          group by l.account_id, l.book_layer_id, l.tx_currency
         having sum(l.tx_amount) <> 0 or sum(l.functional_amount) <> 0`, [this.orgId, entityId, [...accountIds], asOf]);
      return rows.map((r) => ({ accountId: str(r.account_id), layerId: str(r.book_layer_id), currency: str(r.tx_currency).trim(), tx: big(r.tx), functional: big(r.fn) }));
    });
  }

  /** Every audit entry, for the audit-chain verifier. */
  async loadAuditEntries(): Promise<AuditEntry[]> {
    return this.withClient((c) => loadAudit(c, this.orgId, "", []));
  }

  /**
   * Every audit entry and every audit chain's stored head, in one snapshot,
   * for verifyAuditChains (CTL-6). Read apart, a command committed between the
   * two reads would look like a deleted entry.
   */
  async loadAuditChains(): Promise<{ entries: AuditEntry[]; heads: AuditChainHead[] }> {
    return this.withClient(async (c) => {
      const entries = await loadAudit(c, this.orgId, "", []);
      const { rows } = await c.query(
        "select scope_entity_id, last_sequence_no, last_hash from audit_chain where org_id = $1", [this.orgId]);
      const heads = rows.map((r): AuditChainHead => ({
        scopeEntityId: opt(r.scope_entity_id), sequenceNo: Number(r.last_sequence_no), hash: str(r.last_hash),
      }));
      return { entries, heads };
    });
  }

  /**
   * Every journal, line, cache row and settlement, for the invariant checker
   * and reports. One read-only transaction, so one snapshot: a settlement
   * committed between two reads would look like an item at zero that still
   * carries value.
   */
  async reader(): Promise<LedgerReader> {
    return this.withClient(async (c) => {
      const { rows: ids } = await c.query(
        "select id from journal where org_id = $1 order by entity_id, sequence_no", [this.orgId]);
      const journals = await loadJournals(c, this.orgId, ids.map((r) => String(r.id)));
      const { rows } = await c.query(
        `select entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, unit, quantity_scale, period_id,
                tx_debit, tx_credit, functional_debit, functional_credit, reporting_debit, reporting_credit,
                quantity, line_count
           from balance_cache where org_id = $1 and ledger_version = 'actual'`, [this.orgId]);
      const cache: BalanceRow[] = rows.map((r) => ({
        entityId: str(r.entity_id), layerId: str(r.book_layer_id), accountId: str(r.account_id),
        dimensionSetId: str(r.dimension_set_id), txCurrency: str(r.tx_currency), unit: str(r.unit),
        quantityScale: Number(r.quantity_scale), periodId: str(r.period_id),
        txDebit: big(r.tx_debit), txCredit: big(r.tx_credit),
        functionalDebit: big(r.functional_debit), functionalCredit: big(r.functional_credit),
        reportingDebit: big(r.reporting_debit), reportingCredit: big(r.reporting_credit),
        quantity: big(r.quantity), lineCount: Number(r.line_count),
      }));
      const sets = await loadDimensionSets(c, this.orgId, cache.map((r) => r.dimensionSetId));
      const settlements = await loadSettlements(c, this.orgId, "", []);
      // The heads the verifier checks each chain against (LED-2), in the same snapshot as the journals.
      const { rows: headRows } = await c.query(
        "select entity_id, last_sequence_no, last_hash from entity_chain where org_id = $1", [this.orgId]);
      const heads = headRows.map((r): EntityChainHead => ({
        entityId: str(r.entity_id), sequenceNo: Number(r.last_sequence_no), hash: str(r.last_hash),
      }));
      return {
        allSettlements: () => settlements,
        allJournals: () => journals,
        chainHeads: () => heads,
        balanceRows: () => cache,
        dimensionSet: (id: string) => sets.get(id),
      };
    });
  }

  // ---- the commit --------------------------------------------------------

  async commit<T>(plan: CommitPlan, work: (tx: CommitTx) => T): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await beginAppTransaction(client, this.orgId);
      // Chart, dimension and other organization changes take the lock exclusively,
      // so no posting can read setup halfway through a change.
      const lockFn = plan.orgLock === "exclusive" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
      await client.query(`select ${lockFn}(hashtextextended($1, 0))`, [`org:${this.orgId}`]);

      // One request key names one outcome across postings and proposals
      // (LED-12). They sit in two tables, so no one unique constraint covers
      // both: hold each key for the commit instead. A second commit with the
      // same key waits here, then reads what the first one stored. Keys are
      // taken in order, and before the chains, so commits can't deadlock.
      for (const k of [...new Set(plan.keys.map((x) => JSON.stringify([this.orgId, x.keyScope, x.key])))].sort()) {
        await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`key:${k}`]);
      }

      // Lock the chains in entity-ID order so two postings can't deadlock.
      const heads = new Map<Id, ChainHead>();
      for (const entityId of [...plan.entityIds].sort()) {
        // The app role can't write a chain head (0022): this locks the row, creating it if needed.
        const { rows } = await client.query("select last_sequence_no, last_hash from lock_entity_chain($1)", [entityId]);
        heads.set(entityId, { sequenceNo: Number(rows[0]!.last_sequence_no), hash: str(rows[0]!.last_hash) });
      }

      // Lock the audit chains this commit appends to.
      const auditHeads = new Map<string, ChainHead>();
      for (const scope of plan.auditScopes ?? []) {
        const { rows } = await client.query("select last_sequence_no, last_hash from lock_audit_chain($1)", [scope ?? null]);
        auditHeads.set(scope ?? "", { sequenceNo: Number(rows[0]!.last_sequence_no), hash: str(rows[0]!.last_hash) });
      }

      // Everything the work reads, loaded under the locks.
      const setup = await loadSetup(client, this.orgId);
      const postings = new Map<string, PostingRecord>();
      const proposals = new Map<string, Proposal>();
      for (const { keyScope, key } of plan.keys) {
        const p = await loadPosting(client, this.orgId, keyScope, key);
        if (p) postings.set(keyOf(keyScope, key), p);
        const q = await loadProposalByKey(client, this.orgId, keyScope, key);
        if (q) proposals.set(keyOf(keyScope, key), q);
      }
      const journals = new Map((await loadJournals(client, this.orgId, plan.journalIds)).map((j) => [j.id, j]));
      // Documents the commit moves, locked, and the number sequences they draw from (invariant 12).
      const documents = new Map<Id, DocumentState>();
      if (plan.documentIds?.length) {
        const { rows } = await client.query(
          `select id, entity_id, status, current_version, number, to_json(journal_ids) as journal_ids, event_count
             from document where org_id = $1 and id = any($2::uuid[]) order by id for update`, [this.orgId, plan.documentIds]);
        for (const r of rows) {
          documents.set(str(r.id), {
            id: str(r.id), entityId: str(r.entity_id), status: str(r.status), version: Number(r.current_version),
            number: opt(r.number), journalIds: (r.journal_ids as string[] | null) ?? [], eventCount: Number(r.event_count),
          });
        }
      }
      const sequences = new Map<string, { entityId: Id; key: string; value: number; start: number }>();
      for (const entityId of [...new Set([...documents.values()].map((d) => d.entityId))].sort()) {
        for (const key of [...(plan.numberKeys ?? [])].sort()) {
          await client.query(
            "insert into number_sequence (org_id, entity_id, key) values ($1, $2, $3) on conflict (entity_id, key) do nothing",
            [this.orgId, entityId, key]);
          const { rows } = await client.query(
            "select last_value from number_sequence where entity_id = $1 and key = $2 for update", [entityId, key]);
          const value = Number(rows[0]!.last_value);
          sequences.set(`${entityId}\u0000${key}`, { entityId, key, value, start: value });
        }
      }
      const openItems = new Map((await loadOpenItems(client, this.orgId, plan.openItemIds ?? [])).map((i) => [i.id, i]));
      // What is open on each item, read under the entity locks taken above.
      const itemTotals = await loadItemBalances(client, this.orgId, plan.openItemIds ?? []);
      const itemOpenings = await loadItemOpenings(client, this.orgId, plan.openItemIds ?? []);
      const settlements = new Map((await loadSettlements(client, this.orgId, "and id = any($2::uuid[])", [plan.settlementIds ?? []])).map((x) => [x.id, x]));
      const released = new Set((await client.query(
        "select releases_settlement_id from settlement where org_id = $1 and releases_settlement_id = any($2::uuid[])",
        [this.orgId, plan.settlementIds ?? []])).rows.map((r) => str(r.releases_settlement_id)));
      // Which settlements own the journals this commit reverses, or the journals those reversed in turn.
      const ownable = [...new Set([...plan.journalIds, ...[...journals.values()].flatMap((j) => (j.reversesJournalId ? [j.reversesJournalId] : []))])];
      const owners = ownable.length === 0 ? [] : await loadSettlements(client, this.orgId,
        "and (difference_journal_id = any($2::uuid[]) or tax_journal_id = any($2::uuid[]))", [ownable]);
      // Whether a journal is reversed: the ones this commit reverses, and the ones its released settlements own.
      const reversed = await reversedAmong(client, this.orgId, [...new Set([...plan.journalIds,
        ...[...settlements.values()].flatMap((x) => [x.differenceJournalId, x.taxJournalId].filter((id): id is Id => id !== undefined))])]);
      // For each deposit settlement's items (LED-9): the accounts on the document behind it, and the
      // journal that opened it, with the items that journal names, to tell a deposit application.
      const documentAccounts = new Map<Id, Id[]>();
      const openingJournals = new Map<Id, PostedJournal>();
      const alsoLoaded = new Set<Id>();
      if (plan.depositItemIds?.length) {
        const { rows } = await client.query(
          `select distinct i.id as item_id, l.account_id
             from open_item i join document d on d.id = i.document_id and d.org_id = i.org_id
             join journal_line l on l.journal_id = any(d.journal_ids) and l.org_id = i.org_id
            where i.org_id = $1 and i.id = any($2::uuid[])`, [this.orgId, plan.depositItemIds]);
        for (const r of rows) documentAccounts.set(str(r.item_id), [...(documentAccounts.get(str(r.item_id)) ?? []), str(r.account_id)]);
        const { rows: first } = await client.query(
          `select distinct on (l.subledger_record_id) l.subledger_record_id as item_id, l.journal_id
             from journal_line l join journal j on j.id = l.journal_id and j.org_id = l.org_id
            where l.org_id = $1 and l.subledger_record_id = any($2::uuid[])
            order by l.subledger_record_id, j.sequence_no, l.line_no`, [this.orgId, plan.depositItemIds]);
        const loaded = new Map((await loadJournals(client, this.orgId, [...new Set(first.map((r) => str(r.journal_id)))])).map((j) => [j.id, j]));
        for (const r of first) {
          const j = loaded.get(str(r.journal_id));
          if (j) openingJournals.set(str(r.item_id), j);
        }
        const named = [...new Set([...loaded.values()].flatMap((j) => j.lines.flatMap((l) => (l.subledgerRecordId ? [l.subledgerRecordId] : []))))]
          .filter((id) => !(plan.openItemIds ?? []).includes(id));
        for (const item of await loadOpenItems(client, this.orgId, named)) openItems.set(item.id, item);
        for (const [id, o] of await loadItemOpenings(client, this.orgId, named)) itemOpenings.set(id, o);
        for (const id of named) alsoLoaded.add(id);
      }
      // Tax entries a return files, and returns a commit files or pays, read under the entity lock.
      const filedEntries = new Map<Id, Id>();
      const existingEntries = new Set<Id>();
      const entryEntity = new Map<Id, Id>();
      const reportedTo = new Map<Id, Set<string>>();
      const storedEntries = new Map<Id, TaxEntry>();
      if (plan.taxEntryIds?.length) {
        for (const e of await loadTaxEntries(client, this.orgId, "and id = any($2::uuid[])", [plan.taxEntryIds])) storedEntries.set(e.id, e);
        const { rows } = await client.query(
          `select e.id, e.entity_id, r.return_id from tax_entry e left join tax_return_entry r on r.entry_id = e.id
            where e.org_id = $1 and e.id = any($2::uuid[])`, [this.orgId, plan.taxEntryIds]);
        for (const r of rows) {
          existingEntries.add(str(r.id));
          entryEntity.set(str(r.id), str(r.entity_id));
          if (r.return_id) filedEntries.set(str(r.id), str(r.return_id));
        }
        const { rows: reported } = await client.query(
          "select entry_id, authority from tax_return_reported where org_id = $1 and entry_id = any($2::uuid[])", [this.orgId, plan.taxEntryIds]);
        for (const r of reported) reportedTo.set(str(r.entry_id), (reportedTo.get(str(r.entry_id)) ?? new Set<string>()).add(str(r.authority)));
      }
      // The entries a return being filed is built from (inTaxEntryScope), counted under the entity's chain lock.
      const entryCounts = new Map<string, number>();
      for (const scope of plan.taxEntryScopes ?? []) {
        const { rows } = await client.query(
          `select count(*)::int as n from tax_entry where org_id = $1 and entity_id = $2 and tax_date <= $3 and not not_yet_due
             and (authority is null or authority = any($4::text[]))`, [this.orgId, scope.entityId, scope.to, [...scope.authorities]]);
        entryCounts.set(taxEntryScopeKey(scope), Number(rows[0]!.n));
      }
      const returns = new Map((await loadTaxReturns(client, this.orgId, "and id = any($2::uuid[]) for update", [plan.taxReturnIds ?? []])).map((r) => [r.id, r]));
      // Which return carried each of those returns' credit, read after their rows are locked.
      const carriedInto = new Map<Id, Id>();
      if (plan.taxReturnIds?.length) {
        const { rows } = await client.query(
          "select carried_return_id, return_id from tax_return_carried where org_id = $1 and carried_return_id = any($2::uuid[])", [this.orgId, plan.taxReturnIds]);
        for (const r of rows) carriedInto.set(str(r.carried_return_id), str(r.return_id));
      }
      // A revaluation run's scope (LED-9): its runs, the plan's run in full, which of their journals still
      // stand, and what the run reads, all under the entity's lock, which every posting to it takes.
      const rv = plan.revaluation;
      const runs = rv ? await loadRevaluationRuns(client, this.orgId, "and job = $2 and entity_id = $3 and period_id = $4", [rv.job, rv.entityId, rv.periodId], (id) => id === rv.runId) : [];
      const standing = rv ? (await client.query(STANDING_REVALUATION_SQL, [this.orgId, rv.job, rv.entityId, rv.periodId]))
        .rows.map((r) => ({ journalId: str(r.id), runId: str(r.source_id) })) : [];
      const read = rv ? await loadRevaluationRead(client, this.orgId, rv) : undefined;
      // A balances run's other periods: the latest run of each, and how many of its parts have posted.
      const elsewhere = rv?.job === "revaluation.balances" ? (await client.query(
        `select r.period_id, p.end_date::text as end_date, r.run_number, r.parts,
                (select count(distinct j.posting_id) from journal j
                  where j.org_id = r.org_id and j.entity_id = r.entity_id and j.journal_type = 'revaluation'
                    and j.source_type = r.job and j.source_id = r.id::text) as posted
           from revaluation_run r join fiscal_period p on p.id = r.period_id and p.org_id = r.org_id
          where r.org_id = $1 and r.job = $2 and r.entity_id = $3 and r.period_id <> $4
            and r.run_number = (select max(x.run_number) from revaluation_run x
                                 where x.org_id = r.org_id and x.job = r.job and x.entity_id = r.entity_id and x.period_id = r.period_id)`,
        [this.orgId, rv.job, rv.entityId, rv.periodId])).rows.map((r) => ({
        periodId: str(r.period_id), periodEnd: str(r.end_date), runNumber: Number(r.run_number), parts: Number(r.parts), postedParts: Number(r.posted),
      })) : [];
      const addedRuns: RevaluationRun[] = [];
      const scoped = (): RevaluationScope => {
        if (!rv) throw new Error("The commit plan has no revaluation scope");
        return rv;
      };

      const commands = new Map<string, AuditEntry>();
      if (plan.commandKey) {
        const [prior] = await loadAudit(client, this.orgId, "and key_scope = $2 and request_key = $3",
          [plan.commandKey.keyScope, plan.commandKey.key]);
        if (prior) commands.set(keyOf(prior.keyScope, prior.key), prior);
      }
      const targetAudit = new Map<string, AuditEntry[]>();
      for (const t of plan.auditTargets ?? []) {
        targetAudit.set(keyOf(t.targetType, t.targetId),
          await loadAudit(client, this.orgId, "and target_type = $2 and target_id = $3", [t.targetType, t.targetId]));
      }

      // Run the engine's commit step, collecting its writes.
      const writes = {
        postings: [] as PostingRecord[],
        journals: [] as PostedJournal[],
        texts: [] as { digest: string; salt: string; body: string }[],
        proposals: [] as Proposal[],
        audit: [] as AuditEntry[],
        setup: [] as SetupChange[],
        documents: new Map<Id, DocumentState>(),
        versions: [] as { documentId: Id; version: number; payload: unknown }[],
        openItems: [] as OpenItem[],
        dueDates: [] as ItemDueDate[],
        settlements: [] as Settlement[],
        taxEntries: [] as TaxEntry[],
        returns: [] as TaxReturn[],
        reported: [] as { returnId: Id; entryId: Id; authority: string }[],
        paid: [] as { id: Id; postingId: Id }[],
        runs: [] as RevaluationRun[],
      };
      const tx: CommitTx = Object.assign(Object.create(setup) as LedgerSetup, {
        findPosting: (keyScope: string, key: string) => postings.get(keyOf(keyScope, key)),
        findProposalByKey: (keyScope: string, key: string) => proposals.get(keyOf(keyScope, key)),
        chainHead: (entityId: Id) => {
          const h = heads.get(entityId);
          if (!h) throw new Error(`Entity ${entityId} was not locked for this commit`);
          return h;
        },
        isReversed: (id: Id) => reversed.has(id),
        journal: (id: Id) => journals.get(id),
        insertPosting: (record: PostingRecord) => {
          postings.set(keyOf(record.keyScope, record.key), record);
          writes.postings.push(record);
        },
        appendJournal: (j: PostedJournal) => {
          const head = heads.get(j.entityId);
          if (!head || j.sequenceNo !== head.sequenceNo + 1 || j.prevHash !== head.hash) {
            throw new Error("Chain violation: journal does not extend the entity's chain");
          }
          if (j.lines.some((l) => ![l.txAmount, l.functionalAmount, l.reportingAmount, l.quantity ?? 0n].every(withinAmountCap))) {
            throw new Error("Amount out of range: a line is above the amount cap");
          }
          if (j.reversesJournalId) {
            if (reversed.has(j.reversesJournalId)) throw new Error("Unique violation: journal already reversed");
            reversed.add(j.reversesJournalId);
          }
          heads.set(j.entityId, { sequenceNo: j.sequenceNo, hash: j.hash });
          writes.journals.push(j);
        },
        storeText: (digest: string, salt: string, body: string) => { writes.texts.push({ digest, salt, body }); },
        saveProposal: (p: Proposal) => { writes.proposals.push(p); },
        findCommand: (keyScope: string, key: string) => commands.get(keyOf(keyScope, key)),
        auditOf: (targetType: string, targetId: Id) => {
          const entries = targetAudit.get(keyOf(targetType, targetId));
          if (!entries) throw new Error(`Not in the commit plan: audit of ${targetType} ${targetId}`);
          return entries;
        },
        auditHead: (scope: Id | undefined) => {
          const h = auditHeads.get(scope ?? "");
          if (!h) throw new Error("That audit chain was not locked for this commit");
          return h;
        },
        appendAudit: (a: AuditEntry) => {
          const head = auditHeads.get(a.scopeEntityId ?? "");
          if (!head || a.sequenceNo !== head.sequenceNo + 1 || a.prevHash !== head.hash) {
            throw new Error("Chain violation: audit entry does not extend its chain");
          }
          auditHeads.set(a.scopeEntityId ?? "", { sequenceNo: a.sequenceNo, hash: a.hash });
          commands.set(keyOf(a.keyScope, a.key), a);
          writes.audit.push(a);
        },
        applySetup: (change: SetupChange) => { writes.setup.push(change); },
        documentState: (id: Id) => documents.get(id),
        setDocumentState: (state: DocumentState) => {
          if (!documents.has(state.id)) throw new Error("That document was not locked for this commit");
          documents.set(state.id, state);
          writes.documents.set(state.id, state);
        },
        saveDocumentVersion: (documentId: Id, version: number, payload: unknown) => {
          if (!documents.has(documentId)) throw new Error("That document was not locked for this commit");
          writes.versions.push({ documentId, version, payload });
        },
        allocateNumber: (entityId: Id, key: string) => {
          const seq = sequences.get(`${entityId}\u0000${key}`);
          if (!seq) throw new Error("That number sequence was not locked for this commit");
          seq.value += 1;
          return seq.value;
        },
        openItem: (id: Id) => openItems.get(id),
        addOpenItem: (item: OpenItem) => {
          if (openItems.has(item.id)) throw new Error("Unique violation: open item");
          openItems.set(item.id, item);
          writes.openItems.push(item);
        },
        setItemDueDate: (change: ItemDueDate) => {
          const item = openItems.get(change.itemId);
          if (!item?.documentId || !documents.has(item.documentId)) throw new Error("That item's document was not locked for this commit");
          writes.dueDates.push(change);
        },
        itemBalance: (id: Id): ItemBalance => {
          if (!(plan.openItemIds ?? []).includes(id)) throw new Error("That open item was not loaded for this commit");
          return { ...(itemTotals.get(id) ?? { tx: 0n, functional: 0n }) };
        },
        itemOpening: (id: Id): bigint => {
          if (!(plan.openItemIds ?? []).includes(id) && !alsoLoaded.has(id)) throw new Error("That open item was not loaded for this commit");
          return itemOpenings.get(id) ?? 0n;
        },
        settlement: (id: Id) => settlements.get(id),
        isReleased: (id: Id) => released.has(id),
        documentAccounts: (itemId: Id) => documentAccounts.get(itemId) ?? [],
        openingJournal: (itemId: Id) => openingJournals.get(itemId),
        settlementsOwning: (journalId: Id) => owners.filter((x) => x.differenceJournalId === journalId || x.taxJournalId === journalId),
        addTaxEntry: (e: TaxEntry) => {
          writes.taxEntries.push(e); existingEntries.add(e.id); entryEntity.set(e.id, e.entityId);
          for (const scope of plan.taxEntryScopes ?? []) {
            const k = taxEntryScopeKey(scope);
            if (inTaxEntryScope(e, scope)) entryCounts.set(k, entryCounts.get(k)! + 1);
          }
        },
        filedIn: (entryId: Id) => filedEntries.get(entryId),
        reportedTo: (entryId: Id) => reportedTo.get(entryId) ?? new Set<string>(),
        taxEntryExists: (entryId: Id) => existingEntries.has(entryId),
        taxEntry: (entryId: Id) => storedEntries.get(entryId) ?? writes.taxEntries.find((e) => e.id === entryId),
        taxEntryEntity: (entryId: Id) => entryEntity.get(entryId),
        taxEntryCount: (scope: TaxEntryScope) => {
          const n = entryCounts.get(taxEntryScopeKey(scope));
          if (n === undefined) throw new Error(`Tax entries of entity ${scope.entityId} to ${scope.to} were not counted for this commit`);
          return n;
        },
        taxReturn: (id: Id) => returns.get(id),
        carriedInto: (returnId: Id) => carriedInto.get(returnId),
        addTaxReturn: (r: TaxReturn) => {
          if (returns.has(r.id)) throw new Error("Unique violation: tax return already filed");
          for (const c of r.carriedReturnIds ?? []) {
            if (carriedInto.has(c)) throw new Error("Unique violation: that return's credit is already carried");
            carriedInto.set(c, r.id);
          }
          for (const e of r.entryIds) {
            if (filedEntries.has(e)) throw new Error("Unique violation: tax entry already filed");
            filedEntries.set(e, r.id);
          }
          // One row per entry and authority it is reported to; the table's unique key backs this up.
          for (const e of r.reportedEntryIds ?? []) {
            const had = reportedTo.get(e) ?? new Set<string>();
            const to = r.reportedAuthorities?.[e] ?? r.authorities;
            if (to.some((a) => had.has(a))) throw new Error("Unique violation: tax entry already reported to that authority");
            for (const a of to) writes.reported.push({ returnId: r.id, entryId: e, authority: a });
            reportedTo.set(e, new Set([...had, ...to]));
          }
          returns.set(r.id, r);
          writes.returns.push(r);
        },
        markTaxReturnPaid: (id: Id, postingId: Id) => {
          const r = returns.get(id);
          if (!r || r.status !== "filed") throw new Error("Unique violation: return already paid");
          returns.set(id, { ...r, status: "paid", remittancePostingId: postingId });
          writes.paid.push({ id, postingId });
        },
        revaluationRuns: () => { scoped(); return [...runs, ...addedRuns].map((r) => ({ id: r.id, runNumber: r.runNumber })); },
        revaluationRun: (id: Id) => addedRuns.find((r) => r.id === id) ?? (id === scoped().runId ? runs.find((r) => r.id === id) : undefined),
        standingRevaluationJournals: () => { scoped(); return standing; },
        revaluationRead: () => { scoped(); return read!; },
        revaluationRunsElsewhere: () => { scoped(); return elsewhere; },
        addRevaluationRun: (run: RevaluationRun) => {
          if ([...runs, ...addedRuns].some((r) => r.id === run.id || r.runNumber === run.runNumber)) throw new Error("Unique violation: revaluation run");
          addedRuns.push(run);
          writes.runs.push(run);
        },
        addSettlement: (st: Settlement) => {
          if (settlements.has(st.id)) throw new Error("Unique violation: settlement already exists");
          if (st.releasesSettlementId) {
            if (released.has(st.releasesSettlementId)) throw new Error("Unique violation: settlement already released");
            released.add(st.releasesSettlementId);
          }
          settlements.set(st.id, st);
          writes.settlements.push(st);
        },
      });

      const result = work(tx);

      // Write it all. The posting row goes first: its unique key is the
      // backstop for two requests with the same key.
      for (const p of writes.postings) await insertPosting(client, this.orgId, p);
      for (const t of writes.texts) {
        await client.query("insert into journal_text (digest, org_id, salt, body) values ($1, $2, $3, $4)",
          [t.digest, this.orgId, t.salt, t.body]);
      }
      // Open items go before the lines that name them.
      for (const i of writes.openItems) {
        await client.query(
          `insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, document_id, due_date,
                                  opened_on, kind, reference)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [i.id, this.orgId, i.entityId, i.partyId, i.controlAccountId, i.subledger, i.currency, i.documentId ?? null,
           i.dueDate ?? null, i.openedOn, i.kind ?? null, i.reference ?? null]);
      }
      // Rows two commits can share go in by ID, after the organization and chain locks.
      await insertDimensionSets(client, this.orgId, writes.journals);
      for (const j of writes.journals) await insertJournal(client, this.orgId, j);
      for (const e of writes.taxEntries) {
        await client.query(
          `insert into tax_entry (id, org_id, entity_id, document_id, posting_id, journal_id, line_no, tax_code, component_id, authority,
                                  direction, kind, rate, currency, base, tax, non_recoverable, tax_date, boxes, not_yet_due, base_group, functional_base)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20, $21, $22)`,
          [e.id, this.orgId, e.entityId, e.documentId ?? null, e.postingId, e.journalId ?? null, e.journalId ? e.lineNo ?? null : null, e.taxCode,
           e.componentId ?? null, e.authority ?? null, e.direction, e.kind, e.rate ?? null, e.currency, String(e.base), String(e.tax),
           e.nonRecoverable === undefined ? null : String(e.nonRecoverable), e.taxDate, e.boxes ? toJson(e.boxes) : null, e.notYetDue === true, e.baseGroup ?? null,
           e.functionalBase === undefined ? null : String(e.functionalBase)]);
      }
      for (const r of writes.returns) {
        await client.query(
          `insert into tax_return (id, org_id, entity_id, authorities, period_from, period_to, status, amount_due, figures, filed_by, filed_on, reference, registration_id)
           values ($1, $2, $3, $4::text[], $5, $6, 'filed', $7, $8::jsonb, $9, $10, $11, $12)`,
          [r.id, this.orgId, r.entityId, [...r.authorities], r.from, r.to, String(r.amountDue), JSON.stringify(r.figures), r.filedBy, r.filedOn, r.reference ?? null,
           r.registrationId ?? null]);
        for (const e of r.entryIds) {
          await client.query("insert into tax_return_entry (entry_id, return_id, org_id) values ($1, $2, $3)", [e, r.id, this.orgId]);
        }
        for (const c of r.carriedReturnIds ?? []) {
          await client.query("insert into tax_return_carried (carried_return_id, return_id, org_id) values ($1, $2, $3)", [c, r.id, this.orgId]);
        }

      }
      for (const x of writes.reported) {
        await client.query("insert into tax_return_reported (return_id, entry_id, authority, org_id) values ($1, $2, $3, $4)", [x.returnId, x.entryId, x.authority, this.orgId]);
      }
      for (const p of writes.paid) {
        await client.query("update tax_return set status = 'paid', remittance_posting_id = $3 where org_id = $1 and id = $2", [this.orgId, p.id, p.postingId]);
      }
      // Settlements after the journals their currency differences point to.
      for (const st of writes.settlements) {
        await client.query(
          `insert into settlement (id, org_id, entity_id, type, debit_item_id, credit_item_id, amount, functional_amount,
                                   settlement_date, releases_settlement_id, posting_id, difference_journal_id, recorded_at, tax_journal_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [st.id, this.orgId, st.entityId, st.type, st.debitItemId, st.creditItemId, String(st.amount), String(st.functionalAmount),
           st.date, st.releasesSettlementId ?? null, st.postingId, st.differenceJournalId ?? null, st.recordedAt, st.taxJournalId ?? null]);
      }
      // After the posting that starts each run.
      for (const run of writes.runs) await insertRevaluationRun(client, this.orgId, run);
      for (const seq of sequences.values()) {
        if (seq.value !== seq.start) {
          await client.query("update number_sequence set last_value = $3 where entity_id = $1 and key = $2",
            [seq.entityId, seq.key, seq.value]);
        }
      }
      for (const v of writes.versions) await insertDocumentVersion(client, this.orgId, v.documentId, v.version, v.payload);
      // After the versions they name. The primary key refuses a second change for one version.
      for (const d of writes.dueDates) {
        await client.query(
          `insert into open_item_due_date (item_id, document_id, document_version, org_id, due_date, posting_id, recorded_at)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [d.itemId, openItems.get(d.itemId)!.documentId, d.documentVersion, this.orgId, d.dueDate ?? null, d.postingId, d.recordedAt]);
      }
      for (const d of writes.documents.values()) {
        await client.query(
          `update document set status = $3, number = $4, journal_ids = $5::uuid[], event_count = $6, current_version = $7
            where org_id = $1 and id = $2`, [this.orgId, d.id, d.status, d.number ?? null, [...d.journalIds], d.eventCount, d.version]);
      }
      // The chain heads move with each journal and audit row: a trigger checks the
      // sequence and the previous hash, then advances the head (0022).
      try {
        await upsertBalances(client, this.orgId, writes.journals);
      } catch (e) {
        // Only here is a number out of range (22003) a balance total past what
        // a bigint holds (LED-14). Anywhere else it is raised as it is.
        if (isPgError(e) && e.code === "22003") throw new Error(`Balance out of range: ${e.message}`, { cause: e });
        throw e;
      }
      for (const p of writes.proposals) await saveProposal(client, this.orgId, p);
      for (const change of writes.setup) await applySetup(client, this.orgId, change);
      for (const a of writes.audit) await insertAudit(client, this.orgId, a);

      await client.query("commit");
      return result;
    } catch (e) {
      try { await client.query("rollback"); } catch { broken = true; }
      if (isPgError(e) && e.code === "23505") {
        // A constraint with no name here guards the store's own promises (a chain
        // sequence number, a journal hash, a document number). That isn't a
        // duplicate the caller sent: raise it as it is.
        const what = e.constraint ? UNIQUE_SUBJECTS[e.constraint] : undefined;
        if (what === undefined) throw e;
        throw new Error(`Unique violation: ${what}`, { cause: e });
      }
      // A line above the cap (0018); the check in appendJournal refuses it first.
      // The transaction is rolled back, so nothing is left behind (LED-9).
      if (isPgError(e) && e.code === "23514" && e.constraint === "journal_line_amount_cap") {
        throw new Error(`Amount out of range: ${e.message}`, { cause: e });
      }
      throw e;
    } finally {
      client.release(broken ? true : undefined);
    }
  }

  private async withClient<T>(fn: (c: SqlClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    let broken = false;
    try {
      await beginAppTransaction(c, this.orgId, true);
      const r = await fn(c);
      await c.query("commit");
      return r;
    } catch (e) {
      try { await c.query("rollback"); } catch { broken = true; }
      throw e;
    } finally {
      c.release(broken ? true : undefined);
    }
  }
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

/** Loads the organization's setup into an in-memory snapshot the engine reads. */
export async function loadSetup(c: SqlClient, orgId: Id): Promise<InMemoryLedgerStore> {
  const q = async (sql: string) => (await c.query(sql, [orgId])).rows;
  const [org] = await q("select id, name, reporting_currency from organization where id = $1");
  if (!org) throw new Error(`No organization ${orgId}`);
  const s = new InMemoryLedgerStore({ id: str(org.id), name: str(org.name), reportingCurrency: str(org.reporting_currency) });

  for (const r of (await c.query("select code, minor_scale from currency")).rows) {
    s.addCurrency({ code: str(r.code), minorScale: Number(r.minor_scale) });
  }
  for (const r of await q("select id, kind, name, owner_principal_id, to_json(roles) as roles from principal where org_id = $1")) {
    s.addPrincipal({ id: str(r.id), kind: r.kind as never, name: str(r.name), ownerPrincipalId: opt(r.owner_principal_id), roles: r.roles as string[] });
  }
  for (const r of await q("select id, name, kind, start_month from fiscal_calendar where org_id = $1")) {
    s.addCalendar({ id: str(r.id), name: str(r.name), kind: r.kind as never, startMonth: Number(r.start_month) });
  }
  for (const r of await q("select id, code, kind from book_layer where org_id = $1 order by kind = 'base' desc, code")) {
    s.addLayer({ id: str(r.id), code: str(r.code), kind: r.kind as never });
  }
  for (const r of await q(`select b.id, b.code, coalesce(json_agg(m.layer_id) filter (where m.layer_id is not null), '[]') as layers
                             from book b left join book_layer_member m on m.org_id = b.org_id and m.book_id = b.id
                            where b.org_id = $1 group by b.id, b.code`)) {
    s.addBook({ id: str(r.id), code: str(r.code), layerIds: r.layers as string[] });
  }
  for (const r of await q(`select id, code, name, kind, functional_currency, fiscal_calendar_id, rounding_account_id, realized_fx_account_id,
                                  unrealized_fx_account_id
                             from entity where org_id = $1`)) {
    s.addEntity({
      id: str(r.id), code: str(r.code), name: str(r.name), kind: r.kind as never,
      functionalCurrency: str(r.functional_currency), calendarId: str(r.fiscal_calendar_id),
      roundingAccountId: str(r.rounding_account_id ?? ""), realizedFxAccountId: opt(r.realized_fx_account_id),
      unrealizedFxAccountId: opt(r.unrealized_fx_account_id),
    });
  }
  const rules = new Map<string, Record<string, "required" | "optional" | "not_allowed">>();
  for (const r of await q(`select r.account_id, r.dimension_id, r.rule from account_dimension_rule r
                             join account a on a.org_id = r.org_id and a.id = r.account_id where r.org_id = $1 and r.entity_id is null`)) {
    const m = rules.get(str(r.account_id)) ?? {};
    m[str(r.dimension_id)] = r.rule as never;
    rules.set(str(r.account_id), m);
  }
  for (const r of await q(`select a.id, a.code, a.name, a.account_type, a.parent_id, a.control_subledger, a.fixed_currency,
                                  a.statistical, a.monetary, a.monetary_chosen, a.detail_type, a.active_from::text, a.active_to::text, a.locked_from::text, a.version,
                                  (select json_agg(e.entity_id) from account_entity e where e.org_id = a.org_id and e.account_id = a.id) as entity_ids
                             from account a where a.org_id = $1`)) {
    s.addAccount({
      id: str(r.id), code: str(r.code), name: str(r.name), type: r.account_type as never,
      detailType: opt(r.detail_type), parentId: opt(r.parent_id), controlSubledger: opt(r.control_subledger), fixedCurrency: opt(r.fixed_currency),
      statistical: r.statistical === true, activeFrom: str(r.active_from), activeTo: opt(r.active_to),
      lockedFrom: opt(r.locked_from), entityIds: (r.entity_ids as string[] | null) ?? undefined,
      // The flag as someone set it; unset, the account's kind decides (isMonetary).
      dimensionRules: rules.get(str(r.id)) ?? {}, monetary: r.monetary_chosen === true ? r.monetary === true : undefined, version: Number(r.version),
    });
  }
  for (const r of await q(`select id, code, name, balancing, balancing_from::text, due_from_account_id, due_to_account_id
                             from dimension where org_id = $1`)) {
    s.addDimension({
      id: str(r.id), code: str(r.code), name: str(r.name), balancing: r.balancing === true,
      balancingFrom: opt(r.balancing_from), dueFromAccountId: opt(r.due_from_account_id), dueToAccountId: opt(r.due_to_account_id),
    });
  }
  for (const r of await q(`select id, dimension_id, code, name, active_from::text, active_to::text, accepts_postings, version
                             from dimension_value where org_id = $1`)) {
    s.addDimensionValue({
      id: str(r.id), dimensionId: str(r.dimension_id), code: str(r.code), name: str(r.name),
      activeFrom: str(r.active_from), activeTo: opt(r.active_to), acceptsPostings: r.accepts_postings === true,
      version: Number(r.version),
    });
  }
  s.addPeriods((await q(`select id, calendar_id, fiscal_year, period_number, kind, start_date::text, end_date::text
                           from fiscal_period where org_id = $1`)).map((r) => ({
    id: str(r.id), calendarId: str(r.calendar_id), fiscalYear: Number(r.fiscal_year), number: Number(r.period_number),
    kind: r.kind as never, start: str(r.start_date), end: str(r.end_date),
  })));
  for (const r of await q("select entity_id, period_id, module, book_layer_id, status, lock_holder, lock_epoch from period_status where org_id = $1")) {
    s.setPeriodStatus(str(r.entity_id), str(r.period_id), r.status as never, str(r.module), str(r.book_layer_id), opt(r.lock_holder), Number(r.lock_epoch));
  }
  for (const r of await q(`select id, entity_id, period_id, module, book_layer_id, status, reason, requested_by, lock_holder_id, lock_epoch, state, decided_by
                             from reopen_request where org_id = $1`)) {
    s.addReopenRequest({
      id: str(r.id), entityId: str(r.entity_id), periodId: str(r.period_id), module: str(r.module), layerId: str(r.book_layer_id),
      status: r.status as never, reason: str(r.reason), requestedBy: str(r.requested_by), lockHolderId: str(r.lock_holder_id),
      lockEpoch: Number(r.lock_epoch), state: r.state as never, decidedBy: opt(r.decided_by),
    });
  }
  for (const r of await q(`select from_currency, to_currency, rate_date::text, rate_type, rate::text, source
                             from currency_rate where org_id = $1`)) {
    s.addRate({
      from: str(r.from_currency), to: str(r.to_currency), date: str(r.rate_date), type: r.rate_type as never,
      rate: normalizeDecimal(str(r.rate)), source: str(r.source),
    });
  }
  // Every revision, oldest first: the latest on a date stands, and one with no rate withdraws it (DOC-15).
  for (const r of await q(`select entity_id, unit, currency, rate::text, valid_from::text, revision, reason
                             from mileage_rate where org_id = $1 order by valid_from, revision`)) {
    s.addMileageRate({
      entityId: str(r.entity_id), unit: r.unit as never, currency: str(r.currency), from: str(r.valid_from), revision: Number(r.revision),
      ...(r.rate === null ? {} : { rate: normalizeDecimal(str(r.rate)) }), ...(r.reason === null ? {} : { reason: str(r.reason) }),
    });
  }
  // Tax codes, authorities and registrations in one round trip: every posting reads setup more than once (LED-15).
  const [tax] = await q(`select
      (select coalesce(json_agg(json_build_object('code', code, 'name', name, 'kind', kind, 'components', components::text, 'version', version)), '[]')
         from tax_code where org_id = $1) as codes,
      (select coalesce(json_agg(json_build_object('code', code, 'name', name, 'level', level, 'parent_code', parent_code, 'currency', currency,
              'version', version)), '[]')
         from tax_authority where org_id = $1) as authorities,
      (select coalesce(json_agg(json_build_object('id', id, 'entity_id', entity_id, 'authority', authority, 'number', number, 'valid_from', valid_from::text,
              'valid_to', valid_to::text, 'filing_frequency', filing_frequency, 'due_on', due_on, 'not_yet_due_account_id', not_yet_due_account_id,
              'version', version)), '[]')
         from tax_registration where org_id = $1) as registrations`);
  const rowsOf = (v: unknown) => v as Record<string, unknown>[];
  for (const r of rowsOf(tax!.codes)) {
    s.addTaxCode(str(r.code), { name: str(r.name), kind: str(r.kind) as TaxCode["kind"], components: fromJson(str(r.components)), version: Number(r.version) });
  }
  for (const r of rowsOf(tax!.authorities)) {
    s.addTaxAuthority({
      code: str(r.code), name: str(r.name), level: opt(r.level) as TaxAuthority["level"], parent: opt(r.parent_code),
      currency: opt(r.currency)?.trim(), version: Number(r.version),
    });
  }
  for (const r of rowsOf(tax!.registrations)) {
    s.addTaxRegistration({
      id: str(r.id), entityId: str(r.entity_id), authority: str(r.authority), number: opt(r.number), validFrom: str(r.valid_from), validTo: opt(r.valid_to),
      filingFrequency: opt(r.filing_frequency) as TaxRegistration["filingFrequency"], dueOn: r.due_on as TaxRegistration["dueOn"],
      notYetDueAccountId: opt(r.not_yet_due_account_id), version: Number(r.version),
    });
  }
  for (const r of await q("select code, account_id from account_code_history where org_id = $1")) {
    s.reserveCode(str(r.code), str(r.account_id));
  }
  const roles = new Map<string, PartyRole[]>();
  for (const r of await q(`select party_id, role, control_account_id, terms_days, currency, default_account_id, default_tax_code,
                                  default_dimensions, principal_id, no_sign_in from party_role where org_id = $1 order by role`)) {
    const list = roles.get(str(r.party_id)) ?? [];
    const dims = r.default_dimensions as Record<string, string>;
    list.push({
      role: r.role as PartyRole["role"], controlAccountId: str(r.control_account_id), termsDays: Number(r.terms_days),
      currency: opt(r.currency), defaultAccountId: opt(r.default_account_id), defaultTaxCode: opt(r.default_tax_code),
      defaultDimensions: Object.keys(dims).length ? dims : undefined, principalId: opt(r.principal_id),
      ...(r.no_sign_in === true ? { noSignIn: true } : {}),
    });
    roles.set(str(r.party_id), list);
  }
  const details = await loadPartyDetails(q);
  for (const r of await q("select id, name, tax_id, email, parent_id, archived, version from party where org_id = $1")) {
    s.addParty({
      id: str(r.id), name: str(r.name), roles: roles.get(str(r.id)) ?? [], taxId: opt(r.tax_id), email: opt(r.email),
      contacts: details.contacts.get(str(r.id)) ?? [], addresses: details.addresses.get(str(r.id)) ?? [],
      defaultRecipients: details.defaultRecipients.get(str(r.id)) ?? {},
      parentId: opt(r.parent_id), archived: r.archived === true, version: Number(r.version),
    });
  }
  // Payment details and their change requests (CTL-7): a payment's commit reads its party's hold from here.
  await loadBankDetails(q, s);
  for (const r of await q(`select id, code, name, unit, sale_price::text, purchase_price::text, currency, income_account_id,
                                  expense_account_id, sales_tax_code, purchase_tax_code, tracked, archived, version
                             from item where org_id = $1`)) {
    s.addItem({
      id: str(r.id), code: str(r.code), name: str(r.name), unit: str(r.unit),
      salePrice: r.sale_price === null ? undefined : trimPrice(str(r.sale_price)),
      purchasePrice: r.purchase_price === null ? undefined : trimPrice(str(r.purchase_price)),
      currency: str(r.currency), incomeAccountId: opt(r.income_account_id), expenseAccountId: opt(r.expense_account_id),
      salesTaxCode: opt(r.sales_tax_code), purchaseTaxCode: opt(r.purchase_tax_code), tracked: r.tracked === true,
      archived: r.archived === true, version: Number(r.version),
    });
  }
  return s;
}

// ---------------------------------------------------------------------------
// Postings, proposals and journals
// ---------------------------------------------------------------------------

async function loadPosting(c: SqlClient, orgId: Id, keyScope: string, key: string): Promise<PostingRecord | undefined> {
  const { rows } = await c.query(
    `select id, key_scope, request_key, request_hash, principal_id, result,
            to_char(committed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as committed_at
       from posting where org_id = $1 and key_scope = $2 and request_key = $3`, [orgId, keyScope, key]);
  const r = rows[0];
  if (!r) return undefined;
  return {
    id: str(r.id), keyScope: str(r.key_scope), key: str(r.request_key), requestHash: str(r.request_hash),
    principalId: str(r.principal_id), journalIds: (r.result as { journalIds: string[] }).journalIds,
    committedAt: str(r.committed_at), response: (r.result as { response?: PostingRecord["response"] }).response,
  };
}

async function insertPosting(c: SqlClient, orgId: Id, p: PostingRecord): Promise<void> {
  await c.query(
    `insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, committed_at, result)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [p.id, orgId, p.keyScope, p.key, p.requestHash, p.principalId, p.committedAt, JSON.stringify({ journalIds: p.journalIds, response: p.response })]);
}

const PROPOSAL_SELECT = `select id, key_scope, request_key, request_hash, request::text as request, snapshot_hash,
                                proposed_by, status, to_json(approved_by) as approved_by from proposal`;

async function loadProposalByKey(c: SqlClient, orgId: Id, keyScope: string, key: string): Promise<Proposal | undefined> {
  const { rows } = await c.query(
    `${PROPOSAL_SELECT} where org_id = $1 and key_scope = $2 and request_key = $3 and status in ('waiting', 'posted')`,
    [orgId, keyScope, key]);
  return rows[0] ? toProposal(rows[0]) : undefined;
}

function toProposal(r: Row): Proposal {
  return {
    id: str(r.id), keyScope: str(r.key_scope), key: str(r.request_key), requestHash: str(r.request_hash),
    request: fromJson(str(r.request)), snapshotHash: str(r.snapshot_hash), proposedBy: str(r.proposed_by),
    status: r.status as Proposal["status"], approvedBy: r.approved_by as string[],
  };
}

async function saveProposal(c: SqlClient, orgId: Id, p: Proposal): Promise<void> {
  await own(c, "proposal", `insert into proposal (id, org_id, key_scope, request_key, request_hash, request, snapshot_hash, proposed_by, status, approved_by)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::uuid[])
     on conflict (id) do update set status = excluded.status, approved_by = excluded.approved_by, updated_at = now()
         where proposal.org_id = excluded.org_id`,
    [p.id, orgId, p.keyScope, p.key, p.requestHash, toJson(p.request), p.snapshotHash, p.proposedBy, p.status, p.approvedBy]);
}

async function reversedAmong(c: SqlClient, orgId: Id, ids: readonly Id[]): Promise<Set<Id>> {
  if (ids.length === 0) return new Set();
  const { rows } = await c.query(
    "select reverses_journal_id from journal where org_id = $1 and reverses_journal_id = any($2::uuid[])", [orgId, ids]);
  return new Set(rows.map((r) => str(r.reverses_journal_id)));
}

async function loadDimensionSets(c: SqlClient, orgId: Id, ids: readonly string[]): Promise<Map<string, Record<Id, Id>>> {
  const sets = new Map<string, Record<Id, Id>>();
  const unique = [...new Set(ids)];
  for (const id of unique) sets.set(id, {});
  if (unique.length === 0) return sets;
  const { rows } = await c.query(
    "select set_id, dimension_id, value_id from dimension_set_member where org_id = $1 and set_id = any($2::char(64)[])", [orgId, unique]);
  for (const r of rows) sets.get(str(r.set_id))![str(r.dimension_id)] = str(r.value_id);
  return sets;
}

export async function loadJournals(c: SqlClient, orgId: Id, ids: readonly Id[]): Promise<PostedJournal[]> {
  if (ids.length === 0) return [];
  const { rows: heads } = await c.query(
    `select id, posting_id, entity_id, book_layer_id, sequence_no, effective_date::text, period_id,
            to_char(recorded_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as recorded_at,
            journal_type, module, source_type, source_id, source_version, posting_group_id, reverses_journal_id,
            correction_id, posted_by, to_json(approved_by) as approved_by, functional_currency, reporting_currency,
            description_digest, hash_version, prev_hash, hash
       from journal where org_id = $1 and id = any($2::uuid[])`, [orgId, ids]);
  const { rows: lineRows } = await c.query(
    `select id, journal_id, line_no, account_id, dimension_set_id, party_id, tx_currency, tx_scale, tx_amount,
            functional_rate::text, functional_rate_type, functional_rate_source, functional_rate_date::text,
            functional_scale, functional_amount,
            reporting_rate::text, reporting_rate_type, reporting_rate_source, reporting_rate_date::text,
            reporting_scale, reporting_amount, tax_code, quantity, quantity_scale, unit, description_digest, engine_line,
            subledger_kind, subledger_record_id
       from journal_line where org_id = $1 and journal_id = any($2::uuid[]) order by journal_id, line_no`, [orgId, ids]);
  const sets = await loadDimensionSets(c, orgId, lineRows.map((r) => str(r.dimension_set_id)));
  const byJournal = new Map<Id, PostedLine[]>();
  const head = new Map(heads.map((h) => [str(h.id), h]));
  for (const r of lineRows) {
    const j = head.get(str(r.journal_id))!;
    const line: PostedLine = {
      id: str(r.id), lineNo: Number(r.line_no), accountId: str(r.account_id),
      dimensionSetId: str(r.dimension_set_id), dimensions: sets.get(str(r.dimension_set_id)) ?? {},
      partyId: opt(r.party_id), txCurrency: str(r.tx_currency), txScale: Number(r.tx_scale), txAmount: big(r.tx_amount),
      functionalRate: rateOf(r, "functional", str(r.tx_currency), str(j.functional_currency)),
      functionalScale: Number(r.functional_scale), functionalAmount: big(r.functional_amount),
      reportingRate: rateOf(r, "reporting", str(r.tx_currency), str(j.reporting_currency)),
      reportingScale: Number(r.reporting_scale), reportingAmount: big(r.reporting_amount),
      taxCode: str(r.tax_code),
      quantity: r.quantity === null ? undefined : big(r.quantity),
      quantityScale: r.quantity_scale === null ? undefined : Number(r.quantity_scale),
      unit: opt(r.unit), descriptionDigest: opt(r.description_digest),
      engineLine: opt(r.engine_line) as PostedLine["engineLine"],
      subledgerKind: opt(r.subledger_kind), subledgerRecordId: opt(r.subledger_record_id),
    };
    // Appended in place: copying the journal's list for each line made one large journal quadratic.
    const lines = byJournal.get(str(r.journal_id));
    if (lines) lines.push(line);
    else byJournal.set(str(r.journal_id), [line]);
  }
  const byId = new Map(heads.map((h): [Id, PostedJournal] => [str(h.id), {
    id: str(h.id), postingId: str(h.posting_id), entityId: str(h.entity_id), layerId: str(h.book_layer_id),
    sequenceNo: Number(h.sequence_no), effectiveDate: str(h.effective_date), periodId: str(h.period_id),
    recordedAt: str(h.recorded_at), type: h.journal_type as PostedJournal["type"], module: str(h.module),
    source: stripUndefined({
      type: str(h.source_type), id: opt(h.source_id),
      version: h.source_version === null ? undefined : Number(h.source_version),
    }) as PostedJournal["source"],
    postingGroupId: opt(h.posting_group_id), reversesJournalId: opt(h.reverses_journal_id),
    correctionId: opt(h.correction_id), postedBy: str(h.posted_by), approvedBy: h.approved_by as string[],
    functionalCurrency: str(h.functional_currency), reportingCurrency: str(h.reporting_currency),
    descriptionDigest: opt(h.description_digest), hashVersion: 1, prevHash: str(h.prev_hash), hash: str(h.hash),
    lines: byJournal.get(str(h.id)) ?? [],
  }]));
  return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
}

/**
 * A document version written by a posting commit. The payload is the
 * documents layer's version record: header, lines, subtotal, savedBy, savedAt.
 */
async function insertDocumentVersion(c: SqlClient, orgId: Id, documentId: Id, version: number, payload: unknown): Promise<void> {
  const v = payload as { header: unknown; lines: unknown; subtotal: bigint; savedBy: Id; savedAt: string };
  await c.query(
    `insert into document_version (document_id, version, org_id, header, lines, subtotal, saved_by, saved_at)
     values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)`,
    [documentId, version, orgId, toJson(v.header), toJson(v.lines), String(v.subtotal), v.savedBy, v.savedAt]);
}

/**
 * For `select ... from open_item` with no alias. The due date is the latest
 * change in open_item_due_date, or the date the item was opened with.
 */
export const OPEN_ITEM_COLUMNS = `id, entity_id, party_id, control_account_id, subledger, currency, document_id,
                                  (select d.due_date from (
                                     select h.due_date, h.document_version from open_item_due_date h where h.item_id = open_item.id
                                     union all select open_item.due_date, 0
                                   ) d order by d.document_version desc limit 1)::text as due_date,
                                  opened_on::text, kind, reference`;

/** Open items by ID. */
export async function loadOpenItems(c: SqlClient, orgId: Id, ids: readonly Id[]): Promise<OpenItem[]> {
  if (!ids.length) return [];
  const { rows } = await c.query(
    `select ${OPEN_ITEM_COLUMNS} from open_item where org_id = $1 and id = any($2::uuid[])`, [orgId, ids]);
  return rows.map(toOpenItem);
}

export function toOpenItem(r: Record<string, unknown>): OpenItem {
  return {
    id: str(r.id), entityId: str(r.entity_id), partyId: str(r.party_id), controlAccountId: str(r.control_account_id),
    subledger: str(r.subledger), currency: str(r.currency).trim(), documentId: opt(r.document_id),
    dueDate: opt(r.due_date), openedOn: str(r.opened_on), kind: opt(r.kind), reference: opt(r.reference),
  };
}

/** What is open on each item: the lines naming it, less its settlements. */
export async function loadItemBalances(c: SqlClient, orgId: Id, ids: readonly Id[]): Promise<Map<Id, ItemBalance>> {
  const out = new Map<Id, ItemBalance>();
  if (!ids.length) return out;
  const { rows } = await c.query(
    `with moves as (
       select subledger_record_id as item_id, tx_amount as tx, functional_amount as fn
         from journal_line where org_id = $1 and subledger_record_id = any($2::uuid[])
       union all
       select debit_item_id, -amount, -functional_amount from settlement where org_id = $1 and debit_item_id = any($2::uuid[])
       union all
       select credit_item_id, amount, functional_amount from settlement where org_id = $1 and credit_item_id = any($2::uuid[]))
     select item_id, sum(tx)::text as tx, sum(fn)::text as fn from moves group by item_id`, [orgId, ids]);
  for (const r of rows) out.set(str(r.item_id), { tx: big(r.tx), functional: big(r.fn) });
  return out;
}

/** Each item's opening: the transaction amount of the first line with an amount that named it. */
export async function loadItemOpenings(c: SqlClient, orgId: Id, ids: readonly Id[]): Promise<Map<Id, bigint>> {
  const out = new Map<Id, bigint>();
  if (!ids.length) return out;
  const { rows } = await c.query(
    `select distinct on (l.subledger_record_id) l.subledger_record_id as item_id, l.tx_amount::text as tx
       from journal_line l join journal j on j.id = l.journal_id
      where l.org_id = $1 and l.subledger_record_id = any($2::uuid[]) and l.tx_amount <> 0
      order by l.subledger_record_id, j.sequence_no, l.line_no`, [orgId, ids]);
  for (const r of rows) out.set(str(r.item_id), big(r.tx));
  return out;
}

export async function loadTaxEntries(c: SqlClient, orgId: Id, where: string, params: unknown[]): Promise<TaxEntry[]> {
  const { rows } = await c.query(
    `select id, entity_id, document_id, posting_id, journal_id, line_no, tax_code, component_id, authority, direction, kind,
            rate::text as rate, currency, base, tax, non_recoverable, tax_date::text, boxes::text as boxes, not_yet_due, base_group, functional_base
       from tax_entry where org_id = $1 ${where} order by tax_date, id`, [orgId, ...params]);
  return rows.map((r): TaxEntry => ({
    id: str(r.id), entityId: str(r.entity_id), documentId: opt(r.document_id), postingId: str(r.posting_id), journalId: opt(r.journal_id),
    lineNo: r.line_no === null ? undefined : Number(r.line_no), taxCode: str(r.tax_code), componentId: opt(r.component_id), authority: opt(r.authority),
    direction: r.direction as TaxEntry["direction"], kind: r.kind as TaxEntry["kind"], rate: r.rate === null ? undefined : normalizeDecimal(str(r.rate)),
    currency: str(r.currency).trim(), base: big(r.base), tax: big(r.tax), nonRecoverable: r.non_recoverable === null ? undefined : big(r.non_recoverable),
    taxDate: str(r.tax_date), boxes: r.boxes === null ? undefined : fromJson(str(r.boxes)), notYetDue: r.not_yet_due === true ? true : undefined,
    baseGroup: opt(r.base_group), functionalBase: r.functional_base === null ? undefined : big(r.functional_base),
  }));
}

export async function loadTaxReturns(c: SqlClient, orgId: Id, where: string, params: unknown[]): Promise<TaxReturn[]> {
  const { rows } = await c.query(
    `select id, entity_id, to_json(authorities) as authorities, period_from::text, period_to::text, status, amount_due, figures::text as figures,
            filed_by, filed_on::text, reference, remittance_posting_id, registration_id,
            (select to_json(coalesce(array_agg(entry_id order by entry_id), '{}')) from tax_return_entry e where e.return_id = tax_return.id) as entry_ids,
            (select to_json(coalesce(array_agg(distinct entry_id order by entry_id), '{}')) from tax_return_reported e where e.return_id = tax_return.id) as reported_ids,
            (select coalesce(json_object_agg(x.entry_id, x.authorities), '{}'::json)
               from (select e.entry_id, array_agg(e.authority order by e.authority) as authorities from tax_return_reported e
                      where e.return_id = tax_return.id group by e.entry_id) x
              where cardinality(x.authorities) < cardinality(tax_return.authorities)) as reported_authorities,
            (select to_json(coalesce(array_agg(carried_return_id order by carried_return_id), '{}')) from tax_return_carried e where e.return_id = tax_return.id) as carried_ids
       from tax_return where org_id = $1 ${where}`, [orgId, ...params]);
  return rows.map((r): TaxReturn => ({
    id: str(r.id), entityId: str(r.entity_id), registrationId: opt(r.registration_id), authorities: r.authorities as string[], from: str(r.period_from), to: str(r.period_to),
    status: r.status as TaxReturn["status"], entryIds: r.entry_ids as string[],
    reportedEntryIds: (r.reported_ids as string[]).length ? (r.reported_ids as string[]) : undefined, amountDue: big(r.amount_due), figures: fromJson(str(r.figures)),
    filedBy: str(r.filed_by), filedOn: str(r.filed_on), reference: opt(r.reference), remittancePostingId: opt(r.remittance_posting_id),
    carriedReturnIds: (r.carried_ids as string[]).length ? (r.carried_ids as string[]) : undefined,
    reportedAuthorities: Object.keys(r.reported_authorities as object).length ? (r.reported_authorities as Record<string, string[]>) : undefined,
  }));
}

export async function loadSettlements(c: SqlClient, orgId: Id, where: string, params: unknown[]): Promise<Settlement[]> {
  const { rows } = await c.query(
    `select id, entity_id, type, debit_item_id, credit_item_id, amount, functional_amount, settlement_date::text,
            releases_settlement_id, posting_id, difference_journal_id, tax_journal_id,
            to_char(recorded_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as recorded_at
       from settlement where org_id = $1 ${where} order by recorded_at, id`, [orgId, ...params]);
  return rows.map((r) => ({
    id: str(r.id), entityId: str(r.entity_id), type: r.type as Settlement["type"], debitItemId: str(r.debit_item_id),
    creditItemId: str(r.credit_item_id), amount: big(r.amount), functionalAmount: big(r.functional_amount), date: str(r.settlement_date),
    releasesSettlementId: opt(r.releases_settlement_id), postingId: str(r.posting_id), differenceJournalId: opt(r.difference_journal_id),
    taxJournalId: opt(r.tax_journal_id),
    recordedAt: str(r.recorded_at),
  }));
}

/**
 * Writes the dimension sets a commit's lines use, before any journal, in set-ID
 * order (#87). Sets are the one kind of row two postings to DIFFERENT entities
 * of an organization can both create: they hold different chain locks, so they
 * run side by side. Inserting in line order let one take set X then wait for Y
 * while the other held Y and waited for X, and Postgres aborted one (40P01).
 * In one order for every commit, the second simply waits for the first.
 * The set ID is the same in every organization; each owns its own row (0020).
 */
async function insertDimensionSets(c: SqlClient, orgId: Id, journals: readonly PostedJournal[]): Promise<void> {
  const sets = new Map<string, Record<Id, Id>>();
  for (const j of journals) for (const l of j.lines) sets.set(l.dimensionSetId, l.dimensions);
  for (const setId of [...sets.keys()].sort()) {
    await c.query("insert into dimension_set (id, org_id) values ($1, $2) on conflict (org_id, id) do nothing", [setId, orgId]);
    for (const [dimensionId, valueId] of Object.entries(sets.get(setId)!).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      await c.query(
        "insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ($1, $2, $3, $4) on conflict do nothing",
        [orgId, setId, dimensionId, valueId]);
    }
  }
}

async function insertJournal(c: SqlClient, orgId: Id, j: PostedJournal): Promise<void> {
  await c.query(
    `insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id,
                          recorded_at, journal_type, module, source_type, source_id, source_version, posting_group_id,
                          reverses_journal_id, correction_id, posted_by, approved_by, functional_currency,
                          reporting_currency, hash_version, prev_hash, hash, description_digest)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::uuid[], $20, $21, $22, $23, $24, $25)`,
    [j.id, orgId, j.postingId, j.entityId, j.layerId, j.sequenceNo, j.effectiveDate, j.periodId, j.recordedAt, j.type,
     j.module, j.source.type, j.source.id ?? null, j.source.version ?? null, j.postingGroupId ?? null,
     j.reversesJournalId ?? null, j.correctionId ?? null, j.postedBy, j.approvedBy, j.functionalCurrency,
     j.reportingCurrency, j.hashVersion, j.prevHash, j.hash, j.descriptionDigest ?? null]);
  for (const l of j.lines) {
    await c.query(
      `insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date,
                                 account_id, dimension_set_id, party_id, tx_currency, tx_scale, tx_amount,
                                 functional_rate, functional_rate_type, functional_rate_source, functional_rate_date,
                                 functional_scale, functional_amount,
                                 reporting_rate, reporting_rate_type, reporting_rate_source, reporting_rate_date,
                                 reporting_scale, reporting_amount, tax_code, quantity, quantity_scale, unit,
                                 description_digest, engine_line, subledger_kind, subledger_record_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
               $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34)`,
      [l.id, j.id, l.lineNo, orgId, j.entityId, j.layerId, j.periodId, j.effectiveDate, l.accountId, l.dimensionSetId,
       l.partyId ?? null, l.txCurrency, l.txScale, String(l.txAmount),
       l.functionalRate?.rate ?? null, l.functionalRate?.type ?? null, l.functionalRate?.source ?? null, l.functionalRate?.date ?? null,
       l.functionalScale, String(l.functionalAmount),
       l.reportingRate?.rate ?? null, l.reportingRate?.type ?? null, l.reportingRate?.source ?? null, l.reportingRate?.date ?? null,
       l.reportingScale, String(l.reportingAmount), l.taxCode,
       l.quantity === undefined ? null : String(l.quantity), l.quantityScale ?? null, l.unit ?? null,
       l.descriptionDigest ?? null, l.engineLine ?? null, l.subledgerKind ?? null, l.subledgerRecordId ?? null]);
  }
}

/**
 * Adds the posting's lines to the balance cache inside the same transaction
 * (LED-14). A unit's quantities at different scales go in different rows.
 */
async function upsertBalances(c: SqlClient, orgId: Id, journals: readonly PostedJournal[]): Promise<void> {
  const rows = new Map<string, { j: PostedJournal; l: PostedLine; v: bigint[] }>();
  for (const j of journals) {
    for (const l of j.lines) {
      const key = [j.entityId, j.layerId, l.accountId, l.dimensionSetId, l.txCurrency, l.unit ?? "", l.quantityScale ?? 0, j.periodId].join("|");
      const r = rows.get(key) ?? { j, l, v: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n] };
      const split = (x: bigint) => (x >= 0n ? [x, 0n] : [0n, -x]);
      const [td, tc] = split(l.txAmount);
      const [fd, fc] = split(l.functionalAmount);
      const [rd, rc] = split(l.reportingAmount);
      const add = [td!, tc!, fd!, fc!, rd!, rc!, l.quantity ?? 0n, 1n];
      r.v = r.v.map((x, i) => x + add[i]!);
      rows.set(key, r);
    }
  }
  for (const { j, l, v } of rows.values()) {
    await c.query(
      `insert into balance_cache (org_id, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, unit, quantity_scale, period_id,
                                  tx_debit, tx_credit, functional_debit, functional_credit, reporting_debit, reporting_credit,
                                  quantity, line_count)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       on conflict (org_id, ledger_version, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, unit, quantity_scale, period_id)
       do update set tx_debit = balance_cache.tx_debit + excluded.tx_debit,
                     tx_credit = balance_cache.tx_credit + excluded.tx_credit,
                     functional_debit = balance_cache.functional_debit + excluded.functional_debit,
                     functional_credit = balance_cache.functional_credit + excluded.functional_credit,
                     reporting_debit = balance_cache.reporting_debit + excluded.reporting_debit,
                     reporting_credit = balance_cache.reporting_credit + excluded.reporting_credit,
                     quantity = balance_cache.quantity + excluded.quantity,
                     line_count = balance_cache.line_count + excluded.line_count`,
      [orgId, j.entityId, j.layerId, l.accountId, l.dimensionSetId, l.txCurrency, l.unit ?? "", l.quantityScale ?? 0, j.periodId,
       ...v.map(String)]);
  }
}

// ---------------------------------------------------------------------------
// Setup changes and the audit log
// ---------------------------------------------------------------------------

/**
 * Replaces a party's roles with the given list. The delete names the
 * organization, so it doesn't lean on row-level security: called for another
 * organization's party, it removes nothing. The insert names the organization
 * too, but doesn't itself check that the party is that organization's. The
 * key party_role_party_fk (0021) refuses another organization's party, and
 * applySetup has already checked the party with own() before it calls this.
 */
export async function savePartyRoles(c: SqlClient, orgId: Id, p: { id: Id; roles: readonly PartyRole[] }): Promise<void> {
  await c.query("delete from party_role where org_id = $1 and party_id = $2", [orgId, p.id]);
  for (const r of p.roles) {
    await c.query(
      `insert into party_role (party_id, org_id, role, control_account_id, terms_days, currency, default_account_id,
                               default_tax_code, default_dimensions, principal_id, no_sign_in)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
      [p.id, orgId, r.role, r.controlAccountId, r.termsDays, r.currency ?? null, r.defaultAccountId ?? null,
       r.defaultTaxCode ?? null, JSON.stringify(r.defaultDimensions ?? {}), r.principalId ?? null, r.noSignIn === true]);
  }
}

async function applySetup(c: SqlClient, orgId: Id, change: SetupChange): Promise<void> {
  switch (change.kind) {
    case "account": {
      const a = change.account;
      await own(c, "account", `insert into account (id, org_id, code, name, account_type, detail_type, parent_id, control_subledger,
                              fixed_currency, statistical, active_from, active_to, locked_from, version, monetary, monetary_chosen)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         on conflict (id) do update set code = excluded.code, name = excluded.name, account_type = excluded.account_type,
           detail_type = excluded.detail_type, parent_id = excluded.parent_id, control_subledger = excluded.control_subledger,
           fixed_currency = excluded.fixed_currency, statistical = excluded.statistical, active_from = excluded.active_from,
           active_to = excluded.active_to, locked_from = excluded.locked_from, version = excluded.version, monetary = excluded.monetary,
           monetary_chosen = excluded.monetary_chosen
         where account.org_id = excluded.org_id`,
        [a.id, orgId, a.code, a.name, a.type, a.detailType ?? null, a.parentId ?? null, a.controlSubledger ?? null,
         a.fixedCurrency ?? null, a.statistical, a.activeFrom, a.activeTo ?? null, a.lockedFrom ?? null, a.version, isMonetary(a), a.monetary !== undefined]);
      await c.query("delete from account_entity where org_id = $1 and account_id = $2", [orgId, a.id]);
      for (const e of a.entityIds ?? []) {
        await c.query("insert into account_entity (org_id, account_id, entity_id) values ($1, $2, $3)", [orgId, a.id, e]);
      }
      await c.query("delete from account_dimension_rule where org_id = $1 and account_id = $2 and entity_id is null", [orgId, a.id]);
      for (const [dimensionId, rule] of Object.entries(a.dimensionRules)) {
        await c.query("insert into account_dimension_rule (org_id, account_id, dimension_id, rule) values ($1, $2, $3, $4)", [orgId, a.id, dimensionId, rule]);
      }
      return;
    }
    case "accountCode":
      await c.query(
        `insert into account_code_history (org_id, code, account_id, valid_from, valid_to) values ($1, $2, $3, $4, $5)
         on conflict (org_id, code) do update set valid_to = excluded.valid_to
         where account_code_history.account_id = excluded.account_id`,
        [orgId, change.code, change.accountId, change.validFrom, change.validTo ?? null]);
      return;
    case "dimension": {
      const d = change.dimension;
      await own(c, "dimension", `insert into dimension (id, org_id, code, name, balancing, balancing_from, due_from_account_id, due_to_account_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (id) do update set name = excluded.name, version = dimension.version + 1
         where dimension.org_id = excluded.org_id`,
        [d.id, orgId, d.code, d.name, d.balancing, d.balancingFrom ?? null, d.dueFromAccountId ?? null, d.dueToAccountId ?? null]);
      return;
    }
    case "dimensionValue": {
      const v = change.value;
      await own(c, "dimension_value", `insert into dimension_value (id, org_id, dimension_id, code, name, active_from, active_to, accepts_postings, version)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (id) do update set name = excluded.name, active_to = excluded.active_to,
           accepts_postings = excluded.accepts_postings, version = excluded.version
         where dimension_value.org_id = excluded.org_id`,
        [v.id, orgId, v.dimensionId, v.code, v.name, v.activeFrom, v.activeTo ?? null, v.acceptsPostings, v.version]);
      return;
    }
    case "periodStatus":
      await c.query(
        `insert into period_status (org_id, entity_id, period_id, module, book_layer_id, status, lock_holder, lock_epoch)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (entity_id, period_id, module, book_layer_id)
         do update set status = excluded.status, lock_holder = excluded.lock_holder, lock_epoch = excluded.lock_epoch, updated_at = now()`,
        [orgId, change.entityId, change.periodId, change.module, change.layerId, change.status, change.lockHolderId ?? null, change.lockEpoch]);
      return;
    case "reopenRequest": {
      const r = change.request;
      await own(c, "reopen_request", `insert into reopen_request (id, org_id, entity_id, period_id, module, book_layer_id, status, reason, requested_by,
                                     lock_holder_id, state, decided_by, lock_epoch)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         on conflict (id) do update set state = excluded.state, decided_by = excluded.decided_by, decided_at = now()
         where reopen_request.org_id = excluded.org_id`,
        [r.id, orgId, r.entityId, r.periodId, r.module, r.layerId, r.status, r.reason, r.requestedBy, r.lockHolderId, r.state, r.decidedBy ?? null, r.lockEpoch]);
      return;
    }
    case "rate":
      await c.query(
        `insert into currency_rate (org_id, from_currency, to_currency, rate_date, rate_type, rate, source)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [orgId, change.rate.from, change.rate.to, change.rate.date, change.rate.type, change.rate.rate, change.rate.source]);
      return;
    case "mileageRate":
      await c.query(
        `insert into mileage_rate (org_id, entity_id, unit, currency, valid_from, revision, rate, reason)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [orgId, change.rate.entityId, change.rate.unit, change.rate.currency, change.rate.from, change.rate.revision,
         change.rate.rate ?? null, change.rate.reason ?? null]);
      return;
    case "taxCode": {
      const t = change.taxCode;
      await c.query(
        `insert into tax_code (org_id, code, name, kind, components, version) values ($1, $2, $3, $4, $5::jsonb, $6)
         on conflict (org_id, code) do update set name = excluded.name, kind = excluded.kind, components = excluded.components, version = excluded.version`,
        [orgId, change.code, change.name, t?.kind ?? (change.code === "EXEMPT" ? "exempt" : "out_of_scope"), toJson(t?.components ?? []), t?.version ?? 1]);
      return;
    }
    case "taxAuthority": {
      const a = change.authority;
      // Keyed by organization and code, so no other organization's row is ever in the way.
      await c.query(
        `insert into tax_authority (org_id, code, name, level, parent_code, currency, version) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (org_id, code) do update set name = excluded.name, level = excluded.level, parent_code = excluded.parent_code,
           currency = excluded.currency, version = excluded.version`,
        [orgId, a.code, a.name, a.level ?? null, a.parent ?? null, a.currency ?? null, a.version]);
      return;
    }
    case "taxRegistration": {
      const r = change.registration;
      // Its entity, authority, basis and not-yet-due account never change, so an update sets only the rest.
      await own(c, "tax registration", `insert into tax_registration (id, org_id, entity_id, authority, number, valid_from, valid_to, filing_frequency, due_on,
                                                not_yet_due_account_id, version)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (id) do update set number = excluded.number, valid_from = excluded.valid_from, valid_to = excluded.valid_to,
           filing_frequency = excluded.filing_frequency, version = excluded.version
         where tax_registration.org_id = excluded.org_id`,
        [r.id, orgId, r.entityId, r.authority, r.number ?? null, r.validFrom, r.validTo ?? null, r.filingFrequency ?? null, r.dueOn,
         r.notYetDueAccountId ?? null, r.version]);
      return;
    }
    case "calendar":
      await c.query("insert into fiscal_calendar (id, org_id, name, kind, start_month) values ($1, $2, $3, $4, $5)",
        [change.calendar.id, orgId, change.calendar.name, change.calendar.kind, change.calendar.startMonth]);
      return;
    case "period": {
      const p = change.period;
      await c.query(
        `insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [p.id, orgId, p.calendarId, p.fiscalYear, p.number, p.kind, p.start, p.end]);
      return;
    }
    case "entity": {
      const e = change.entity;
      await c.query(
        `insert into entity (id, org_id, code, name, kind, functional_currency, fiscal_calendar_id, rounding_account_id, realized_fx_account_id,
                             unrealized_fx_account_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [e.id, orgId, e.code, e.name, e.kind, e.functionalCurrency, e.calendarId, e.roundingAccountId, e.realizedFxAccountId ?? null,
         e.unrealizedFxAccountId ?? null]);
      return;
    }
    case "entitySettings": {
      // entity.update changes only the name and the engine's accounts of an entity that exists; it never creates one.
      const { rowCount } = await c.query(
        "update entity set name = $3, rounding_account_id = $4, realized_fx_account_id = $5, unrealized_fx_account_id = $6 where org_id = $1 and id = $2",
        [orgId, change.entityId, change.name, change.roundingAccountId, change.realizedFxAccountId ?? null, change.unrealizedFxAccountId ?? null]);
      if (rowCount !== 1) throw new Error(`Entity ${change.entityId} doesn't exist`);
      return;
    }
    case "layer":
      await c.query("insert into book_layer (id, org_id, code, kind) values ($1, $2, $3, $4)",
        [change.layer.id, orgId, change.layer.code, change.layer.kind]);
      return;
    case "book":
      await c.query("insert into book (id, org_id, code, name) values ($1, $2, $3, $3)", [change.book.id, orgId, change.book.code]);
      for (const layerId of change.book.layerIds) {
        await c.query("insert into book_layer_member (org_id, book_id, layer_id) values ($1, $2, $3)", [orgId, change.book.id, layerId]);
      }
      return;
    case "party": {
      const p = change.party;
      await own(c, "party", `insert into party (id, org_id, name, tax_id, email, parent_id, archived, version) values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (id) do update set name = excluded.name, tax_id = excluded.tax_id, email = excluded.email,
           parent_id = excluded.parent_id, archived = excluded.archived, version = excluded.version
         where party.org_id = excluded.org_id`,
        [p.id, orgId, p.name, p.taxId ?? null, p.email ?? null, p.parentId ?? null, p.archived, p.version]);
      await savePartyRoles(c, orgId, p);
      await savePartyDetails(c, orgId, p);
      return;
    }
    case "item": {
      const i = change.item;
      await own(c, "item", `insert into item (id, org_id, code, name, unit, sale_price, purchase_price, currency, income_account_id, expense_account_id,
                           sales_tax_code, purchase_tax_code, tracked, archived, version)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         on conflict (id) do update set code = excluded.code, name = excluded.name, unit = excluded.unit,
           sale_price = excluded.sale_price, purchase_price = excluded.purchase_price, currency = excluded.currency,
           income_account_id = excluded.income_account_id, expense_account_id = excluded.expense_account_id,
           sales_tax_code = excluded.sales_tax_code, purchase_tax_code = excluded.purchase_tax_code,
           tracked = excluded.tracked, archived = excluded.archived, version = excluded.version
         where item.org_id = excluded.org_id`,
        [i.id, orgId, i.code, i.name, i.unit, i.salePrice ?? null, i.purchasePrice ?? null, i.currency, i.incomeAccountId ?? null,
         i.expenseAccountId ?? null, i.salesTaxCode ?? null, i.purchaseTaxCode ?? null, i.tracked, i.archived, i.version]);
      return;
    }
    case "bankDetailsRequest":
    case "bankDetailsVersion":
      await saveBankDetailsChange(c, orgId, change);
      return;
    case "principal": {
      const p = change.principal;
      await own(c, "principal", `insert into principal (id, org_id, kind, name, owner_principal_id, roles) values ($1, $2, $3, $4, $5, $6::text[])
         on conflict (id) do update set name = excluded.name, roles = excluded.roles
         where principal.org_id = excluded.org_id`,
        [p.id, orgId, p.kind, p.name, p.ownerPrincipalId ?? null, [...p.roles]]);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Revaluation runs (LED-9)
// ---------------------------------------------------------------------------

/** Runs matching `where`, oldest first, with positions for the runs `full` names. */
async function loadRevaluationRuns(c: SqlClient, orgId: Id, where: string, params: unknown[], full: (id: Id) => boolean): Promise<RevaluationRun[]> {
  const { rows } = await c.query(
    `select id, job, entity_id, period_id, run_number, posting_id, principal_id, read_through, parts, rates::text as rates,
            to_char(started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as started_at
       from revaluation_run where org_id = $1 ${where} order by run_number`, [orgId, ...params]);
  const runs: RevaluationRun[] = rows.map((r) => ({
    id: str(r.id), job: r.job as RevaluationJob, entityId: str(r.entity_id), periodId: str(r.period_id), runNumber: Number(r.run_number),
    postingId: str(r.posting_id), principalId: str(r.principal_id), readThrough: Number(r.read_through), parts: Number(r.parts),
    rates: fromJson(str(r.rates)), positions: [], startedAt: str(r.started_at),
  }));
  const wanted = runs.filter((r) => full(r.id));
  if (!wanted.length) return runs;
  const { rows: positions } = await c.query(
    `select run_id, item_id, account_id, party_id, dimensions::text as dimensions, currency, tx_amount::text as tx, functional_amount::text as fn, part
       from revaluation_position where org_id = $1 and run_id = any($2::uuid[]) order by run_id, position_no`, [orgId, wanted.map((r) => r.id)]);
  const byRun = new Map(wanted.map((r) => [r.id, [] as RevaluationRun["positions"][number][]]));
  for (const p of positions) {
    byRun.get(str(p.run_id))!.push(stripUndefined({
      itemId: opt(p.item_id), accountId: str(p.account_id), partyId: opt(p.party_id), dimensions: fromJson<Record<Id, Id>>(str(p.dimensions)),
      currency: str(p.currency).trim(), tx: big(p.tx), functional: big(p.fn), part: Number(p.part),
    }));
  }
  return runs.map((r) => (byRun.has(r.id) ? { ...r, positions: byRun.get(r.id)! } : r));
}

/** A run and what it read, written by the posting that starts it. */
async function insertRevaluationRun(c: SqlClient, orgId: Id, run: RevaluationRun): Promise<void> {
  await c.query(
    `insert into revaluation_run (id, org_id, job, entity_id, period_id, run_number, posting_id, principal_id, read_through, parts, rates, started_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
    [run.id, orgId, run.job, run.entityId, run.periodId, run.runNumber, run.postingId, run.principalId, run.readThrough, run.parts,
     JSON.stringify(run.rates), run.startedAt]);
  if (!run.positions.length) return;
  const p = run.positions;
  await c.query(
    `insert into revaluation_position (run_id, position_no, org_id, item_id, account_id, party_id, dimensions, currency, tx_amount, functional_amount, part)
     select $1, t.n, $2, t.item, t.account, t.party, t.dims::jsonb, t.cur, t.tx, t.fn, t.part
       from unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::text[], $7::text[], $8::bigint[], $9::bigint[], $10::integer[])
            with ordinality as t(item, account, party, dims, cur, tx, fn, part, n)`,
    [run.id, orgId, p.map((x) => x.itemId ?? null), p.map((x) => x.accountId), p.map((x) => x.partyId ?? null),
     p.map((x) => JSON.stringify(x.dimensions)), p.map((x) => x.currency), p.map((x) => String(x.tx)), p.map((x) => String(x.functional)),
     p.map((x) => x.part)]);
}

/** The journals of a job's runs for an entity and period (type revaluation) that no journal reverses: $1 org, $2 job, $3 entity, $4 period. */
const STANDING_REVALUATION_SQL = `
  select j.id, j.source_id from journal j
   where j.org_id = $1 and j.entity_id = $3 and j.journal_type = 'revaluation' and j.source_type = $2
     and j.source_id in (select r.id::text from revaluation_run r where r.org_id = $1 and r.job = $2 and r.entity_id = $3 and r.period_id = $4)
     and not exists (select 1 from journal x where x.org_id = $1 and x.reverses_journal_id = j.id)`;

/**
 * What a revaluation run reads (RevaluationRead): the foreign-currency items
 * on its accounts with lines on or before the date, per item and dimension
 * set, and their settlements by then, leaving out the journals of the job's
 * own runs for the entity and period, and only items with something left
 * open. In a commit, read under the entity's lock; outside, in one snapshot.
 */
export async function loadRevaluationRead(c: SqlClient, orgId: Id, scope: RevaluationScope): Promise<RevaluationRead> {
  const { rows: head } = await c.query("select last_sequence_no from entity_chain where org_id = $1 and entity_id = $2", [orgId, scope.entityId]);
  const readThrough = head[0] ? Number(head[0].last_sequence_no) : 0;
  if (!scope.accountIds.length) return { readThrough, items: [], lines: [], settlements: [], balances: [] };
  if (scope.job === "revaluation.balances") {
    // Each account's lines in a currency other than the entity's, per currency and dimension set.
    const { rows } = await c.query(
      `select l.account_id, l.tx_currency, l.dimension_set_id, sum(l.tx_amount)::text as tx, sum(l.functional_amount)::text as fn,
              bool_or(l.tx_amount <> 0) as moves
         from journal_line l
         join journal j on j.id = l.journal_id and j.org_id = l.org_id
         join entity e on e.id = l.entity_id and e.org_id = l.org_id
         join book_layer b on b.id = l.book_layer_id and b.org_id = l.org_id and b.kind = 'base'
        where l.org_id = $1 and l.entity_id = $2 and l.account_id = any($3::uuid[]) and l.effective_date <= $4
          and l.tx_currency <> e.functional_currency
          and not (j.source_type = $5 and j.source_id in (
            select r.id::text from revaluation_run r where r.org_id = $1 and r.job = $5 and r.entity_id = $2 and r.period_id = $6))
        group by l.account_id, l.tx_currency, l.dimension_set_id
       having sum(l.tx_amount) <> 0 or sum(l.functional_amount) <> 0`,
      [orgId, scope.entityId, [...scope.accountIds], scope.asOf, scope.job, scope.periodId]);
    const sets = await loadDimensionSets(c, orgId, rows.map((r) => str(r.dimension_set_id)));
    return {
      readThrough, items: [], lines: [], settlements: [],
      balances: rows.map((r) => ({
        accountId: str(r.account_id), currency: str(r.tx_currency).trim(), dimensions: sets.get(str(r.dimension_set_id)) ?? {},
        tx: big(r.tx), functional: big(r.fn), moves: r.moves === true,
      })),
    };
  }
  const { rows } = await c.query(
    `with own as (
       select r.id::text as id from revaluation_run r where r.org_id = $1 and r.job = $5 and r.entity_id = $2 and r.period_id = $6),
     lines as (
       select l.subledger_record_id as item_id, l.dimension_set_id, sum(l.tx_amount) as tx, sum(l.functional_amount) as fn,
              bool_or(l.tx_amount <> 0) as moves
         from journal_line l
         join journal j on j.id = l.journal_id and j.org_id = l.org_id
         join open_item i on i.id = l.subledger_record_id and i.org_id = l.org_id
         join entity e on e.id = l.entity_id and e.org_id = l.org_id
         join book_layer b on b.id = l.book_layer_id and b.org_id = l.org_id and b.kind = 'base'
        where l.org_id = $1 and l.entity_id = $2 and l.account_id = any($3::uuid[]) and l.effective_date <= $4
          and i.currency <> e.functional_currency
          and not (j.source_type = $5 and j.source_id in (select id from own))
        group by l.subledger_record_id, l.dimension_set_id),
     settled as (
       select item_id, sum(tx) as tx, sum(fn) as fn from (
         select s.debit_item_id as item_id, -s.amount as tx, -s.functional_amount as fn from settlement s
          where s.org_id = $1 and s.entity_id = $2 and s.settlement_date <= $4 and s.debit_item_id in (select item_id from lines)
         union all
         select s.credit_item_id, s.amount, s.functional_amount from settlement s
          where s.org_id = $1 and s.entity_id = $2 and s.settlement_date <= $4 and s.credit_item_id in (select item_id from lines)
       ) x group by item_id),
     open as (
       select item_id from (select item_id, tx from lines union all select item_id, tx from settled) t group by item_id having sum(tx) <> 0)
     select 'line' as kind, item_id, dimension_set_id, tx::text as tx, fn::text as fn, moves from lines where item_id in (select item_id from open)
     union all
     select 'settled', item_id, null, tx::text, fn::text, null from settled where item_id in (select item_id from open)`,
    [orgId, scope.entityId, [...scope.accountIds], scope.asOf, scope.job, scope.periodId]);
  const sets = await loadDimensionSets(c, orgId, rows.filter((r) => r.kind === "line").map((r) => str(r.dimension_set_id)));
  const items = await loadOpenItems(c, orgId, [...new Set(rows.map((r) => str(r.item_id)))]);
  return {
    readThrough, items,
    lines: rows.filter((r) => r.kind === "line").map((r) => ({
      itemId: str(r.item_id), dimensions: sets.get(str(r.dimension_set_id)) ?? {}, tx: big(r.tx), functional: big(r.fn), moves: r.moves === true,
    })),
    settlements: rows.filter((r) => r.kind === "settled").map((r) => ({ itemId: str(r.item_id), tx: big(r.tx), functional: big(r.fn) })),
    balances: [],
  };
}

async function insertAudit(c: SqlClient, orgId: Id, a: AuditEntry): Promise<void> {
  await c.query(
    `insert into audit_log (id, org_id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id,
                            old_value, new_value, recorded_at, prev_hash, hash, key_scope, request_key, request_hash, hash_version)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16, $17)`,
    [a.id, orgId, a.scopeEntityId ?? null, a.sequenceNo, a.principalId, a.command, a.targetType, a.targetId,
     a.oldValue === undefined ? null : toJson(a.oldValue), a.newValue === undefined ? null : toJson(a.newValue),
     a.recordedAt, a.prevHash, a.hash, a.keyScope, a.key, a.requestHash, a.hashVersion]);
}

async function loadAudit(c: SqlClient, orgId: Id, where: string, values: unknown[]): Promise<AuditEntry[]> {
  const { rows } = await c.query(
    `select id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id,
            old_value::text as old_value, new_value::text as new_value,
            to_char(recorded_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as recorded_at,
            prev_hash, hash, key_scope, request_key, request_hash
       from audit_log where org_id = $1 ${where} order by scope_entity_id nulls first, sequence_no`, [orgId, ...values]);
  return rows.map((r) => ({
    id: str(r.id), scopeEntityId: opt(r.scope_entity_id), sequenceNo: Number(r.sequence_no), principalId: str(r.principal_id),
    command: r.command as AuditEntry["command"], targetType: str(r.target_type), targetId: str(r.target_id),
    oldValue: r.old_value === null ? undefined : fromJson(str(r.old_value)),
    newValue: r.new_value === null ? undefined : fromJson(str(r.new_value)),
    recordedAt: str(r.recorded_at), keyScope: str(r.key_scope), key: str(r.request_key), requestHash: str(r.request_hash),
    hashVersion: 1, prevHash: str(r.prev_hash), hash: str(r.hash),
  }));
}

// ---------------------------------------------------------------------------

/** Prices come back from numeric with padding zeros; keep at least two decimals, as entered prices usually have. */
function trimPrice(text: string): string {
  const [whole, frac = ""] = text.split(".");
  const trimmed = frac.replace(/0+$/, "");
  return `${whole}.${trimmed.padEnd(2, "0")}`;
}

/**
 * An insert-or-update keyed on a caller-chosen ID. The update only ever
 * touches a row of this organization: an ID that belongs to another
 * organization changes nothing, and the commit is refused.
 */
async function own(c: SqlClient, table: string, sql: string, values: unknown[]): Promise<void> {
  const inUse = () => new Error(`ID_IN_USE: that ${table} ID belongs to another organization`);
  let rowCount: number | null;
  try {
    ({ rowCount } = await c.query(sql, values));
  } catch (e) {
    // Under the application role, row-level security hides the other
    // organization's row. Depending on the Postgres release, ON CONFLICT
    // DO UPDATE then either updates nothing or raises an RLS violation
    // (42501). Both mean the ID is taken.
    if (isPgError(e) && e.code === "42501") throw inUse();
    throw e;
  }
  if (rowCount !== 1) throw inUse();
}

function rateOf(r: Row, prefix: "functional" | "reporting", from: string, to: string): Rate | undefined {
  const rate = r[`${prefix}_rate`];
  if (rate === null || rate === undefined) return undefined;
  return {
    from, to, rate: normalizeDecimal(str(rate)), type: r[`${prefix}_rate_type`] as Rate["type"],
    source: str(r[`${prefix}_rate_source`]), date: str(r[`${prefix}_rate_date`]),
  };
}

function keyOf(keyScope: string, key: string): string {
  return `${keyScope}\u0000${key}`;
}

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

function opt(v: unknown): string | undefined {
  return v === null || v === undefined ? undefined : String(v);
}

function big(v: unknown): bigint {
  return BigInt(v as string | number);
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** What each unique constraint guards, in the words LedgerStore.commit promises. */
export const UNIQUE_SUBJECTS: Readonly<Record<string, string>> = {
  posting_org_id_key_scope_request_key_key: "request key",
  proposal_live_key: "request key",
  journal_reverses_journal_id_key: "journal already reversed",
  settlement_releases_settlement_id_key: "settlement already released",
  settlement_pkey: "settlement",
  tax_return_entry_pkey: "tax entry already filed",
  tax_return_reported_pkey: "tax entry already reported",
  tax_return_reported_org_id_entry_id_authority_key: "tax entry already reported",
  tax_entry_pkey: "tax entry",
  tax_return_pkey: "tax return",
  document_version_pkey: "document version",
  open_item_pkey: "open item",
  audit_log_command_key: "command key",
  revaluation_run_pkey: "revaluation run",
  revaluation_run_posting_id_key: "revaluation run",
  revaluation_run_org_id_job_entity_id_period_id_run_number_key: "revaluation run",
  revaluation_position_pkey: "revaluation run",
};

function isPgError(e: unknown): e is Error & { code?: string; constraint?: string } {
  return e instanceof Error && "code" in e;
}

