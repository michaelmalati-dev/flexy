// The posting engine (LED-1). Every change to the ledger is one request
// through nine steps, and commit() at step 8 is the only code that writes a
// journal. Spec: "The posting engine" in claude/gl-erp-data-model-posting-engine.md.
//
// Milestone 1 scope: manual, opening, migration and reversal journals; the
// document event rules of step 2 arrive with M2, routing rules with M3.

import { paymentHoldProblems } from "./bank-details";
import { canonicalJson, hashOf, randomSalt, sha256Hex, uuidv7 } from "./canonical";
import { auditHash } from "./commands";
import type {
  AuditEntry, DraftJournal, DraftLine, Id, IsoDate, ItemBalance, JournalType, LedgerError, ErrorCode, OpenItem, SettlementDraft, TaxEntry, TaxEntryDraft, TaxReturn, PostedJournal, PostedLine, PostingRequest,
  PostingResult, Principal, Proposal, Rate, Snapshot, SnapshotJournal, SnapshotLine, TaxReturnEvent,
} from "./model";
import { EMPLOYEE_CLAIMS_SUBLEDGER } from "./model";
import { AMOUNT_MAX, QUANTITY_MAX_SCALE, RATE_MAX_SCALE, abs, convert, isFraction, normalizeDecimal, parseDecimal, pow10, rateProblem, ratio, roundDiv, sum, withinAmountCap } from "./money";
import { checkRevaluation, mayRevalue, revaluationJournalProblems, revaluationRequestProblems, revaluationScope, REVALUATION_JOBS, REVALUATION_ROLES } from "./revaluation";
import { dimensionSetId, isActiveOn, isIsoDate } from "./setup";
import { authoritiesFiledBy, needsRegistration, registrationFor, unregisteredTaxEntries, waitingTaxMoves } from "./tax-setup";
import { isStorableText } from "./text";
import type { CommitPlan, CommitTx, LedgerSetup, LedgerStore, TaxEntryScope } from "./store";

export const OUT_OF_SCOPE = "OUT_OF_SCOPE";
const STATED_AMOUNT_TYPES: readonly JournalType[] = ["opening", "migration", "reversal"];
const MANUAL_SOURCES = ["manual_journal"];
/**
 * Opening and migration journals may state converted amounts, and migration
 * skips fund balancing, so they come only from their own flows (the
 * opening-balance flow and the importer, MIG-4) and only from a principal
 * allowed to load balances (LED-9).
 */
export const BALANCE_LOAD_SOURCES: Readonly<Partial<Record<JournalType, string>>> = { opening: "opening_balances", migration: "migration" };
export const BALANCE_LOAD_ROLES: readonly string[] = ["admin", "import_balances"];
/** Who may release a proposal. Permission keys replace role strings in M3 (CTL-1). */
export const APPROVAL_ROLES: readonly string[] = ["approve_journals", "admin"];
/** A source version is kept in an integer column (LED-9). */
const SOURCE_VERSION_MAX = 2 ** 31 - 1;

export interface EngineOptions {
  /** Injectable clock for tests. Returns an ISO timestamp in UTC. */
  now?: () => string;
}

/** What validation needs beyond setup: the journals a request reverses. */
interface ReversalFacts {
  get(journalId: Id): ReversalFact | undefined;
}

interface ReversalFact {
  exists: boolean;
  reversed: boolean;
  original?: PostedJournal | undefined;
}

/** What validation needs to know about the request beyond its journals. */
interface RequestFacts {
  /** The request's settlements: each settlement journal belongs to exactly one. */
  settlements: readonly SettlementDraft[];
  taxEntries: readonly TaxEntryDraft[];
  /** Tax entries that move tax their document's stored entries left waiting (waitingTaxMoves). */
  moves: ReadonlySet<Id>;
  taxReturn?: TaxReturnEvent | undefined;
  revaluation?: PostingRequest["revaluation"];
  /** What else the request carries, by field name, which a revaluation posting may not. */
  carries: readonly string[];
}

/** Refusals of a run's start that mean another run changed what stands while it was built (LED-9, #124). */
const STANDING_CHANGED: readonly string[] = ["JOURNAL_ALREADY_REVERSED", "REVALUATION_OVERLAP"];
/** How many times a run's start is built again from what stands before it gives up (REVALUATION_BUSY). */
const START_ATTEMPTS = 3;

export class PostingEngine {
  private readonly now: () => string;

  constructor(private readonly store: LedgerStore, options: EngineOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async submit(request: PostingRequest): Promise<PostingResult> {
    if (!request.revaluation?.start) return this.submitOnce(request);
    // A run's start reverses whatever earlier runs of its period left standing when it commits
    // (LED-9, #124). The engine works that out as it builds the posting, and the commit checks it
    // again under the locks. If another run changed it in between, the posting is built again from
    // what stands then. A run still posting its parts changes it with each part, so a start that
    // keeps losing to one is refused: nothing of it has posted, and the other run goes on.
    // A start that brings journals of its own is refused after the replay check (submitOnce).
    if (request.journals.length > 0) return this.submitOnce(request);
    for (let attempt = 1; ; attempt++) {
      const r = await this.submitOnce(await this.withStartReversals(request), request);
      if (r.status !== "refused" || !r.errors.every((e) => STANDING_CHANGED.includes(e.code))) return r;
      if (attempt >= START_ATTEMPTS) {
        return refused({
          code: "REVALUATION_BUSY", field: "revaluation",
          message: "Another revaluation of this entity and period changed what stands each time this one tried to start; it may still be posting. Run this one again when it has finished",
        });
      }
    }
  }

  /**
   * One pass of the pipeline. `asked` is the request as its caller sent it,
   * when the engine added to it (a run's start): its hash is what a replay
   * of the request matches.
   */
  private async submitOnce(request: PostingRequest, asked: PostingRequest = request): Promise<PostingResult> {
    const setup = await this.store.setup();

    // ---- 1. Identify ------------------------------------------------------
    const principal = setup.principal(request.principalId);
    if (!principal) return refused({ code: "PRINCIPAL_UNKNOWN", message: "Unknown principal" });
    const keyScope = scopeOf(request);
    const requestHash = requestHashOf(asked, setup);

    // A person's request may outrank an AI agent's waiting proposal under the same key (see
    // `returnAgentProposal`). Each replay check judges the proposal it reads itself, so a proposal
    // that lands between two reads is judged too.
    const outranked = (p: Proposal) => request.mode === "post" && outranks(request, requestHash, principal, p, (id) => setup.principal(id));
    if (request.mode !== "validate") {
      const replay = await this.replay(keyScope, request.key, requestHash, outranked);
      if (replay) return replay;
    }
    // A run's start brings no journals of its own; the engine adds its reversals (submit, #124).
    if (asked === request && request.revaluation?.start && request.journals.length > 0) {
      return refused({
        code: "REVALUATION_INVALID", field: "journals",
        message: "A run's start carries no journals: it reverses what earlier runs of its period left standing, which the engine works out",
      });
    }

    // ---- 2. Derive (manual journals: the drafts are the journals) ---------
    // ---- 3. Enrich and 4. Balance ----------------------------------------
    const moves = await this.movesOf(setup, request.taxEntries ?? []);
    const built = buildSnapshot(setup, request, moves);
    const snapshot = built.snapshot;
    const token = hashOf(snapshot);

    // ---- 5. Validate ------------------------------------------------------
    const reversals = await this.reversalFacts(snapshot);
    const errors = [...built.errors, ...validate(setup, snapshot, principal, reversals, factsOf(request, moves))];

    // ---- 6. Authorize ----------------------------------------------------
    errors.push(...authorize(principal));
    // Whoever posts directly approves what they post: never an entry on their own records (CTL-4, DOC-15). An AI
    // agent's posting is a proposal, which someone else releases. The commit checks again, by each item's own party.
    if (request.mode !== "propose" && principal.kind !== "ai_agent") errors.push(...ownRecordProblems(setup, request, [principal]));
    // Nothing pays or settles with a party while a change to its bank details waits (CTL-7). The commit checks again.
    errors.push(...paymentHoldProblems(setup, request, snapshot.journals));
    // A request that outranks a waiting proposal is told its own errors, not that the key is taken.
    if (errors.length > 0) return (await this.replayBeforeRefusal(request, keyScope, requestHash, outranked)) ?? { status: "refused", errors };

    if (request.token !== undefined && request.token !== token) {
      return (await this.replayBeforeRefusal(request, keyScope, requestHash, outranked))
        ?? refused({ code: "SNAPSHOT_STALE", message: "The ledger or setup changed since this was validated; validate again" });
    }
    if (request.mode === "validate") return { status: "valid", snapshot, token };

    // ---- 7. Decide --------------------------------------------------------
    // AI posting autonomy is an open decision, so AI agents are propose-only (AI-1, AI-4).
    if (request.mode === "propose" || principal.kind === "ai_agent") {
      const proposal: Proposal = {
        id: uuidv7(), keyScope, key: request.key, requestHash, request: structuredClone(request),
        snapshotHash: token, proposedBy: principal.id, status: "waiting", approvedBy: [],
      };
      try {
        await this.store.commit({ entityIds: [], keys: [{ keyScope, key: request.key }], journalIds: [] }, (tx) => {
          if (tx.findPosting(keyScope, request.key) || tx.findProposalByKey(keyScope, request.key)) {
            throw new Error("Unique violation: request key");
          }
          tx.saveProposal(proposal);
        });
      } catch (e) {
        const answer = await this.afterUniqueViolation(e, keyScope, request.key, requestHash);
        if (answer) return answer;
        throw e;
      }
      return { status: "proposed", proposalId: proposal.id, token, replay: false };
    }

    // ---- 8. Commit --------------------------------------------------------
    return this.commit(request, snapshot, token, keyScope, requestHash, principal.id, [], undefined, undefined, moves);
    // ---- 9. Publish: change feed, webhooks and outbox arrive with M5/M7. ---
  }

  /**
   * Releases a waiting proposal. Approvers sign its snapshot hash (CTL-4, AI-6).
   *
   * Unlike submit(), a refusal here never turns into a replay. approve() takes
   * no request key from its caller: it is one person's decision about one
   * proposal, not a retryable request. If a second approver loses a race to
   * the first, telling them "posted" would record a release they didn't make
   * (approvedBy names only the winner). Their refusal is safe to act on: a
   * retry finds the proposal released and gets PROPOSAL_NOT_WAITING. Under
   * the commit lock, the posting key check still returns the committed
   * posting rather than posting twice.
   */
  async approve(proposalId: Id, approverId: Id): Promise<PostingResult> {
    const setup = await this.store.setup();
    const proposal = await this.store.loadProposal(proposalId);
    const approver = setup.principal(approverId);
    if (!approver) return refused({ code: "PRINCIPAL_UNKNOWN", message: "Unknown approver" });
    if (!proposal || proposal.status !== "waiting") {
      return refused({ code: "PROPOSAL_NOT_WAITING", message: "No waiting proposal with that ID" });
    }
    // Who may release: one check, repeated under the locks in commit().
    const problems = approverProblems(setup, proposal, approverId);
    if (problems.length > 0) return { status: "refused", errors: problems };
    const proposer = setup.principal(proposal.proposedBy);
    // The proposer is authorized again: it may have changed while the proposal waited.
    if (!proposer) return refused({ code: "PRINCIPAL_UNKNOWN", message: "The proposer no longer exists" });
    const unauthorized = authorize(proposer);
    if (unauthorized.length > 0) return { status: "refused", errors: unauthorized };

    // Release reruns validation and authorization; it never re-enriches into
    // something different. If the snapshot no longer matches, it goes back.
    const moves = await this.movesOf(setup, proposal.request.taxEntries ?? []);
    const built = buildSnapshot(setup, proposal.request, moves);
    const token = hashOf(built.snapshot);
    const reversals = await this.reversalFacts(built.snapshot);
    const errors = [...built.errors, ...validate(setup, built.snapshot, proposer ?? approver, reversals, factsOf(proposal.request, moves))];
    if (errors.length > 0) return { status: "refused", errors };
    if (token !== proposal.snapshotHash) {
      return refused({ code: "SNAPSHOT_STALE", message: "The proposal no longer posts what was proposed; it returns to its proposer" });
    }
    return this.commit(
      proposal.request, built.snapshot, token, proposal.keyScope, proposal.requestHash,
      proposal.proposedBy, [approver.id], proposal, undefined, moves,
    );
  }

  /**
   * A run's start with its journals: the reversal of every journal earlier
   * runs of the job left standing for its entity and period, each on its own
   * date, and the modules they posted under, which must be open too. One
   * posting reverses all of it, or the start is refused (LED-9).
   */
  private async withStartReversals(request: PostingRequest): Promise<PostingRequest> {
    const rv = request.revaluation!;
    const setup = await this.store.setup();
    // An unknown job, entity or period reverses nothing: validation refuses the start.
    if (!REVALUATION_JOBS.includes(rv.job) || !setup.entity(rv.entityId) || !setup.period(rv.periodId)) return request;
    const standing = await this.store.loadStandingRevaluationJournals(rv.job, rv.entityId, rv.periodId);
    const own = request.module ?? "gl";
    const modules = [...new Set([...(request.otherModules ?? []), ...standing.map((j) => j.module)])].filter((m) => m !== own).sort();
    return { ...request, journals: standing.map((j) => reversalDraft(j)), ...(modules.length ? { otherModules: modules } : {}) };
  }

  /** Reverses a posted journal with a linked reversal (LED-2). */
  async reverse(args: { journalId: Id; key: string; principalId: Id; effectiveDate?: string }): Promise<PostingResult> {
    const original = await this.store.loadJournal(args.journalId);
    if (!original) return refused({ code: "JOURNAL_UNKNOWN", message: "No such journal" });
    return this.submit({
      mode: "post", key: args.key, principalId: args.principalId,
      source: original.source, module: original.module,
      journals: [reversalDraft(original, args.effectiveDate)],
    });
  }

  /** A correction: a reversal and a replacement in one commit, sharing a correction ID. */
  async correct(args: { journalId: Id; key: string; principalId: Id; replacement: DraftJournal }): Promise<PostingResult> {
    const original = await this.store.loadJournal(args.journalId);
    if (!original) return refused({ code: "JOURNAL_UNKNOWN", message: "No such journal" });
    return this.submit({
      mode: "post", key: args.key, principalId: args.principalId,
      source: original.source, module: original.module,
      correctionId: uuidFromHash(hashOf({ correcting: original.id })),
      journals: [reversalDraft(original), args.replacement],
    });
  }

  // =========================================================================

  /** `outranked`: a waiting proposal this request may return instead (see `returnAgentProposal`), so it doesn't answer. */
  private async replay(keyScope: string, key: string, requestHash: string, outranked?: (p: Proposal) => boolean): Promise<PostingResult | undefined> {
    const posted = await this.store.loadPosting(keyScope, key);
    if (posted) {
      if (posted.requestHash !== requestHash) {
        return refused({ code: "IDEMPOTENCY_CONFLICT", message: "This request key was used for different content" });
      }
      return { status: "posted", postingId: posted.id, journalIds: posted.journalIds, token: "", replay: true, response: posted.response };
    }
    const proposal = await this.store.loadProposalByKey(keyScope, key);
    if (proposal && !outranked?.(proposal)) {
      if (proposal.requestHash !== requestHash) {
        return refused({ code: "IDEMPOTENCY_CONFLICT", message: "This request key was used for different content" });
      }
      return { status: "proposed", proposalId: proposal.id, token: proposal.snapshotHash, replay: true };
    }
    return undefined;
  }

  /**
   * What a request key already holds for this intent (LED-12): its replay, a
   * conflict if the key was used for another intent, or nothing. Services call
   * this before their own checks, which read state a twin may have moved.
   */
  async replayOf(keyScope: string, key: string, intentHash: string): Promise<PostingResult | undefined> {
    return this.replay(keyScope, key, intentRequestHash(intentHash));
  }

  /**
   * A twin of this request may have committed after the replay check at step
   * 1, so validation saw its effects (an original already reversed, an item
   * already settled). The retry gets the twin's result, not a refusal (LED-12).
   */
  private async replayBeforeRefusal(
    request: PostingRequest, keyScope: string, requestHash: string, outranked?: (p: Proposal) => boolean,
  ): Promise<PostingResult | undefined> {
    if (request.mode === "validate") return undefined;
    return this.replay(keyScope, request.key, requestHash, outranked);
  }

  private async reversalFacts(snapshot: Snapshot): Promise<ReversalFacts> {
    const facts = new Map<Id, ReversalFact>();
    for (const j of snapshot.journals) {
      if (!j.reversesJournalId || facts.has(j.reversesJournalId)) continue;
      const target = await this.store.loadJournal(j.reversesJournalId);
      facts.set(j.reversesJournalId, {
        exists: target !== undefined,
        reversed: target ? await this.store.loadIsReversed(target.id) : false,
        original: target,
      });
    }
    return facts;
  }

  /**
   * The request's tax entries that move tax stored entries of their document
   * left waiting (waitingTaxMoves), read only for documents with an entry the
   * backstop would otherwise refuse. Stored entries never change, so what is
   * read here holds at commit; another move landing first only lowers what
   * waits, and the commit's ledger balances still hold.
   */
  private async movesOf(s: LedgerSetup, entries: readonly TaxEntryDraft[]): Promise<ReadonlySet<Id>> {
    const docs = [...new Set(entries.flatMap((e) => (e.documentId !== undefined && needsRegistration(e) && unregisteredTaxEntries(s, [e]).length ? [e.documentId] : [])))];
    if (!docs.length) return new Set();
    const stored: TaxEntry[] = [];
    for (const id of docs) stored.push(...(await this.store.loadTaxEntriesFor(id)));
    return waitingTaxMoves(entries.filter((e) => e.documentId !== undefined && docs.includes(e.documentId)), stored);
  }

  /**
   * Step 8: the only code that writes journals. One transaction.
   *
   * A posting that may return an AI agent's proposal (`returnAgentProposal`)
   * logs the return in the organization's audit chain. It locks that chain
   * only when a proposal holds its key as the commit starts; if one lands
   * after that, the commit runs once more with the chain locked (`logReturn`).
   */
  private async commit(
    request: PostingRequest, snapshot: Snapshot, token: string, keyScope: string, requestHash: string,
    postedBy: Id, approvedBy: Id[], proposal?: Proposal, logReturn?: boolean, moves: ReadonlySet<Id> = new Set(),
  ): Promise<PostingResult> {
    const mayReturn = !proposal && request.returnAgentProposal === true;
    const lockAudit = mayReturn && (logReturn ?? (await this.store.loadProposalByKey(keyScope, request.key)) !== undefined);
    const ev = request.documentEvent;
    const settlements = request.settlements ?? [];
    const newItems = [...(ev?.openItems ?? []), ...(request.openItems ?? [])];
    const plan: CommitPlan = {
      entityIds: [...new Set([...snapshot.journals.map((j) => j.entityId), ...settlements.map((x) => x.entityId)])].sort(),
      keys: [{ keyScope, key: request.key }],
      journalIds: snapshot.journals.flatMap((j) => (j.reversesJournalId ? [j.reversesJournalId] : [])),
      documentIds: ev ? [ev.documentId] : [],
      numberKeys: ev?.number ? [ev.number.key] : [],
      openItemIds: [...new Set([
        ...snapshot.journals.flatMap((j) => j.lines.flatMap((l) => (l.subledgerRecordId ? [l.subledgerRecordId] : []))),
        ...settlements.flatMap((x) => [x.debitItemId, x.creditItemId]),
        ...(ev?.dueDates ?? []).map((d) => d.itemId),
      ])].sort(),
      // Each settlement's own ID too: the commit checks it isn't already taken.
      settlementIds: [...new Set(settlements.flatMap((x) => (x.releasesSettlementId ? [x.id, x.releasesSettlementId] : [x.id])))],
      depositItemIds: [...new Set(settlements.flatMap((x) => (x.type === "deposit" && x.differenceJournal !== undefined ? [x.debitItemId, x.creditItemId] : [])))].sort(),
      taxEntryIds: [
        ...(request.taxReturn?.action === "file" ? [...request.taxReturn.taxReturn.entryIds, ...(request.taxReturn.taxReturn.reportedEntryIds ?? [])] : []),
        // The stored entries that this posting's entries undo, read under the locks.
        ...(request.taxEntries ?? []).flatMap((x) => x.reverses ?? []),
      ],
      // The return itself, and the returns whose credit it carries or settles with it.
      taxReturnIds: !request.taxReturn ? [] : request.taxReturn.action === "file"
        ? [request.taxReturn.taxReturn.id, ...(request.taxReturn.taxReturn.carriedReturnIds ?? [])]
        : [request.taxReturn.returnId, ...(request.taxReturn.carriedReturnIds ?? [])],
      ...(lockAudit ? { auditScopes: [null], commandKey: returnKeyOf(keyScope, request.key) } : {}),
      ...(snapshot.revaluation ? { revaluation: snapshot.revaluation } : {}),
    };
    // A revaluation run reads its entity's ledger under the entity's lock, even when it posts nothing (LED-9).
    if (snapshot.revaluation && !plan.entityIds.includes(snapshot.revaluation.entityId)) {
      plan.entityIds = [...plan.entityIds, snapshot.revaluation.entityId].sort();
    }
    // A return locks its entity's tax, so it takes the entity's chain lock even when nothing posts.
    const returnEntity = request.taxReturn?.action === "file" ? request.taxReturn.taxReturn.entityId : request.taxReturn?.entityId;
    // So does any posting that writes tax entries: a return being filed counts them under that lock.
    for (const id of [returnEntity, ...(request.taxEntries ?? []).map((e) => e.entityId)]) {
      if (id && !plan.entityIds.includes(id)) plan.entityIds = [...plan.entityIds, id].sort();
    }
    if (request.taxReturn?.action === "file" && request.taxReturn.taxEntryCount !== undefined) plan.taxEntryScopes = [entryScopeOf(request.taxReturn.taxReturn)];
    try {
      return await this.store.commit(plan, (tx) => {
        // The request key goes in first, under a unique constraint.
        const existing = tx.findPosting(keyScope, request.key);
        if (existing) {
          if (existing.requestHash !== requestHash) {
            // Under a released proposal's key, only the posting that returned it can differ.
            return refused(proposal
              ? { code: "PROPOSAL_NOT_WAITING", message: "This proposal is no longer waiting: a person posted in its place, and it went back to its proposer" }
              : { code: "IDEMPOTENCY_CONFLICT", message: "This request key was used for different content" });
          }
          return { status: "posted", postingId: existing.id, journalIds: existing.journalIds, token, replay: true, response: existing.response } as const;
        }
        // One key names one outcome (LED-12): a live proposal under this key,
        // other than the one being released, holds it. The catch below
        // answers with that proposal, or a conflict if its content differs.
        // The one exception: an AI agent's proposal waiting under this key for
        // something else goes back to the agent, because the person wins.
        const held = tx.findProposalByKey(keyScope, request.key);
        const poster = tx.principal(postedBy);
        const returned = !proposal && held && poster && outranks(request, requestHash, poster, held, (id) => tx.principal(id)) ? held : undefined;
        if (held && held.id !== proposal?.id && !returned) throw new Error("Unique violation: request key");
        if (returned && !lockAudit) throw new ReturnNotLogged();

        // Repeat every state-dependent check under the locks.
        const recheck = recheckUnderLock(tx, snapshot, postedBy);
        // Approvers as of now, by the same check as at approval time (AI-6, CTL-4), with each item's own party.
        const itemOf = (id: Id) => newItems.find((i) => i.id === id) ?? tx.openItem(id);
        if (proposal) for (const id of approvedBy) recheck.push(...approverProblems(tx, proposal, id, itemOf));
        // The document must still be where the request found it (invariant 12).
        const doc = ev ? tx.documentState(ev.documentId) : undefined;
        if (ev && (!doc || doc.status !== ev.expect.status || doc.version !== ev.expect.version || doc.eventCount !== ev.expect.eventCount
          || (ev.version && ev.version.number !== doc.version + 1))) {
          recheck.push({ code: "DOCUMENT_STALE", message: "The document changed while this was being posted; open it again" });
        }
        // A due date changes only on an item of this document, together with the version that says so.
        for (const d of ev?.dueDates ?? []) {
          if (!ev?.version || tx.openItem(d.itemId)?.documentId !== ev.documentId) {
            recheck.push({ code: "SUBLEDGER_RECORD_MISSING", message: "A due date changes only on an item of this document, with a new version" });
          }
        }
        // Every control line names a record of the subledger that owns the account (invariant 10).
        const opened = new Map(newItems.map((i) => [i.id, i]));
        snapshot.journals.forEach((j, ji) => j.lines.forEach((l) => {
          if (!l.subledgerRecordId || !l.subledgerKind) return;
          const item = opened.get(l.subledgerRecordId) ?? tx.openItem(l.subledgerRecordId);
          if (!item) {
            recheck.push({ code: "SUBLEDGER_RECORD_MISSING", message: "The line names an item that doesn't exist", journal: ji, line: l.lineNo });
          } else if (item.subledger !== l.subledgerKind || item.controlAccountId !== l.accountId || item.entityId !== j.entityId) {
            recheck.push({ code: "SUBLEDGER_MISMATCH", message: "The line's item belongs to another control account or entity", journal: ji, line: l.lineNo });
          } else if (l.partyId !== item.partyId) {
            // The line carries its item's party, so no item is paid or settled under another party's name (DOC-15).
            recheck.push({ code: "SUBLEDGER_MISMATCH", message: "A line on a control account carries its item's party", journal: ji, line: l.lineNo, field: "partyId" });
          }
        }));
        // A direct post is its poster's own approval: never of an entry on their own records, by each item's own party.
        if (!proposal && poster) recheck.push(...ownRecordProblems(tx, request, [poster], itemOf));
        // A party put on payment hold since validation, or a proposal released while its party is held (CTL-7).
        recheck.push(...paymentHoldProblems(tx, request, snapshot.journals, { itemOf, itemOpening: (id) => tx.itemOpening(id) }));
        recheck.push(...checkOwnedJournalReversals(tx, snapshot, settlements));
        recheck.push(...checkSettlements(tx, snapshot, settlements, opened));
        recheck.push(...checkSettlementValues(tx, snapshot, settlements, opened));
        recheck.push(...checkDifferenceAccounts(tx, snapshot, settlements, opened, ev));
        recheck.push(...checkItemsPastZero(tx, snapshot, settlements, opened));
        recheck.push(...checkTaxEntries(snapshot, request.taxEntries ?? []));
        // Each charge needs a registration in force on its tax date as the commit sees it, whatever was read before (LED-15).
        recheck.push(...unregisteredTaxEntries(tx, request.taxEntries ?? [], moves));
        const functionalBases = functionalBasesOf(tx, snapshot, request.taxEntries ?? [], recheck);
        const tr = request.taxReturn;
        if (tr?.action === "file") {
          if (tx.taxReturn(tr.taxReturn.id)) recheck.push({ code: "TAX_RETURN_INVALID", message: "That return is already filed" });
          if (new Set(tr.taxReturn.authorities).size !== tr.taxReturn.authorities.length) {
            recheck.push({ code: "TAX_RETURN_INVALID", message: "A return names each authority once" });
          }
          // A return filed for a registration is its entity's, for authorities it files for (LED-16).
          const reg = tr.taxReturn.registrationId === undefined ? undefined : tx.taxRegistration(tr.taxReturn.registrationId);
          if (tr.taxReturn.registrationId !== undefined && (!reg || reg.entityId !== tr.taxReturn.entityId || !tr.taxReturn.authorities.includes(reg.authority)
            || !tr.taxReturn.authorities.every((a) => authoritiesFiledBy(tx, reg, tr.taxReturn.from, tr.taxReturn.to).includes(a)))) {
            recheck.push({ code: "TAX_RETURN_INVALID", message: "A return is filed for a registration of its own entity, for authorities that registration files for" });
          } else if (reg && (tr.taxReturn.from < reg.validFrom || (reg.validTo !== undefined && tr.taxReturn.to > reg.validTo))) {
            recheck.push({ code: "TAX_RETURN_INVALID", message: `A return filed for a registration covers its days: ${reg.validFrom} to ${reg.validTo ?? "now"}` });
          }
          for (const id of tr.taxReturn.entryIds) {
            if (!tx.taxEntryExists(id)) recheck.push({ code: "TAX_RETURN_INVALID", message: `Tax entry ${id} doesn't exist` });
            else if (tx.taxEntryEntity(id) !== tr.taxReturn.entityId) recheck.push({ code: "TAX_RETURN_INVALID", message: `Tax entry ${id} belongs to another entity` });
            else if (tx.filedIn(id)) recheck.push({ code: "TAX_ENTRY_FILED", message: "An entry in this return was filed in another while it was prepared; prepare it again" });
          }
          // Zero-rated and exempt entries are reported, not locked: once to each authority (LED-16).
          for (const id of tr.taxReturn.reportedEntryIds ?? []) {
            if (!tx.taxEntryExists(id)) recheck.push({ code: "TAX_ENTRY_UNKNOWN", message: `Tax entry ${id} doesn't exist` });
            else if (tx.taxEntryEntity(id) !== tr.taxReturn.entityId) recheck.push({ code: "TAX_RETURN_INVALID", message: `Tax entry ${id} belongs to another entity` });
            else {
              // Never twice to one authority: the return reports an entry to the authorities it names for it
              // (all of its own, unless it says fewer), and none of those may have had it.
              const to = tr.taxReturn.reportedAuthorities?.[id] ?? tr.taxReturn.authorities;
              if (!to.length || new Set(to).size !== to.length || to.some((a) => !tr.taxReturn.authorities.includes(a))) {
                recheck.push({ code: "TAX_RETURN_INVALID", message: "A return reports an entry to one or more of its own authorities, each once" });
              } else if (to.some((a) => tx.reportedTo(id).has(a))) {
                recheck.push({ code: "TAX_ENTRY_REPORTED", message: "An entry this return reports was reported to one of the same authorities by another return while it was prepared; prepare it again" });
              }
            }
          }
          if (Object.keys(tr.taxReturn.reportedAuthorities ?? {}).some((id) => !(tr.taxReturn.reportedEntryIds ?? []).includes(id))) {
            recheck.push({ code: "TAX_RETURN_INVALID", message: "A return names authorities only for entries it reports" });
          }
          // Prepared from the tax entries that can join it as they stand now (an approval reaches here later than its proposal).
          if (tr.taxEntryCount !== undefined && tr.taxEntryCount !== tx.taxEntryCount(entryScopeOf(tr.taxReturn))) {
            recheck.push({ code: "TAX_RETURN_STALE", message: "Tax entries that join this return have been added since it was prepared; prepare it again and check the figures" });
          }
          // A credit carried from an earlier return: owed back, unsettled, for the same registration, carried once.
          const carried = tr.taxReturn.carriedReturnIds ?? [];
          if (new Set(carried).size !== carried.length || carried.includes(tr.taxReturn.id)) {
            recheck.push({ code: "TAX_RETURN_INVALID", message: "A return carries each earlier credit once" });
          }
          for (const id of carried) {
            const c = tx.taxReturn(id);
            if (!c || c.entityId !== tr.taxReturn.entityId || !sameAuthorities(c.authorities, tr.taxReturn.authorities)) {
              recheck.push({ code: "TAX_RETURN_INVALID", message: `Return ${id} isn't an earlier return for the same entity and authorities` });
            } else if (c.status !== "filed" || c.amountDue >= 0n || tx.carriedInto(id)) {
              recheck.push({ code: "TAX_RETURN_INVALID", message: "A credit this return carries was refunded or carried by another return while it was prepared; prepare it again" });
            }
          }
        } else if (tr?.action === "remit") {
          const r = tx.taxReturn(tr.returnId);
          if (!r || r.status !== "filed") recheck.push({ code: "TAX_RETURN_INVALID", message: r ? "That return is already paid" : "No such return" });
          else if (tr.entityId !== undefined && tr.entityId !== r.entityId) recheck.push({ code: "TAX_RETURN_INVALID", message: "That return belongs to another entity" });
          else if (tx.carriedInto(r.id)) recheck.push({ code: "TAX_RETURN_INVALID", message: "That return's credit was carried into a later return, which settles it" });
          else {
            // Settling a return settles every return whose credit it carried: the request must name exactly those.
            const named = new Set(tr.carriedReturnIds ?? []);
            const chain = carriedChain(tx, r, named);
            if (chain === undefined || chain.length !== named.size || chain.some((c) => !named.has(c.id))) {
              recheck.push({ code: "TAX_RETURN_INVALID", message: "The returns settled with this one aren't the ones whose credit it carried; try again" });
            } else if (chain.some((c) => c.status !== "filed")) {
              recheck.push({ code: "TAX_RETURN_INVALID", message: "A return whose credit this one carried is already paid" });
            }
          }
        }
        // What a revaluation run read is still what the ledger holds, and the run still stands (LED-9).
        recheck.push(...checkRevaluation(tx, snapshot, request));
        if (recheck.length > 0) {
          // A proposed filing that no longer matches the ledger can never be approved as it is: it
          // returns to its proposer, which frees its request key so the return can be prepared and filed again.
          if (proposal && tr?.action === "file" && recheck.some((e) => RETURNS_A_FILING.includes(e.code))) tx.saveProposal({ ...proposal, status: "returned" });
          return { status: "refused", errors: recheck } as const;
        }

        const postingId = uuidv7();
        const recordedAt = this.now();
        const postingGroupId = snapshot.journals.length > 1 ? postingId : undefined;
        const journalIds: Id[] = [];
        tx.insertPosting({ id: postingId, keyScope, key: request.key, requestHash, principalId: postedBy, journalIds, committedAt: recordedAt, response: request.response });
        for (const sj of snapshot.journals) {
          const head = tx.chainHead(sj.entityId);
          const id = uuidv7();
          const lines: PostedLine[] = sj.lines.map(({ description, ...l }) => ({
            ...l, id: uuidv7(), descriptionDigest: description ? storeText(tx, description) : undefined,
          }));
          const unhashed: Omit<PostedJournal, "hash"> = {
            id, postingId, entityId: sj.entityId, layerId: sj.layerId, sequenceNo: head.sequenceNo + 1,
            effectiveDate: sj.effectiveDate, periodId: sj.periodId, recordedAt, type: sj.type, module: sj.module,
            source: journalSource(snapshot.source), postingGroupId, reversesJournalId: sj.reversesJournalId,
            correctionId: snapshot.correctionId, postedBy, approvedBy,
            functionalCurrency: sj.functionalCurrency, reportingCurrency: sj.reportingCurrency,
            descriptionDigest: sj.description ? storeText(tx, sj.description) : undefined,
            hashVersion: 1, prevHash: head.hash, lines,
          };
          tx.appendJournal({ ...unhashed, hash: journalHash(unhashed) });
          journalIds.push(id);
        }
        if (proposal) {
          tx.saveProposal({ ...proposal, status: "posted", approvedBy: [...proposal.approvedBy, ...approvedBy] });
        }
        // Returned in the same commit as the posting that replaces it, which frees its key, and logged.
        if (returned) {
          tx.saveProposal({ ...returned, status: "returned" });
          tx.appendAudit(returnEntry(tx, returned, keyScope, request.key, requestHash, postedBy, postingId, recordedAt));
        }
        // Open items go in before the settlements that pair them.
        for (const item of newItems) tx.addOpenItem(item);
        // A run starts as the job's next number for its entity and period, under the entity's lock (LED-9).
        const rv = request.revaluation;
        if (rv?.start) {
          const runNumber = tx.revaluationRuns().reduce((n, r) => Math.max(n, r.runNumber), 0) + 1;
          tx.addRevaluationRun({
            ...rv.start, id: rv.runId, job: rv.job, entityId: rv.entityId, periodId: rv.periodId, runNumber, postingId, principalId: postedBy, startedAt: recordedAt,
          });
        }
        // The journals are appended above, so item balances already include their lines.
        if (request.taxReturn?.action === "file") tx.addTaxReturn(withReportedAuthorities(request.taxReturn.taxReturn));
        if (request.taxReturn?.action === "remit") {
          for (const id of [request.taxReturn.returnId, ...(request.taxReturn.carriedReturnIds ?? [])]) tx.markTaxReturnPaid(id, postingId);
        }
        (request.taxEntries ?? []).forEach(({ journal, reverses: _reverses, ...e }, i) => {
          tx.addTaxEntry({ ...e, functionalBase: functionalBases[i], postingId, journalId: journal === undefined ? undefined : journalIds[journal] });
        });
        for (const { differenceJournal, taxJournal, ...st } of settlements) {
          tx.addSettlement({
            ...st, postingId, recordedAt,
            differenceJournalId: differenceJournal === undefined ? undefined : journalIds[differenceJournal],
            taxJournalId: taxJournal === undefined ? undefined : journalIds[taxJournal],
          });
        }
        let number: string | undefined;
        if (ev && doc) {
          number = doc.number ?? (ev.number ? `${ev.number.prefix}-${String(tx.allocateNumber(doc.entityId, ev.number.key)).padStart(6, "0")}` : undefined);
          if (ev.version) tx.saveDocumentVersion(doc.id, ev.version.number, ev.version.payload);
          for (const d of ev.dueDates ?? []) {
            if (ev.version) tx.setItemDueDate({ itemId: d.itemId, dueDate: d.dueDate, documentVersion: ev.version.number, postingId, recordedAt });
          }
          const own = ev.keepJournals ? doc.journalIds : ev.documentJournals ? ev.documentJournals.map((i) => journalIds[i]!).filter(Boolean) : journalIds;
          tx.setDocumentState({ ...doc, status: ev.status, number, journalIds: own, eventCount: doc.eventCount + 1, version: ev.version?.number ?? doc.version });
        }
        return { status: "posted", postingId, journalIds, token, replay: false, number, response: request.response } as const;
      });
    } catch (e) {
      if (e instanceof ReturnNotLogged && !lockAudit) {
        return this.commit(request, snapshot, token, keyScope, requestHash, postedBy, approvedBy, proposal, true, moves);
      }
      const answer = await this.afterUniqueViolation(e, keyScope, request.key, requestHash);
      if (answer) return answer;
      const tooLarge = outOfRange(e);
      if (tooLarge) return refused(tooLarge);
      throw e;
    }
  }

  /**
   * What a store's "Unique violation" becomes (LED-12). Only a violation of
   * the request key is answered with a replay: the same key lost a race, so
   * it gets the winner's answer. Any other duplicate is refused by what was
   * duplicated, on a direct post and on a release alike; a replay there would
   * answer a release with its own waiting proposal. A violation the engine
   * has no name for isn't a duplicate the caller sent: it is returned as
   * undefined so the caller rethrows it.
   */
  private async afterUniqueViolation(e: unknown, keyScope: string, key: string, requestHash: string): Promise<PostingResult | undefined> {
    if (!isUniqueViolation(e)) return undefined;
    const what = (e as Error).message.replace(/^Unique violation:?\s*/, "");
    if (what.startsWith("request key")) {
      return (await this.replay(keyScope, key, requestHash))
        ?? refused({ code: "DUPLICATE_RECORD", message: "This request key was in use while this was being posted; send the request again" });
    }
    const error = duplicateError(what);
    return error ? refused(error) : undefined;
  }
}

// ---------------------------------------------------------------------------
// Steps 3 and 4: enrich and balance
// ---------------------------------------------------------------------------

/** Fill periods, rates, amounts, tax codes and dimension sets; add engine lines. */
function buildSnapshot(s: LedgerSetup, request: PostingRequest, moves: ReadonlySet<Id> = new Set()): { snapshot: Snapshot; errors: LedgerError[] } {
  const errors: LedgerError[] = requestShapeErrors(request);
  const org = s.organization();
  const module = request.module ?? "gl";
  const setupVersions: Record<string, number> = {};

  const journals = request.journals.map((draft, ji): SnapshotJournal => {
    const conversions: LineConversions = new Map();
    const at = (e: Omit<LedgerError, "journal">) => errors.push({ ...e, journal: ji });
    const entity = s.entity(draft.entityId);
    const type = draft.type ?? (draft.reversesJournalId ? "reversal" : "standard");
    const layerId = draft.layerId ?? s.baseLayerId();
    const functionalCurrency = entity?.functionalCurrency ?? "";
    const reportingCurrency = org.reportingCurrency;

    let periodId = draft.periodId ?? "";
    const dated = isIsoDate(draft.effectiveDate);
    if (!dated) at({ code: "DATE_INVALID", message: "The effective date is a calendar date written YYYY-MM-DD, such as 2026-12-03", field: "effectiveDate" });
    if (entity && dated) {
      if (draft.periodId) {
        const p = s.period(draft.periodId);
        if (!p || p.calendarId !== entity.calendarId || draft.effectiveDate < p.start || draft.effectiveDate > p.end) {
          at({ code: "PERIOD_NOT_FOUND", message: "That period doesn't contain the date for this entity", field: "periodId" });
        }
      } else {
        const p = s.periods(entity.calendarId).find(
          (x) => x.kind === "normal" && draft.effectiveDate >= x.start && draft.effectiveDate <= x.end);
        if (p) periodId = p.id;
        else at({ code: "PERIOD_NOT_FOUND", message: `No period contains ${draft.effectiveDate}`, field: "effectiveDate" });
      }
    }

    const lines: SnapshotLine[] = draft.lines.map((line, li) => {
      const lat = (e: Omit<LedgerError, "journal" | "line">) => at({ ...e, line: li + 1 });
      const account = s.account(line.accountId);
      if (account) setupVersions[`account:${account.id}`] = account.version;
      const txCurrency = line.currency ?? functionalCurrency;
      const txC = s.currency(txCurrency);
      const fC = s.currency(functionalCurrency);
      const rC = s.currency(reportingCurrency);
      if (!txC) lat({ code: "CURRENCY_UNKNOWN", message: `Unknown currency ${txCurrency}`, field: "currency" });
      const txScale = txC?.minorScale ?? 2;
      const functionalScale = fC?.minorScale ?? 2;
      const reportingScale = rC?.minorScale ?? 2;

      // Conversion at posting (LED-9). Stated amounts only on opening,
      // migration and reversal journals.
      let functionalRate: Rate | undefined;
      let reportingRate: Rate | undefined;
      let functionalAmount: bigint;
      let reportingAmount: bigint;
      // How the amounts were converted, if they were: the rounding line needs it (addRoundingLine).
      let toFunctional: ExactRate | undefined;
      let reportingConverted = false;
      const differenceOnly = type === "settlement" && line.amount === 0n && line.functionalAmount !== undefined && line.reportingAmount === undefined;
      // A revaluation line moves home-currency value only (LED-9).
      const revalued = type === "revaluation" && line.amount === 0n && line.functionalAmount !== undefined && line.reportingAmount === undefined;
      if ((line.functionalAmount !== undefined || line.reportingAmount !== undefined) && !STATED_AMOUNT_TYPES.includes(type) && !differenceOnly && !revalued) {
        lat({ code: "STATED_AMOUNT_NOT_ALLOWED", message: "Only opening, migration and reversal journals may state converted amounts, and settlement and revaluation journals on lines with no transaction amount" });
      }
      // A stated rate must fit the rate columns exactly, or the stored
      // journal wouldn't hash as posted (LED-2). A bad rate converts nothing.
      const badRate = line.rate === undefined ? undefined : rateProblem(line.rate);
      if (line.rate !== undefined && (txCurrency === functionalCurrency || line.functionalAmount !== undefined || badRate)) {
        lat({ code: "RATE_INVALID", message: badRate ?? "A stated rate needs a foreign-currency line and no stated amount", field: "rate" });
      }
      if (line.functionalAmount !== undefined) {
        functionalAmount = line.functionalAmount;
      } else if (line.rate !== undefined && badRate) {
        functionalAmount = 0n;
      } else if (line.rate !== undefined && txCurrency !== functionalCurrency) {
        functionalRate = { from: txCurrency, to: functionalCurrency, date: draft.effectiveDate, type: "contract", rate: normalizeDecimal(line.rate), source: "transaction" };
        functionalAmount = convert(line.amount, txScale, functionalRate.rate, functionalScale);
        toFunctional = exactRate(functionalRate.rate, txScale);
      } else if (txCurrency === functionalCurrency) {
        functionalAmount = rescale(line.amount, txScale, functionalScale);
      } else {
        functionalRate = s.rate(txCurrency, functionalCurrency, draft.effectiveDate);
        if (!functionalRate) lat({ code: "RATE_MISSING", message: `No ${txCurrency}→${functionalCurrency} rate on or before ${draft.effectiveDate}`, field: "currency" });
        functionalAmount = functionalRate ? convert(line.amount, txScale, functionalRate.rate, functionalScale) : 0n;
        if (functionalRate) toFunctional = exactRate(functionalRate.rate, txScale);
      }
      if (line.reportingAmount !== undefined) {
        reportingAmount = line.reportingAmount;
      } else if (revalued) {
        // Revaluation moves the functional amount; translation (consolidation) moves reporting amounts.
        // Where the reporting currency is the entity's own, the two are one amount.
        reportingAmount = reportingCurrency === functionalCurrency ? rescale(functionalAmount, functionalScale, reportingScale) : 0n;
      } else if ((differenceOnly || line.rate !== undefined) && reportingCurrency !== functionalCurrency && txCurrency !== reportingCurrency) {
        // A currency difference has no transaction amount, and a stated rate fixes the
        // home-currency value; either way, convert the home-currency value.
        reportingRate = s.rate(functionalCurrency, reportingCurrency, draft.effectiveDate);
        if (!reportingRate) lat({ code: "RATE_MISSING", message: `No ${functionalCurrency}→${reportingCurrency} rate on or before ${draft.effectiveDate}`, field: "currency" });
        reportingAmount = reportingRate ? convert(functionalAmount, functionalScale, reportingRate.rate, reportingScale) : 0n;
        reportingConverted = reportingRate !== undefined;
      } else if (reportingCurrency === functionalCurrency) {
        reportingAmount = rescale(functionalAmount, functionalScale, reportingScale);
        reportingRate = functionalRate;
      } else if (txCurrency === reportingCurrency) {
        reportingAmount = rescale(line.amount, txScale, reportingScale);
      } else {
        reportingRate = s.rate(txCurrency, reportingCurrency, draft.effectiveDate);
        if (!reportingRate) lat({ code: "RATE_MISSING", message: `No ${txCurrency}→${reportingCurrency} rate on or before ${draft.effectiveDate}`, field: "currency" });
        reportingAmount = reportingRate ? convert(line.amount, txScale, reportingRate.rate, reportingScale) : 0n;
        reportingConverted = reportingRate !== undefined;
      }

      // A stated amount in a currency the line already has is that amount:
      // no type unlocks a different one (LED-9). A reversal is checked
      // against its original instead (validate), and a settlement's currency
      // difference has no transaction amount by design.
      if (STATED_AMOUNT_TYPES.includes(type) && type !== "reversal") {
        if (line.functionalAmount !== undefined && txCurrency === functionalCurrency
          && functionalAmount !== rescale(line.amount, txScale, functionalScale)) {
          lat({ code: "STATED_AMOUNT_MISMATCH", message: `In ${txCurrency}, the functional amount is the transaction amount`, field: "functionalAmount" });
        }
        if (line.reportingAmount !== undefined && (
          (txCurrency === reportingCurrency && reportingAmount !== rescale(line.amount, txScale, reportingScale))
          || (functionalCurrency === reportingCurrency && reportingAmount !== rescale(functionalAmount, functionalScale, reportingScale)))) {
          lat({ code: "STATED_AMOUNT_MISMATCH", message: `In ${reportingCurrency}, the reporting amount is the ${txCurrency === reportingCurrency ? "transaction" : "functional"} amount`, field: "reportingAmount" });
        }
      }

      const dimensions = { ...(line.dimensions ?? {}) };
      for (const valueId of Object.values(dimensions)) {
        const v = s.dimensionValue(valueId);
        if (v) setupVersions[`dimensionValue:${v.id}`] = v.version;
      }
      const snapshotLine: SnapshotLine = {
        lineNo: li + 1,
        accountId: line.accountId,
        dimensionSetId: dimensionSetId(dimensions),
        dimensions,
        partyId: line.partyId,
        txCurrency,
        txScale,
        txAmount: line.amount,
        functionalRate,
        functionalScale,
        functionalAmount,
        reportingRate,
        reportingScale,
        reportingAmount,
        taxCode: line.taxCode ?? OUT_OF_SCOPE,
        quantity: line.quantity?.value,
        quantityScale: line.quantity?.scale,
        unit: line.quantity?.unit,
        description: line.description,
        subledgerKind: line.subledgerRecordId ? account?.controlSubledger : undefined,
        subledgerRecordId: line.subledgerRecordId,
      };
      conversions.set(snapshotLine, { toFunctional, reportingConverted });
      return snapshotLine;
    });

    const journal: SnapshotJournal = {
      entityId: draft.entityId, layerId, effectiveDate: draft.effectiveDate, periodId, type, module,
      functionalCurrency, reportingCurrency, reversesJournalId: draft.reversesJournalId,
      description: draft.description, lines,
    };
    // A reversal adds no engine lines: it mirrors its original, engine lines
    // included, so it balances exactly as the original did (or is refused).
    if (entity && errors.length === 0 && type !== "reversal") {
      addBalancingLines(s, journal, (e) => at(e));
      addRoundingLine(s, journal, conversions, entity.roundingAccountId, (e) => at(e));
    }
    return journal;
  });

  // The registration each charge relies on, by entity, authority and tax date, read again under the commit's locks (LED-15).
  // A move of tax a document left waiting relies on the charge it continues (waitingTaxMoves).
  for (const e of (Array.isArray(request.taxEntries) ? request.taxEntries : []) as unknown[]) {
    if (!isRecord(e) || typeof e.entityId !== "string" || typeof e.taxDate !== "string" || typeof e.authority !== "string") continue;
    if (!needsRegistration(e as unknown as TaxEntryDraft) || (typeof e.id === "string" && moves.has(e.id))) continue;
    const r = registrationFor(s, e.entityId, e.authority, e.taxDate);
    setupVersions[registrationKey(e.entityId, e.authority, e.taxDate, r?.id)] = r?.version ?? 0;
  }

  // A revaluation run's scope, read again under the commit's locks (LED-9).
  const scoped = request.revaluation ? revaluationScope(s, request.revaluation) : undefined;
  if (scoped) errors.push(...scoped.errors);

  return {
    snapshot: {
      source: isRecord(request.source) ? request.source : { type: "" }, module, ...(request.otherModules?.length ? { otherModules: [...request.otherModules] } : {}),
      correctionId: request.correctionId, journals, setupVersions,
      ...(scoped?.scope ? { revaluation: scoped.scope } : {}),
    },
    errors,
  };
}

/**
 * Step 4: each value of a balancing dimension sums to zero (ENT-4).
 *
 * Due-to/due-from lines only move value between the funds of a journal that
 * already balances as a whole. They never make up a difference: a journal
 * that is out overall gets no balancing lines and is refused at step 5, or
 * goes to the rounding step if the difference is rounding.
 */
function addBalancingLines(s: LedgerSetup, j: SnapshotJournal, err: (e: Omit<LedgerError, "journal">) => void): void {
  if (j.type === "migration") return; // the importer reports imbalance instead
  if (sum(j.lines.map((l) => l.functionalAmount)) !== 0n || sum(j.lines.map((l) => l.reportingAmount)) !== 0n) return;
  for (const dim of s.dimensions()) {
    if (!dim.balancing || !dim.balancingFrom || j.effectiveDate < dim.balancingFrom) continue;
    const fn = new Map<Id, bigint>();
    const rp = new Map<Id, bigint>();
    for (const l of j.lines) {
      const v = l.dimensions[dim.id];
      if (v === undefined) continue; // reported as DIMENSION_REQUIRED at step 5
      fn.set(v, (fn.get(v) ?? 0n) + l.functionalAmount);
      rp.set(v, (rp.get(v) ?? 0n) + l.reportingAmount);
    }
    if ([...fn.values(), ...rp.values()].every((x) => x === 0n)) continue;
    if (!dim.dueFromAccountId || !dim.dueToAccountId) {
      err({ code: "BALANCING_ACCOUNTS_MISSING", message: `Dimension ${dim.code} has no due-from/due-to accounts` });
      continue;
    }
    for (const [valueId, f] of [...fn.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const r = rp.get(valueId) ?? 0n;
      if (f === 0n && r === 0n) continue;
      const dims = { [dim.id]: valueId };
      j.lines.push({
        lineNo: j.lines.length + 1,
        accountId: -f > 0n || (f === 0n && -r > 0n) ? dim.dueFromAccountId : dim.dueToAccountId,
        dimensionSetId: dimensionSetId(dims), dimensions: dims,
        txCurrency: j.functionalCurrency, txScale: j.lines[0]?.functionalScale ?? 2, txAmount: -f,
        functionalScale: j.lines[0]?.functionalScale ?? 2, functionalAmount: -f,
        reportingScale: j.lines[0]?.reportingScale ?? 2, reportingAmount: -r,
        taxCode: OUT_OF_SCOPE, engineLine: "balancing",
      });
    }
  }
}

/** A rate as an exact fraction: one minor unit of the source is digits / 10^exp major units of the target. */
interface ExactRate {
  digits: bigint;
  exp: number;
}
/** How the engine converted each drafted line. Engine lines aren't in the map. */
type LineConversions = Map<SnapshotLine, { toFunctional: ExactRate | undefined; reportingConverted: boolean }>;

function exactRate(rate: string, fromScale: number): ExactRate {
  const { digits, scale } = parseDecimal(rate);
  return { digits, exp: fromScale + scale };
}

/**
 * Whether the journal balances in home currency once rounding is set aside
 * (LED-9). Worked in exact fractions, never by converting again.
 *
 * Each converted line has an exact home value: its amount times its rate,
 * unrounded. The other lines (home-currency lines, and stated home amounts)
 * are exact as they stand.
 *   - With a home-currency amount in the journal, that amount must be the
 *     converted lines' exact total, rounded once. One minor unit either way
 *     is a real difference.
 *   - With none (two foreign currencies facing each other), the exact total
 *     must be within half a minor unit of one of the currencies involved:
 *     one side was worked out from the other and rounded to its own unit.
 *   - Where the lines already sum to zero as converted, the home-currency
 *     amount may instead be the sum of the line conversions, but only where
 *     it faces foreign value: a converted currency that doesn't net to zero.
 *     Foreign lines that net to zero are worth nothing, so their rounding
 *     can't make up a difference in the home-currency lines.
 * Zero lines and unconverted lines give no allowance.
 */
function balancesBeforeRounding(j: SnapshotJournal, conversions: LineConversions, sumsToZero: boolean): boolean {
  let stated = 0n;
  // Converted lines, grouped by currency and rate: each group's net amount and the exact home value of one of its minor units.
  const groups = new Map<string, { net: bigint; rate: ExactRate }>();
  for (const l of j.lines) {
    const rate = conversions.get(l)?.toFunctional;
    if (!rate) { stated += l.functionalAmount; continue; }
    const key = `${l.txCurrency}@${rate.digits}/${rate.exp}`;
    const g = groups.get(key);
    if (g) g.net += l.txAmount;
    else groups.set(key, { net: l.txAmount, rate });
  }
  // One common denominator: 10^exp major units of home currency.
  const exp = [...groups.values()].reduce((m, g) => Math.max(m, g.rate.exp), 0);
  const scale = j.lines[0]?.functionalScale ?? 2;
  const unit = (g: { rate: ExactRate }) => g.rate.digits * pow10(exp - g.rate.exp) * pow10(scale);
  const total = sum([...groups.values()].map((g) => g.net * unit(g)));
  if (sumsToZero && stated !== 0n && [...groups.values()].some((g) => g.net !== 0n)) return true;
  if (stated !== 0n) return stated + roundDiv(total, pow10(exp)) === 0n;
  // A group that nets to zero is worth exactly zero, so it wasn't the side that was rounded.
  const coarsest = [...groups.values()].reduce((m, g) => (g.net !== 0n && unit(g) > m ? unit(g) : m), 0n);
  return abs(total) * 2n <= coarsest;
}

/**
 * Step 4: one rounding line, for rounding only (LED-9). Converting line by
 * line can leave a journal slightly out in home or reporting currency.
 *
 * Home currency. The journal must balance before rounding (see
 * balancesBeforeRounding), even where its lines already sum to zero as
 * converted: there, the rounding of some lines can hide a real difference
 * in others, which would then reach the rounding line as reporting
 * "rounding". Anything else is a real imbalance, left for step 5 to refuse.
 *
 * Reporting currency. Reporting amounts translate a journal that balances
 * in home currency. Home amounts are already rounded, and the rates to
 * reporting currency need not agree exactly with the rates to home
 * currency, so there is no exact reporting total to test. The reporting
 * residual is held to the spec's bound instead: half a minor unit for each
 * line converted for either currency.
 *
 * Balancing dimensions. From its start date a dimension balances by value
 * (ENT-4), so the rounding line takes the journal's value when every line
 * carries the same one. A residual spread over several values needs a
 * rounding line per value, which isn't built yet (#95): refused by name.
 * Before the start date the dimension is an ordinary one.
 */
function addRoundingLine(s: LedgerSetup, j: SnapshotJournal, conversions: LineConversions, roundingAccountId: Id, err: (e: Omit<LedgerError, "journal">) => void): void {
  const f = sum(j.lines.map((l) => l.functionalAmount));
  const r = sum(j.lines.map((l) => l.reportingAmount));
  if (f === 0n && r === 0n) return;
  const moved = j.lines.filter((l) => l.txAmount !== 0n || l.functionalAmount !== 0n);
  const forHome = BigInt(moved.filter((l) => conversions.get(l)?.toFunctional).length);
  const forEither = BigInt(moved.filter((l) => conversions.get(l)?.toFunctional || conversions.get(l)?.reportingConverted).length);
  if (!balancesBeforeRounding(j, conversions, f === 0n)) return; // a real imbalance: step 5 refuses it
  // A backstop: once the test above holds, the residual can't be larger than this.
  if (abs(f) * 2n > forHome) return;
  if (j.reportingCurrency === j.functionalCurrency ? r !== f : abs(r) * 2n > forEither) return;
  const dimensions: Record<Id, Id> = {};
  for (const d of s.dimensions()) {
    if (!d.balancing || !d.balancingFrom || j.effectiveDate < d.balancingFrom) continue;
    // A line with no value is reported at step 5 (DIMENSION_REQUIRED).
    const values = new Set(j.lines.map((l) => l.dimensions[d.id]).filter((v) => v !== undefined));
    if (values.size > 1) {
      err({ code: "ROUNDING_WITH_BALANCING_DIMENSION", message: `Rounding a journal across more than one ${d.code} value isn't built yet` });
      return;
    }
    for (const v of values) dimensions[d.id] = v;
  }
  j.lines.push({
    lineNo: j.lines.length + 1, accountId: roundingAccountId,
    dimensionSetId: dimensionSetId(dimensions), dimensions,
    txCurrency: j.functionalCurrency, txScale: j.lines[0]?.functionalScale ?? 2, txAmount: 0n,
    functionalScale: j.lines[0]?.functionalScale ?? 2, functionalAmount: -f,
    reportingScale: j.lines[0]?.reportingScale ?? 2, reportingAmount: -r,
    taxCode: OUT_OF_SCOPE, engineLine: "rounding",
  });
}

// ---------------------------------------------------------------------------
// Steps 5 and 6: validate and authorize
// ---------------------------------------------------------------------------

/** Every check, all errors returned together, each tied to a line and field. */
function validate(s: LedgerSetup, snapshot: Snapshot, principal: Principal, reversals: ReversalFacts, request: RequestFacts): LedgerError[] {
  const errors: LedgerError[] = [];
  const balancingDims = s.dimensions().filter((d) => d.balancing && d.balancingFrom);

  // A reversal or correction carries its original's stored source, which
  // already reads back as it was hashed: it isn't held to today's checks, so
  // a journal posted before them can still be reversed (review of #108).
  const stored = snapshot.journals.some((j) => j.reversesJournalId !== undefined && sameSource(reversals.get(j.reversesJournalId)?.original?.source, snapshot.source));
  if (!stored) errors.push(...sourceErrors(snapshot.source));

  snapshot.journals.forEach((j, ji) => {
    const at = (e: Omit<LedgerError, "journal">) => errors.push({ ...e, journal: ji });
    // A date that isn't one was refused as the snapshot was built; nothing is compared with it.
    const dated = isIsoDate(j.effectiveDate);
    const entity = s.entity(j.entityId);
    if (!entity) { at({ code: "ENTITY_UNKNOWN", message: "Unknown entity", field: "entityId" }); return; }
    if (!s.layer(j.layerId)) at({ code: "LAYER_UNKNOWN", message: "Unknown book layer", field: "layerId" });
    if (j.lines.length === 0) at({ code: "JOURNAL_EMPTY", message: "A journal needs at least one line" });

    // Period: the module's own status and the general ledger's, and any other module the posting touches (CLS-1).
    if (j.periodId) {
      for (const module of modulesOf(s, snapshot, j)) {
        const status = moduleStatus(s, j.entityId, j.periodId, module, j.layerId);
        if (status === "closed") at({ code: "PERIOD_CLOSED", message: `The ${module} period is closed`, field: "effectiveDate" });
        else if (status === "not_yet_open") at({ code: "PERIOD_NOT_OPEN", message: `The ${module} period is not yet open`, field: "effectiveDate" });
        else if (status === "soft_closed" && (principal.kind === "ai_agent" || !principal.roles.includes("soft_close"))) {
          at({ code: "PERIOD_SOFT_CLOSED", message: `The ${module} period is soft-closed`, field: "effectiveDate" });
        }
      }
    }

    // The journal type is earned, not chosen: each type that unlocks
    // something comes only from its own flow (LED-2, LED-9, ENT-4).
    const typeRefused = (message: string) => at({ code: "JOURNAL_TYPE_NOT_ALLOWED", message, field: "type" });
    if (j.type === "reversal" && !j.reversesJournalId) typeRefused("A reversal names the journal it reverses");
    if (j.reversesJournalId && j.type !== "reversal") typeRefused("A journal that reverses another is a reversal");
    const loadSource = BALANCE_LOAD_SOURCES[j.type];
    if (loadSource !== undefined) {
      if (snapshot.source.type !== loadSource) typeRefused(`${j.type} journals come only from the ${loadSource} flow`);
      if (principal.kind === "ai_agent" || !principal.roles.some((r) => BALANCE_LOAD_ROLES.includes(r))) {
        typeRefused(`Only ${BALANCE_LOAD_ROLES.join(" or ")} can post ${j.type} journals`);
      }
    }
    if (j.type === "settlement") {
      for (const m of settlementJournalProblems(s, j, ji, request.settlements)) typeRefused(m);
    }
    if (j.type === "revaluation") {
      for (const m of revaluationJournalProblems(principal, snapshot, j, request.revaluation)) typeRefused(m);
    }

    // Migration journals are exempt by name. So is a reversal: it mirrors a
    // posted journal exactly (checked below), so it restores the funds to
    // where they stood before its original, whatever rule is in force now.
    const fundExempt = j.type === "migration" || j.type === "reversal";

    if (j.reversesJournalId) {
      const fact = reversals.get(j.reversesJournalId);
      if (!fact?.exists) at({ code: "JOURNAL_UNKNOWN", message: "The journal to reverse doesn't exist" });
      else if (fact.reversed) at({ code: "JOURNAL_ALREADY_REVERSED", message: "That journal has already been reversed" });
      // What a revaluation run posted is undone only by a later run of its job for the same entity and
      // period, which reverses all of it as it starts (LED-9; review of #103, S1).
      const job = fact?.original?.source.type;
      if (job !== undefined && REVALUATION_JOBS.includes(job as never)) {
        const rv = request.revaluation;
        if (!rv?.start || rv.job !== job || rv.entityId !== j.entityId) {
          typeRefused("A revaluation journal is reversed only by a later run of its job for the same entity and period, which reverses the whole run");
        }
        if (!mayRevalue(principal)) typeRefused(`Only ${REVALUATION_ROLES.join(" or ")} can reverse a revaluation journal, and never an AI agent`);
      }
      if (fact?.original) {
        for (const m of reversalMismatches(fact.original, j)) {
          at({ code: "REVERSAL_MISMATCH", message: `A reversal mirrors its original exactly: ${m.problem}`, line: m.lineNo, field: m.field });
        }
      }
    }

    j.lines.forEach((l) => {
      const lat = (e: Omit<LedgerError, "journal" | "line">) => at({ ...e, line: l.lineNo });
      const a = s.account(l.accountId);
      if (!a) { lat({ code: "ACCOUNT_UNKNOWN", message: "Unknown account", field: "accountId" }); return; }
      if (dated && !isActiveOn(j.effectiveDate, a.activeFrom, a.activeTo)) lat({ code: "ACCOUNT_INACTIVE", message: `Account ${a.code} is inactive on ${j.effectiveDate}`, field: "accountId" });
      if (s.accountHasChildren(a.id)) lat({ code: "ACCOUNT_IS_PARENT", message: `Account ${a.code} has children and takes no postings`, field: "accountId" });
      if (dated && a.lockedFrom && j.effectiveDate >= a.lockedFrom) lat({ code: "ACCOUNT_LOCKED", message: `Account ${a.code} is locked from ${a.lockedFrom}`, field: "accountId" });
      if (a.entityIds && !a.entityIds.includes(j.entityId)) lat({ code: "ACCOUNT_NOT_ALLOWED_FOR_ENTITY", message: `Account ${a.code} is closed to this entity`, field: "accountId" });
      if (a.controlSubledger && MANUAL_SOURCES.includes(snapshot.source.type) && entity.kind !== "elimination") {
        lat({ code: "CONTROL_ACCOUNT", message: `Account ${a.code} belongs to the ${a.controlSubledger} subledger; post through its documents`, field: "accountId" });
      } else if (a.controlSubledger && !l.subledgerRecordId && entity.kind !== "elimination") {
        lat({ code: "SUBLEDGER_RECORD_MISSING", message: `A line on ${a.code} must name the ${a.controlSubledger} item it belongs to`, field: "subledgerRecordId" });
      }
      if (!a.controlSubledger && l.subledgerRecordId) {
        lat({ code: "SUBLEDGER_RECORD_UNEXPECTED", message: `Account ${a.code} isn't a control account, so its lines name no subledger item`, field: "subledgerRecordId" });
      }
      if (a.fixedCurrency && l.engineLine === undefined && l.txCurrency !== a.fixedCurrency) {
        lat({ code: "CURRENCY_NOT_ALLOWED", message: `Account ${a.code} takes only ${a.fixedCurrency}`, field: "currency" });
      }
      if (a.statistical) {
        if (l.quantity === undefined) lat({ code: "STATISTICAL_NEEDS_QUANTITY", message: "A statistical account needs a quantity and unit", field: "quantity" });
        if (l.txAmount !== 0n || l.functionalAmount !== 0n) lat({ code: "STATISTICAL_HAS_AMOUNT", message: "A statistical account holds quantities, not money", field: "amount" });
      }
      // Every stored amount fits the cap, so sums stay inside 64-bit columns (LED-9).
      // One error per line, naming the first amount that is too large.
      const tooLarge = ([["amount", l.txAmount], ["functionalAmount", l.functionalAmount], ["reportingAmount", l.reportingAmount], ["quantity", l.quantity ?? 0n]] as const)
        .find(([, v]) => !withinAmountCap(v));
      if (tooLarge) lat({ code: "AMOUNT_TOO_LARGE", message: `An amount or quantity can't be more than ${AMOUNT_MAX} minor units`, field: tooLarge[0] });
      if (l.quantityScale !== undefined && !(Number.isInteger(l.quantityScale) && l.quantityScale >= 0 && l.quantityScale <= QUANTITY_MAX_SCALE)) {
        lat({ code: "QUANTITY_INVALID", message: `A quantity has a whole number of decimals, from 0 to ${QUANTITY_MAX_SCALE}`, field: "quantity.scale" });
      }
      // The unit is hashed: it must come back from Postgres as it was sent (LED-2). A reversal's
      // lines mirror its stored original, or are refused, so they aren't held to this.
      if (l.quantity !== undefined && j.reversesJournalId === undefined && !isStorableText(l.unit, UNIT_MAX)) {
        lat({ code: "QUANTITY_INVALID", message: `A quantity's unit is plain text on one line, up to ${UNIT_MAX} characters`, field: "quantity.unit" });
      }
      if (!s.taxCodeExists(l.taxCode)) lat({ code: "TAX_CODE_UNKNOWN", message: `Unknown tax code ${l.taxCode}`, field: "taxCode" });

      // Dimensions (DIM-3, DIM-7).
      for (const [dimId, valueId] of Object.entries(l.dimensions)) {
        const d = s.dimension(dimId);
        const v = s.dimensionValue(valueId);
        if (!d) { lat({ code: "DIMENSION_UNKNOWN", message: "Unknown dimension", field: `dimensions.${dimId}` }); continue; }
        if (!v || v.dimensionId !== dimId) { lat({ code: "DIMENSION_VALUE_UNKNOWN", message: `Unknown value for ${d.code}`, field: `dimensions.${d.code}` }); continue; }
        if ((dated && !isActiveOn(j.effectiveDate, v.activeFrom, v.activeTo)) || !v.acceptsPostings) {
          lat({ code: "DIMENSION_VALUE_INACTIVE", message: `${d.code} ${v.code} doesn't take postings on ${j.effectiveDate}`, field: `dimensions.${d.code}` });
        }
        if (a.dimensionRules[dimId] === "not_allowed") lat({ code: "DIMENSION_NOT_ALLOWED", message: `${d.code} is not allowed on account ${a.code}`, field: `dimensions.${d.code}` });
      }
      for (const [dimId, rule] of Object.entries(a.dimensionRules)) {
        if (rule === "required" && !(dimId in l.dimensions)) {
          const code = s.dimension(dimId)?.code ?? dimId;
          lat({ code: "DIMENSION_REQUIRED", message: `${code} is required on account ${a.code}`, field: `dimensions.${code}` });
        }
      }
      if (!fundExempt && dated) {
        for (const d of balancingDims) {
          if (j.effectiveDate >= d.balancingFrom! && !(d.id in l.dimensions)) {
            lat({ code: "DIMENSION_REQUIRED", message: `${d.code} balances, so every line needs a value`, field: `dimensions.${d.code}` });
          }
        }
      }
    });

    // Balance (invariant 1, and 3 for balancing dimensions).
    if (sum(j.lines.map((l) => l.functionalAmount)) !== 0n) at({ code: "UNBALANCED_FUNCTIONAL", message: "Functional amounts don't sum to zero" });
    if (sum(j.lines.map((l) => l.reportingAmount)) !== 0n) at({ code: "UNBALANCED_REPORTING", message: "Reporting amounts don't sum to zero" });
    const currencies = new Set(j.lines.filter((l) => l.engineLine !== "rounding").map((l) => l.txCurrency));
    if (currencies.size === 1 && sum(j.lines.map((l) => l.txAmount)) !== 0n) {
      at({ code: "UNBALANCED_TRANSACTION", message: "Transaction amounts don't sum to zero" });
    }
    if (!fundExempt && dated) {
      for (const d of balancingDims) {
        if (j.effectiveDate < d.balancingFrom!) continue;
        const byValue = new Map<Id, bigint>();
        for (const l of j.lines) {
          const v = l.dimensions[d.id];
          if (v !== undefined) byValue.set(v, (byValue.get(v) ?? 0n) + l.functionalAmount);
        }
        if ([...byValue.values()].some((x) => x !== 0n)) at({ code: "UNBALANCED_DIMENSION", message: `${d.code} doesn't balance by value` });
      }
    }
  });

  errors.push(...revaluationRequestProblems(principal, snapshot, request.revaluation, request.carries));

  // Settlements and tax entries are stored in 64-bit columns too.
  request.settlements.forEach((st, i) => {
    if (!withinAmountCap(st.amount) || !withinAmountCap(st.functionalAmount)) {
      errors.push({ code: "AMOUNT_TOO_LARGE", message: `An amount can't be more than ${AMOUNT_MAX} minor units`, field: `settlements.${i}` });
    }
  });
  request.taxEntries.forEach((e, i) => {
    if (!withinAmountCap(e.base) || !withinAmountCap(e.tax) || !withinAmountCap(e.nonRecoverable ?? 0n) || !withinAmountCap(e.functionalBase ?? 0n)) {
      errors.push({ code: "AMOUNT_TOO_LARGE", message: `An amount can't be more than ${AMOUNT_MAX} minor units`, field: `taxEntries.${i}` });
    }
    // The rate a tax code gave it, held to the same rule as the code's rates.
    if (e.rate !== undefined && !isFraction(e.rate)) {
      errors.push({ code: "RATE_INVALID", message: `A tax entry's rate is a decimal fraction with at most ${RATE_MAX_SCALE} decimals, such as 0.0625`, field: `taxEntries.${i}` });
    }
  });
  // A code charges only an authority the entity is registered with, unless it is self-assessed (LED-15).
  errors.push(...unregisteredTaxEntries(s, request.taxEntries, request.moves));
  if (request.taxReturn?.action === "file" && !withinAmountCap(request.taxReturn.taxReturn.amountDue)) {
    errors.push({ code: "AMOUNT_TOO_LARGE", message: `A return's amount due can't be more than ${AMOUNT_MAX} minor units`, field: "taxReturn.amountDue" });
  }

  return errors;
}

/**
 * What a posting stores beside its amounts, held to the form both stores keep
 * (LED-2, LED-9, LED-11). Postgres keeps a source as text type and ID and an
 * integer version, and every date as a date, so anything else would come
 * back changed: a journal's hash would no longer match, or the memory store
 * would keep what Postgres can't. Checked before anything else reads them.
 */
function requestShapeErrors(request: PostingRequest): LedgerError[] {
  const errors: LedgerError[] = [];
  // The source is checked in validate(), which knows the journals a request reverses.
  // Dates outside the journals: a journal's own date is checked as its snapshot is built.
  const dates: [string, unknown][] = [];
  const items = (list: readonly OpenItem[] | undefined, prefix: string) => (list ?? []).forEach((item, i) => {
    dates.push([`${prefix}.${i}.openedOn`, item.openedOn]);
    if (item.dueDate !== undefined) dates.push([`${prefix}.${i}.dueDate`, item.dueDate]);
  });
  items(request.openItems, "openItems");
  items(request.documentEvent?.openItems, "documentEvent.openItems");
  (request.documentEvent?.dueDates ?? []).forEach((d, i) => { if (d.dueDate !== undefined) dates.push([`documentEvent.dueDates.${i}.dueDate`, d.dueDate]); });
  (request.settlements ?? []).forEach((st, i) => dates.push([`settlements.${i}.date`, st.date]));
  (request.taxEntries ?? []).forEach((e, i) => dates.push([`taxEntries.${i}.taxDate`, e.taxDate]));
  if (request.taxReturn?.action === "file") {
    const r = request.taxReturn.taxReturn;
    dates.push(["taxReturn.from", r.from], ["taxReturn.to", r.to], ["taxReturn.filedOn", r.filedOn]);
  }
  for (const [field, value] of dates) {
    if (!isIsoDate(value)) errors.push({ code: "DATE_INVALID", message: "A date is a calendar date written YYYY-MM-DD, such as 2026-12-03", field });
  }
  return errors;
}

/** The longest source type or ID, and quantity unit, kept (LED-2). */
const SOURCE_TEXT_MAX = 200;
const UNIT_MAX = 100;

/**
 * Why a source can't be kept exactly as sent: Postgres keeps its type and ID
 * as text, which can't hold a NUL or a lone surrogate, and its version as an
 * integer (LED-2, LED-9).
 */
function sourceErrors(given: unknown): LedgerError[] {
  const errors: LedgerError[] = [];
  const source: Record<string, unknown> = isRecord(given) ? given : {};
  if (!isStorableText(source.type, SOURCE_TEXT_MAX)) {
    errors.push({ code: "SOURCE_INVALID", message: `A source has a type, such as manual_journal: plain text on one line, up to ${SOURCE_TEXT_MAX} characters`, field: "source.type" });
  }
  if (source.id !== undefined && !isStorableText(source.id, SOURCE_TEXT_MAX)) {
    errors.push({ code: "SOURCE_INVALID", message: `A source's ID is plain text on one line, up to ${SOURCE_TEXT_MAX} characters, or left out`, field: "source.id" });
  }
  const version = source.version;
  if (version !== undefined && !(typeof version === "number" && Number.isInteger(version) && version >= 1 && version <= SOURCE_VERSION_MAX)) {
    errors.push({ code: "SOURCE_INVALID", message: `A source version is a whole number from 1 to ${SOURCE_VERSION_MAX}`, field: "source.version" });
  }
  return errors;
}

function sameSource(a: PostedJournal["source"] | undefined, b: PostedJournal["source"]): boolean {
  return a !== undefined && a.type === b.type && a.id === b.id && a.version === b.version;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Step 6. Full permission scopes arrive with M3 (CTL-1 to CTL-3). */
function authorize(principal: Principal): LedgerError[] {
  if (principal.kind === "ai_agent" && !principal.ownerPrincipalId) {
    return [{ code: "NOT_AUTHORIZED", message: "An AI agent must have a human owner (AI-6)" }];
  }
  return [];
}

/**
 * Why this principal can't release this proposal, or nothing if they can
 * (CTL-4, AI-4, AI-6). approve() asks before validating and commit() asks
 * again under the locks, so both give the same codes:
 * - PRINCIPAL_UNKNOWN: no such principal;
 * - AI_PROPOSE_ONLY: an agent can never approve;
 * - APPROVER_NOT_PERSON: rules, jobs and apps don't release work either;
 * - NOT_AUTHORIZED: the person holds none of APPROVAL_ROLES;
 * - SELF_APPROVAL: they proposed it, or they own the agent that did. An
 *   agent's proposal counts as its owner's. Nor does anyone release an entry
 *   on their own records (ownRecordProblems), which the request says.
 * - EMPLOYEE_SIGN_IN_UNKNOWN: the request moves an employee's claims, and
 *   nobody has recorded whether that employee signs in.
 * `itemOf` reads each item the request names; the commit passes it under the locks.
 */
export function approverProblems(
  s: LedgerSetup, proposal: Pick<Proposal, "proposedBy" | "request">, approverId: Id, itemOf?: ItemOf,
): LedgerError[] {
  const approver = s.principal(approverId);
  if (!approver) return [{ code: "PRINCIPAL_UNKNOWN", message: "Unknown approver" }];
  if (approver.kind === "ai_agent") return [{ code: "AI_PROPOSE_ONLY", message: "An AI agent can never approve" }];
  if (approver.kind !== "person") return [{ code: "APPROVER_NOT_PERSON", message: "Only a person can release a proposal" }];
  if (!approver.roles.some((r) => APPROVAL_ROLES.includes(r))) {
    return [{ code: "NOT_AUTHORIZED", message: `Releasing a proposal needs the ${APPROVAL_ROLES.join(" or ")} role` }];
  }
  const responsible = new Set([proposal.proposedBy, s.principal(proposal.proposedBy)?.ownerPrincipalId].filter(Boolean));
  if (responsible.has(approver.id)) {
    return [{ code: "SELF_APPROVAL", message: "The proposer, or an agent's owner, can't approve their own proposal" }];
  }
  return ownRecordProblems(s, proposal.request, [approver], itemOf);
}

/** An open item's party and subledger, where they can be read: under the commit's locks, every item a request names. */
export type ItemOf = (itemId: Id) => Pick<OpenItem, "partyId" | "subledger"> | undefined;

/** A party whose records a request moves, and whether it moves any of them on the employee claims subledger. */
export interface PartyMoved {
  partyId: Id;
  claims: boolean;
}

const OWN_RECORDS = "Nobody posts or approves an entry on their own records as an employee, such as their own claim, its correction or payment, or the release of that payment; someone else must";

/**
 * Why these principals can't post or release a request (CTL-4, DOC-15): it
 * moves records of a party they sign in as. See `ownPartyProblems`.
 */
export function ownRecordProblems(
  s: Pick<LedgerSetup, "party" | "account">, request: Pick<PostingRequest, "journals" | "settlements" | "openItems" | "documentEvent">,
  actors: readonly Principal[], itemOf?: ItemOf,
): LedgerError[] {
  return ownPartyProblems(s, partiesMoved(s, request, itemOf), actors);
}

/**
 * Why these principals can't act on these parties' records (CTL-4, AI-6,
 * DOC-15). A party's employee role says who signs in as that employee, and a
 * login that person owns (an API client, an agent) counts as them: none of
 * these may be the actor, on any control account. An employee role that
 * doesn't say whether the employee signs in holds back only their claims: an
 * entry that moves their records on the employee claims subledger fails
 * closed until someone records it, and nothing else of theirs waits for it.
 * Parties with no employee role have no sign-in.
 */
export function ownPartyProblems(s: Pick<LedgerSetup, "party">, moved: Iterable<PartyMoved>, actors: readonly Principal[]): LedgerError[] {
  const onClaims = new Map<Id, boolean>();
  for (const m of moved) onClaims.set(m.partyId, onClaims.get(m.partyId) === true || m.claims);
  const errors: LedgerError[] = [];
  const people = new Set<Id>();
  for (const [id, claims] of onClaims) {
    const party = s.party(id);
    const role = party?.roles.find((r) => r.role === "employee");
    if (!party || !role) continue;
    if (role.principalId !== undefined) people.add(role.principalId);
    else if (!role.noSignIn && claims) {
      errors.push({
        code: "EMPLOYEE_SIGN_IN_UNKNOWN",
        message: `${party.name}'s employee role doesn't say whether they sign in; record their login, or that they have none, before any claim of theirs is approved, paid or changed`,
      });
    }
  }
  if (actors.some((a) => people.has(a.id) || (a.ownerPrincipalId !== undefined && people.has(a.ownerPrincipalId)))) {
    errors.push({ code: "SELF_APPROVAL", message: OWN_RECORDS });
  }
  return errors;
}

/**
 * The parties whose records a request moves: the party of every open item
 * that a line with a transaction amount, or a settlement, moves, and whether
 * that item is on the employee claims subledger. Each item's own party counts,
 * as `itemOf` reads it under the locks; before them only the items the request
 * opens are known, and a line's party stands in for the rest. A line's account
 * is its item's control account (invariant 10). A line with no transaction
 * amount, such as a currency difference or a revaluation, moves nothing owed,
 * so it is nobody's own act.
 */
function partiesMoved(
  s: Pick<LedgerSetup, "account">, request: Pick<PostingRequest, "journals" | "settlements" | "openItems" | "documentEvent">, itemOf?: ItemOf,
): PartyMoved[] {
  const opened = new Map([...(request.documentEvent?.openItems ?? []), ...(request.openItems ?? [])].map((i) => [i.id, i]));
  const item = (id: Id) => itemOf?.(id) ?? opened.get(id);
  const out: PartyMoved[] = [];
  for (const j of request.journals) {
    for (const l of j.lines) {
      if (!l.subledgerRecordId || l.amount === 0n) continue;
      const partyId = item(l.subledgerRecordId)?.partyId ?? l.partyId;
      if (partyId) out.push({ partyId, claims: s.account(l.accountId)?.controlSubledger === EMPLOYEE_CLAIMS_SUBLEDGER });
    }
  }
  for (const st of request.settlements ?? []) {
    for (const id of [st.debitItemId, st.creditItemId]) {
      const i = item(id);
      if (i) out.push({ partyId: i.partyId, claims: i.subledger === EMPLOYEE_CLAIMS_SUBLEDGER });
    }
  }
  return out;
}

/** Step 8's repeat of every check that depends on the state of the ledger. */
/** A snapshot's record of the registration a charge relied on (setupVersions): its entity, authority, tax date and the registration's ID, if any. */
const REGISTRATION_KEY = "taxRegistration:";
function registrationKey(entityId: Id, authority: string, date: IsoDate, id: Id | undefined): string {
  return `${REGISTRATION_KEY}${JSON.stringify([entityId, authority, date, id ?? null])}`;
}

function recheckUnderLock(tx: CommitTx, snapshot: Snapshot, principalId: Id): LedgerError[] {
  const errors: LedgerError[] = [];
  // The poster as of now: roles can change between validation and commit.
  const principal = tx.principal(principalId);
  if (!principal) errors.push({ code: "PRINCIPAL_UNKNOWN", message: "The poster no longer exists" });
  else errors.push(...authorize(principal));
  for (const [key, version] of Object.entries(snapshot.setupVersions)) {
    if (key.startsWith(REGISTRATION_KEY)) {
      // The same registration still covers the charge, unchanged: a change could change its basis. One that no
      // longer covers it at all is the commit's own check of each charge (unregisteredTaxEntries) to report.
      const [entityId, authority, date, id] = JSON.parse(key.slice(REGISTRATION_KEY.length)) as [Id, string, IsoDate, Id | null];
      const now = registrationFor(tx, entityId, authority, date);
      if (now !== undefined && (now.id !== id || now.version !== version)) {
        errors.push({ code: "SNAPSHOT_STALE", message: `Setup changed while posting (the registration covering ${authority} for ${tx.entity(entityId)?.name ?? entityId} on ${date}); validate again` });
      }
      continue;
    }
    const [kind, id] = key.split(":") as [string, string];
    const now = kind === "account" ? tx.account(id)?.version : tx.dimensionValue(id)?.version;
    if (now !== version) {
      errors.push({ code: "SNAPSHOT_STALE", message: `Setup changed while posting (${kind} ${id}); validate again` });
    }
  }
  snapshot.journals.forEach((j, ji) => {
    for (const module of modulesOf(tx, snapshot, j)) {
      const status = moduleStatus(tx, j.entityId, j.periodId, module, j.layerId);
      if (status === "closed" || status === "not_yet_open") {
        errors.push({ code: "PERIOD_CLOSED", message: `The ${module} period closed while posting`, journal: ji });
      } else if (status === "soft_closed" && (!principal || principal.kind === "ai_agent" || !principal.roles.includes("soft_close"))) {
        errors.push({ code: "PERIOD_SOFT_CLOSED", message: `The ${module} period soft-closed while posting`, journal: ji });
      }
    }
    if (j.reversesJournalId && tx.isReversed(j.reversesJournalId)) {
      errors.push({ code: "JOURNAL_ALREADY_REVERSED", message: "That journal has already been reversed", journal: ji });
    }
  });
  return errors;
}

/**
 * Settlements, checked under the locks against what is open now, including
 * this commit's own lines and earlier settlements in the same request.
 * An item that ends at zero in its own currency must end at zero in home
 * currency too: the currency difference has to post with the settlement.
 * That last rule holds for every item the commit's lines name, settlements
 * or not (CLS-11, #64): a line that closes an item at another rate than the
 * item's own would leave value on the control account with nothing open.
 */
function checkSettlements(
  tx: CommitTx, snapshot: Snapshot, settlements: readonly SettlementDraft[], opened: ReadonlyMap<Id, OpenItem>,
): LedgerError[] {
  const errors: LedgerError[] = [];
  const balances = new Map<Id, ItemBalance>();
  const balance = (id: Id): ItemBalance => {
    let b = balances.get(id);
    if (!b) {
      b = opened.has(id) ? { tx: 0n, functional: 0n } : tx.itemBalance(id);
      for (const j of snapshot.journals) for (const l of j.lines) {
        if (l.subledgerRecordId === id) b = { tx: b.tx + l.txAmount, functional: b.functional + l.functionalAmount };
      }
      balances.set(id, b);
    }
    return b;
  };
  const item = (id: Id) => opened.get(id) ?? tx.openItem(id);
  const seen = new Set<Id>();
  settlements.forEach((st, i) => {
    const bad = (code: ErrorCode, message: string) => errors.push({ code, message, field: `settlements.${i}` });
    if (st.releasesSettlementId && (tx.isReleased(st.releasesSettlementId) || settlements.some((x, k) => k < i && x.releasesSettlementId === st.releasesSettlementId))) {
      return bad("SETTLEMENT_RELEASE_INVALID", "That settlement is already released");
    }
    if (seen.has(st.id) || tx.settlement(st.id)) return bad("SETTLEMENT_INVALID", "That settlement already exists");
    // A release undoes a settlement exactly; its currency difference and tax are reversed by reversal journals.
    if (st.releasesSettlementId && (st.differenceJournal !== undefined || st.taxJournal !== undefined)) {
      return bad("SETTLEMENT_RELEASE_INVALID", "A release names no difference or tax journal of its own; it reverses the original's");
    }
    if (st.differenceJournal !== undefined && snapshot.journals[st.differenceJournal]?.type !== "settlement") {
      return bad("SETTLEMENT_INVALID", "A settlement's currency difference must be a settlement journal in the same request");
    }
    seen.add(st.id);
    const d = item(st.debitItemId);
    const c = item(st.creditItemId);
    if (!d || !c) return bad("SETTLEMENT_INVALID", "A settlement names an item that doesn't exist");
    if (st.releasesSettlementId) {
      const orig = tx.settlement(st.releasesSettlementId);
      const released = tx.isReleased(st.releasesSettlementId) || settlements.some((x, k) => k < i && x.releasesSettlementId === st.releasesSettlementId);
      if (!orig || orig.releasesSettlementId || released || orig.debitItemId !== st.debitItemId || orig.creditItemId !== st.creditItemId
        || st.amount !== -orig.amount || st.functionalAmount !== -orig.functionalAmount || st.entityId !== orig.entityId) {
        return bad("SETTLEMENT_RELEASE_INVALID", "A release must undo one settlement exactly, once");
      }
      // The release reverses what the settlement posted, in the same commit: a bare release would
      // reopen the item with the currency difference, or the tax made due, still booked (LED-2, CLS-11).
      // A journal reversed before settlements owned their journals has nothing left to reverse.
      const missing = ([["currency difference", orig.differenceJournalId], ["tax", orig.taxJournalId]] as const)
        .filter(([, id]) => id !== undefined && !tx.isReversed(id) && !snapshot.journals.some((j) => j.reversesJournalId === id));
      for (const [what] of missing) bad("SETTLEMENT_RELEASE_INVALID", `A release reverses the settlement's ${what} journal in the same request`);
      if (missing.length > 0) return;
    } else {
      if (st.amount <= 0n) return bad("SETTLEMENT_INVALID", "A settlement moves a positive amount");
      if (d.entityId !== st.entityId || c.entityId !== st.entityId) return bad("SETTLEMENT_INVALID", "Both items must belong to the settlement's entity");
      if (d.partyId !== c.partyId) return bad("SETTLEMENT_INVALID", "A settlement pairs two items of one party");
      if (d.currency !== c.currency) return bad("SETTLEMENT_INVALID", "A settlement pairs two items in one currency");
      if (d.controlAccountId !== c.controlAccountId) return bad("SETTLEMENT_INVALID", "A settlement pairs two items on one control account");
      if (st.date < d.openedOn || st.date < c.openedOn) return bad("SETTLEMENT_INVALID", "A settlement can't be dated before either item");
      if (balance(d.id).tx < st.amount) return bad("SETTLEMENT_EXCEEDS_OPEN", "That is more than is open on the debit item");
      if (-balance(c.id).tx < st.amount) return bad("SETTLEMENT_EXCEEDS_OPEN", "That is more than is open on the credit item");
    }
    const bd = balance(d.id);
    const bc = balance(c.id);
    balances.set(d.id, { tx: bd.tx - st.amount, functional: bd.functional - st.functionalAmount });
    balances.set(c.id, { tx: bc.tx + st.amount, functional: bc.functional + st.functionalAmount });
  });
  // A refused settlement didn't move its items, so their end balances would mislead.
  if (errors.length > 0) return errors;
  for (const j of snapshot.journals) for (const l of j.lines) if (l.subledgerRecordId && item(l.subledgerRecordId)) balance(l.subledgerRecordId);
  for (const [id, b] of balances) {
    if (b.tx === 0n && b.functional !== 0n) {
      errors.push({ code: "SETTLEMENT_UNBALANCED", message: `Item ${id} would be at zero in its own currency with ${b.functional} of home-currency value left; post the currency difference`, field: "settlements" });
    }
  }
  return errors;
}

/**
 * Under the locks: a journal a settlement owns, as its currency difference
 * or the tax it made due, is reversed only by the request that releases that
 * settlement (LED-2, CLS-11). Reversed on its own, the item would stay
 * settled while its home-currency value came back. Once released, those
 * reversals stand: reversing one would post the difference or the tax again
 * with no settlement behind it; settle again instead.
 */
function checkOwnedJournalReversals(tx: CommitTx, snapshot: Snapshot, settlements: readonly SettlementDraft[]): LedgerError[] {
  const errors: LedgerError[] = [];
  const releasing = new Set(settlements.flatMap((x) => (x.releasesSettlementId ? [x.releasesSettlementId] : [])));
  snapshot.journals.forEach((j, ji) => {
    if (!j.reversesJournalId) return;
    const owners = tx.settlementsOwning(j.reversesJournalId);
    if (owners.some((o) => !releasing.has(o.id))) {
      errors.push({
        code: "JOURNAL_OWNED_BY_SETTLEMENT", journal: ji, field: "reversesJournalId",
        message: "That journal belongs to a settlement (its currency difference or its tax); release the settlement to reverse it",
      });
    }
    const target = tx.journal(j.reversesJournalId);
    if (target?.reversesJournalId && tx.settlementsOwning(target.reversesJournalId).length > 0) {
      errors.push({
        code: "JOURNAL_OWNED_BY_SETTLEMENT", journal: ji, field: "reversesJournalId",
        message: "That journal reversed a released settlement's posting; settle the items again instead of reversing it",
      });
    }
  });
  return errors;
}

/**
 * Under the locks: no posting takes an open item past zero in its own
 * currency (CLS-11, DOC-3, BNK-8). An item's side is the sign of its opening
 * line; after this commit's lines and settlements it may reach zero but not
 * the other side. Two clears, payouts or chargebacks of one item, or an
 * unapprove racing a payment, each passed their own pre-checks; this refuses
 * whichever commits second, and the same holds for deposits and advances
 * (two applications of one deposit). Home-currency value alone (a currency
 * difference) never moves an item's side.
 *
 * The side comes from the item's first line with a transaction amount, not
 * from its kind: an item opened by a zero line has no side until a line with
 * an amount names it, and that line sets it.
 */
function checkItemsPastZero(
  tx: CommitTx, snapshot: Snapshot, settlements: readonly SettlementDraft[], opened: ReadonlyMap<Id, OpenItem>,
): LedgerError[] {
  const after = new Map<Id, bigint>();
  const opening = new Map<Id, bigint>();
  const start = (id: Id) => {
    if (after.has(id)) return;
    after.set(id, opened.has(id) ? 0n : tx.itemBalance(id).tx);
    const o = opened.has(id) ? 0n : tx.itemOpening(id);
    if (o !== 0n) opening.set(id, o);
  };
  for (const j of snapshot.journals) for (const l of j.lines) {
    if (!l.subledgerRecordId) continue;
    start(l.subledgerRecordId);
    after.set(l.subledgerRecordId, after.get(l.subledgerRecordId)! + l.txAmount);
    if (!opening.has(l.subledgerRecordId) && l.txAmount !== 0n) opening.set(l.subledgerRecordId, l.txAmount);
  }
  for (const st of settlements) {
    start(st.debitItemId);
    start(st.creditItemId);
    after.set(st.debitItemId, after.get(st.debitItemId)! - st.amount);
    after.set(st.creditItemId, after.get(st.creditItemId)! + st.amount);
  }
  const errors: LedgerError[] = [];
  for (const [id, balance] of after) {
    const side = opening.get(id);
    if (side === undefined || balance === 0n || (balance > 0n) === (side > 0n)) continue;
    errors.push({
      code: "OPEN_ITEM_PAST_ZERO", field: "subledgerRecordId",
      message: `This would take item ${id} past zero (to ${balance}); it may already have been cleared, paid or reversed. Reload and try again`,
    });
  }
  return errors;
}

/** Each tax entry names the tax line it records, and agrees with it (LED-16). */
function checkTaxEntries(snapshot: Snapshot, entries: readonly TaxEntryDraft[]): LedgerError[] {
  const errors: LedgerError[] = [];
  entries.forEach((e, i) => {
    if (e.journal === undefined) {
      if (e.tax !== 0n) errors.push({ code: "TAX_ENTRY_MISMATCH", message: "A tax entry with tax must name its tax line", field: `taxEntries.${i}` });
      return;
    }
    const line = snapshot.journals[e.journal]?.lines.find((l) => l.lineNo === e.lineNo);
    if (!line || line.txAmount !== e.tax || line.taxCode !== e.taxCode || line.txCurrency !== e.currency) {
      errors.push({ code: "TAX_ENTRY_MISMATCH", message: "A tax entry must match the tax line it records", field: `taxEntries.${i}` });
    }
  });
  return errors;
}

/**
 * The return as stored: authorities are listed only for a reported entry
 * that goes to fewer than all of the return's, in a fixed order, so both
 * stores hold and give back the same thing.
 */
function withReportedAuthorities(r: TaxReturn): TaxReturn {
  const some = Object.entries(r.reportedAuthorities ?? {}).filter(([, to]) => to.length < r.authorities.length)
    .map(([id, to]) => [id, [...to].sort()] as const).sort(([a], [b]) => (a < b ? -1 : 1));
  return { ...r, reportedAuthorities: some.length ? Object.fromEntries(some) : undefined };
}

/**
 * Refusals that mean a proposed tax-return filing can never be approved as it stands, not that
 * something can be fixed and approved: it is out of date, or it names what can't come back (a
 * carried credit refunded or carried by another return since, a return filed since, a malformed
 * return). Each frees the key, so the return can be prepared and filed again.
 */
const RETURNS_A_FILING: readonly ErrorCode[] = ["TAX_RETURN_STALE", "TAX_ENTRY_FILED", "TAX_ENTRY_REPORTED", "TAX_RETURN_INVALID"];

/** The entries a return is built from (`TaxEntryScope`). */
function entryScopeOf(r: TaxReturn): TaxEntryScope {
  return { entityId: r.entityId, to: r.to, authorities: r.authorities };
}

function sameAuthorities(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/**
 * The returns whose credit a return carried, directly or through another.
 * Undefined when the request didn't name one of them: only named returns
 * are loaded under the lock, so it isn't read.
 */
function carriedChain(tx: CommitTx, r: TaxReturn, named: ReadonlySet<Id>): TaxReturn[] | undefined {
  const out: TaxReturn[] = [];
  const queue = [...(r.carriedReturnIds ?? [])];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (!named.has(id)) return undefined;
    const c = tx.taxReturn(id);
    if (!c) return undefined;
    if (out.some((x) => x.id === c.id)) continue;
    out.push(c);
    queue.push(...(c.carriedReturnIds ?? []));
  }
  return out;
}

/**
 * Each tax entry's base in its entity's own currency, which returns add up
 * (LED-16, #36 M5). In the entity's currency it is the base.
 *
 * An entry that undoes stored entries gets the negation of what they stored,
 * so the pair cancels exactly. Where one of them was stored before
 * functional bases were, the caller states what it worked out for it.
 *
 * Any other entry is converted at the rate of its own tax line, or, with no
 * tax line, at the rate of the first rated line in the currency among the
 * posting's journals, or the day's rate on the tax date. Nothing else may
 * state a functional base.
 */
function functionalBasesOf(tx: CommitTx, snapshot: Snapshot, entries: readonly TaxEntryDraft[], errors: LedgerError[]): bigint[] {
  return entries.map((e, i) => {
    const bad = (message: string) => { errors.push({ code: "TAX_ENTRY_MISMATCH", message, field: `taxEntries.${i}` }); return e.base; };
    const home = tx.entity(e.entityId)?.functionalCurrency;
    if (!home) return bad("A tax entry names an entity that doesn't exist");
    const undone = e.reverses?.length ? e.reverses.map((id) => tx.taxEntry(id)) : undefined;
    if (undone) {
      if (new Set(e.reverses).size !== undone.length || undone.some((o) => !o || o.entityId !== e.entityId || o.currency !== e.currency || o.taxCode !== e.taxCode)) {
        return bad("A tax entry can only undo stored entries of the same entity, tax code and currency");
      }
      if (sum(undone.map((o) => o!.base)) !== -e.base) return bad("A tax entry that undoes others must carry the negation of their bases");
    }
    if (e.currency === home) {
      return e.functionalBase !== undefined && e.functionalBase !== e.base ? bad(`In ${home}, a tax entry's functional base is its base`) : e.base;
    }
    if (undone) {
      if (undone.every((o) => o!.functionalBase !== undefined)) {
        const stored = -sum(undone.map((o) => o!.functionalBase!));
        return e.functionalBase !== undefined && e.functionalBase !== stored ? bad("A tax entry that undoes others takes the negation of the functional bases they stored") : stored;
      }
      // An entry from before functional bases were stored: the caller worked out what it stood at.
      if (e.functionalBase === undefined) return bad("State the functional base of an entry that undoes one stored without it");
      if (e.functionalBase !== 0n && e.base !== 0n && (e.functionalBase > 0n) !== (e.base > 0n)) return bad("A tax entry's functional base has the sign of its base");
      return e.functionalBase;
    }
    if (e.functionalBase !== undefined) return bad("Only a tax entry that undoes earlier ones states its functional base");
    const fromScale = tx.currency(e.currency)?.minorScale ?? 2;
    const toScale = tx.currency(home)?.minorScale ?? 2;
    const own = e.journal === undefined ? undefined : snapshot.journals[e.journal]?.lines.find((l) => l.lineNo === e.lineNo);
    if (own?.functionalRate) return convert(e.base, fromScale, own.functionalRate.rate, toScale);
    // A tax line with stated amounts has no rate of its own: use the one its amounts imply.
    if (own && own.txAmount !== 0n) return ratio(e.base, own.functionalAmount, own.txAmount);
    const rate = snapshot.journals.filter((j) => j.entityId === e.entityId).flatMap((j) => j.lines)
      .find((l) => l.txCurrency === e.currency && l.functionalRate)?.functionalRate ?? tx.rate(e.currency, home, e.taxDate);
    return rate ? convert(e.base, fromScale, rate.rate, toScale) : bad(`No ${e.currency}→${home} rate to state the tax base in ${home}`);
  });
}

/**
 * The close modules a journal needs open (CLS-1): its own, any other the
 * request names, the subledger of each control account it posts to, and the
 * general ledger. "A netting needs both receivables and payables open", and
 * so does its reversal, which names only the module it was posted under:
 * the accounts say what it touches, so nothing is stored or hashed for it.
 */
function modulesOf(s: LedgerSetup, snapshot: Snapshot, j: SnapshotJournal): Set<string> {
  const control = j.lines.flatMap((l) => {
    const sub = s.account(l.accountId)?.controlSubledger;
    return sub ? [sub] : [];
  });
  return new Set([j.module, ...(snapshot.otherModules ?? []), ...control, "gl"]);
}

/**
 * A module with no status of its own for a period follows the general
 * ledger's, which is always checked too, so it adds nothing here. Once a
 * module's status is set, such as payables closing first, that status
 * applies as well (CLS-1).
 */
function moduleStatus(s: LedgerSetup, entityId: Id, periodId: Id, module: string, layerId: Id) {
  if (module === "gl") return s.periodStatus(entityId, periodId, "gl", layerId);
  return s.periodStatuses(entityId, periodId, layerId).find((x) => x.module === module)?.status;
}

// ---------------------------------------------------------------------------

type MirrorLine = Pick<SnapshotLine,
  | "lineNo" | "accountId" | "dimensionSetId" | "partyId" | "txCurrency" | "txScale" | "txAmount" | "functionalScale" | "functionalAmount"
  | "reportingScale" | "reportingAmount" | "taxCode" | "quantity" | "quantityScale" | "unit" | "subledgerRecordId">;

/** A line field a reversal copies, and the amount fields it negates, in the order they are checked. */
const MIRROR_SAME = ["accountId", "dimensionSetId", "partyId", "txCurrency", "txScale", "functionalScale", "reportingScale", "taxCode", "subledgerRecordId", "unit", "quantityScale"] as const;
const MIRROR_NEGATED = ["txAmount", "functionalAmount", "reportingAmount", "quantity"] as const;

/**
 * How a reversal differs from the journal it reverses (LED-2, invariant 4).
 * A reversal is the original line for line, in the same order: same entity,
 * layer, accounts, dimensions, currencies, parties, tax codes, items and
 * units, with every amount and quantity negated. Only its date may differ.
 * A hand-built reversal must therefore keep the original's line order,
 * engine lines included, as reversalDraft() does. Each mismatch names the
 * first field that differs on its line. Shared by the engine and the checker.
 */
export function reversalMismatches(
  original: { entityId: Id; layerId: Id; lines: readonly MirrorLine[] },
  reversal: { entityId: Id; layerId: Id; lines: readonly MirrorLine[] },
): { lineNo?: number | undefined; field?: string | undefined; problem: string }[] {
  const out: { lineNo?: number | undefined; field?: string | undefined; problem: string }[] = [];
  if (reversal.entityId !== original.entityId) out.push({ field: "entityId", problem: "another entity" });
  if (reversal.layerId !== original.layerId) out.push({ field: "layerId", problem: "another book layer" });
  if (reversal.lines.length !== original.lines.length) {
    out.push({ field: "lines", problem: `${reversal.lines.length} lines for the original's ${original.lines.length}` });
    return out;
  }
  reversal.lines.forEach((r, i) => {
    const o = original.lines[i]!;
    const same = MIRROR_SAME.find((f) => r[f] !== o[f]);
    const negated = MIRROR_NEGATED.find((f) => r[f] !== (o[f] === undefined ? undefined : -o[f]!));
    if (same) out.push({ lineNo: r.lineNo, field: same, problem: `line ${r.lineNo} has another ${same} than the original's line ${o.lineNo}` });
    else if (negated) out.push({ lineNo: r.lineNo, field: negated, problem: `line ${r.lineNo}'s ${negated} doesn't negate the original's` });
  });
  return out;
}

/**
 * A settlement journal posts one settlement's realized currency difference
 * (LED-9, CLS-11), and nothing else:
 * - one settlement in the request names it as its differenceJournal, and none
 *   as a taxJournal (tax journals are standard journals);
 * - it has exactly two lines of its own, both with no transaction amount: one
 *   on that settlement's debit or credit item, one on an income or expense
 *   account (the gain or loss) that names no item;
 * - the two are equal and opposite.
 * The amount itself is recomputed under the locks (checkSettlementValues).
 */
function settlementJournalProblems(s: LedgerSetup, j: SnapshotJournal, ji: number, settlements: readonly SettlementDraft[]): string[] {
  if (settlements.some((st) => st.taxJournal === ji)) return ["A tax journal is a standard journal, not a settlement journal"];
  const owners = settlements.filter((st) => st.differenceJournal === ji);
  if (owners.length !== 1) {
    return [owners.length === 0
      ? "A settlement journal posts with the settlement that names it"
      : "A settlement journal belongs to one settlement only"];
  }
  const st = owners[0]!;
  if (st.releasesSettlementId) return ["A release posts no currency difference of its own; it reverses the original's"];
  const own = j.lines.filter((l) => l.engineLine === undefined);
  const item = own.filter((l) => l.subledgerRecordId !== undefined);
  const other = own.filter((l) => l.subledgerRecordId === undefined);
  if (own.length !== 2 || item.length !== 1 || other.length !== 1) {
    return ["A settlement journal has two lines: one on its settlement's item and one for the gain or loss"];
  }
  const problems: string[] = [];
  const [i, g] = [item[0]!, other[0]!];
  if (i.subledgerRecordId !== st.debitItemId && i.subledgerRecordId !== st.creditItemId) problems.push("A settlement journal moves an item of its own settlement");
  if (i.txAmount !== 0n || g.txAmount !== 0n) problems.push("A settlement journal carries only a currency difference, with no transaction amount");
  if (i.functionalAmount !== -g.functionalAmount) problems.push("A settlement journal's two lines are equal and opposite");
  const a = s.account(g.accountId);
  if (!a || a.controlSubledger || (a.type !== "revenue" && a.type !== "expense")) {
    problems.push("A currency difference posts to an income or expense account, such as realized currency gains and losses");
  }
  return problems;
}

/** The home-currency value that `a` of an item's own currency carries: proportional, signed like the item (as share() in payments). */
export function carryingShare(balance: ItemBalance, a: bigint): bigint {
  const t = abs(balance.tx);
  return a === t ? balance.functional : roundDiv(balance.functional * a, t);
}

/**
 * Under the locks: each settlement moves exactly its source item's carrying
 * value, and its currency difference is exactly the gap to the target's
 * (LED-9, CLS-11). Recomputed from what is committed plus this commit's own
 * lines, settlement by settlement in request order, the way pair() in
 * payments computes them, so nothing a caller states is trusted:
 * - with no difference journal, the settlement's functional amount is the
 *   carrying value of `amount` on both items;
 * - with one, the item it names is the target: the functional amount is the
 *   other (source) item's carrying value, and the difference is that less
 *   the target's;
 * - an item in the entity's own currency has no currency difference.
 * Releases undo a settlement exactly (checkSettlements) and only move the
 * working balances here.
 */
function checkSettlementValues(
  tx: CommitTx, snapshot: Snapshot, settlements: readonly SettlementDraft[], opened: ReadonlyMap<Id, OpenItem>,
): LedgerError[] {
  if (settlements.length === 0) return [];
  const errors: LedgerError[] = [];
  const working = new Map<Id, ItemBalance>();
  const w = (id: Id): ItemBalance => {
    let b = working.get(id);
    if (!b) {
      b = opened.has(id) ? { tx: 0n, functional: 0n } : tx.itemBalance(id);
      for (const j of snapshot.journals) {
        if (j.type === "settlement") continue;
        for (const l of j.lines) if (l.subledgerRecordId === id) b = { tx: b.tx + l.txAmount, functional: b.functional + l.functionalAmount };
      }
      working.set(id, b);
    }
    return b;
  };
  settlements.forEach((st, i) => {
    const bad = (code: ErrorCode, message: string) => errors.push({ code, message, field: `settlements.${i}` });
    const d = w(st.debitItemId);
    const c = w(st.creditItemId);
    const move = () => {
      const dd = w(st.debitItemId);
      working.set(st.debitItemId, { tx: dd.tx - st.amount, functional: dd.functional - st.functionalAmount });
      const cc = w(st.creditItemId);
      working.set(st.creditItemId, { tx: cc.tx + st.amount, functional: cc.functional + st.functionalAmount });
    };
    if (st.releasesSettlementId) return move();
    if (d.tx === 0n || c.tx === 0n) return move(); // nothing open: SETTLEMENT_EXCEEDS_OPEN reports it
    const dj = st.differenceJournal === undefined ? undefined : snapshot.journals[st.differenceJournal];
    const itemLine = dj?.lines.find((l) => l.engineLine === undefined && l.subledgerRecordId !== undefined);
    if (!dj || !itemLine) {
      if (st.functionalAmount !== carryingShare(d, st.amount) || st.functionalAmount !== -carryingShare(c, st.amount)) {
        bad("SETTLEMENT_VALUE_MISMATCH", "A settlement moves the items' carrying value; this one needs a currency difference, or states another value");
      }
      return move();
    }
    const targetIsDebit = itemLine.subledgerRecordId === st.debitItemId;
    const [target, source] = targetIsDebit ? [d, c] : [c, d];
    const item = opened.get(itemLine.subledgerRecordId!) ?? tx.openItem(itemLine.subledgerRecordId!);
    if (item && item.currency === dj.functionalCurrency) {
      bad("SETTLEMENT_DIFFERENCE_INVALID", "An item in the entity's own currency has no currency difference");
      return move();
    }
    const moved = targetIsDebit ? -carryingShare(source, st.amount) : carryingShare(source, st.amount);
    const diff = targetIsDebit ? moved - carryingShare(target, st.amount) : -carryingShare(target, st.amount) - moved;
    if (st.functionalAmount !== moved) bad("SETTLEMENT_VALUE_MISMATCH", "A settlement moves its source item's carrying value");
    if (itemLine.functionalAmount !== diff) bad("SETTLEMENT_DIFFERENCE_INVALID", `The currency difference on this settlement is ${diff}, not ${itemLine.functionalAmount}`);
    working.set(itemLine.subledgerRecordId!, { tx: target.tx, functional: target.functional + itemLine.functionalAmount });
    return move();
  });
  return errors;
}

/**
 * Under the locks: where a settlement's currency difference posts is set up,
 * not chosen by the caller (LED-9). It posts to the entity's realized
 * currency gain and loss account; an entity without one can't settle at a
 * difference. One exception, earned from the ledger and not from the
 * settlement's type: a deposit or advance paid on or before the document
 * keeps its own rate, and the gap adjusts one of the document's own income or
 * expense accounts instead (decision 5). A deposit paid after the document is
 * a currency difference like any payment's.
 */
function checkDifferenceAccounts(
  tx: CommitTx, snapshot: Snapshot, settlements: readonly SettlementDraft[], opened: ReadonlyMap<Id, OpenItem>,
  documentEvent: PostingRequest["documentEvent"],
): LedgerError[] {
  const errors: LedgerError[] = [];
  settlements.forEach((st, i) => {
    if (st.releasesSettlementId || st.differenceJournal === undefined) return;
    const own = snapshot.journals[st.differenceJournal]?.lines.filter((l) => l.engineLine === undefined) ?? [];
    const itemLine = own.find((l) => l.subledgerRecordId !== undefined);
    const gain = own.find((l) => l.subledgerRecordId === undefined);
    if (!itemLine || !gain) return; // not a settlement journal's shape: refused in validation
    const bad = (code: ErrorCode, message: string) => errors.push({ code, message, field: `settlements.${i}` });
    const targetId = itemLine.subledgerRecordId!;
    const target = opened.get(targetId) ?? tx.openItem(targetId);
    const deposit = st.type === "deposit" ? depositBehind(tx, snapshot, opened, targetId === st.debitItemId ? st.creditItemId : st.debitItemId) : undefined;
    if (target && deposit && deposit.openedOn <= target.openedOn) {
      // The document's accounts as this commit leaves them: a correction's replacement, or what is posted.
      // A settlement journal is never the document's, so a gap can't qualify its own account.
      const accounts = documentEvent && target.documentId === documentEvent.documentId
        ? (documentEvent.documentJournals ?? snapshot.journals.map((_, k) => k))
          .flatMap((k) => (snapshot.journals[k]?.type === "settlement" ? [] : snapshot.journals[k]?.lines.map((l) => l.accountId) ?? []))
        : tx.documentAccounts(targetId);
      // Validation already holds the gain line to an income or expense account.
      if (!accounts.includes(gain.accountId)) {
        bad("SETTLEMENT_DIFFERENCE_INVALID", "A deposit paid before the document keeps its own rate: the gap posts to one of the document's own income or expense accounts");
      }
      return;
    }
    const fx = tx.entity(st.entityId)?.realizedFxAccountId;
    if (gain.accountId === fx) return;
    if (fx === undefined) {
      bad("REALIZED_FX_ACCOUNT_MISSING", "This settlement has a currency difference, and the entity has no realized currency gain and loss account; set one on the entity");
    } else {
      bad("SETTLEMENT_DIFFERENCE_INVALID", "A currency difference posts to the entity's realized currency gain and loss account");
    }
  });
  return errors;
}

/**
 * Control accounts that hold deposits and advances, by the subledger that
 * owns them (DOC-14): customer deposits, refundable customer deposits and
 * supplier advances. A deposit keeps the rate of the day it was paid
 * (decision 5), so a settlement against one is told apart (depositBehind).
 */
export const DEPOSIT_SUBLEDGERS = ["customer_deposits", "customer_deposits_refundable", "supplier_advances"] as const;

/**
 * The deposit or advance behind a settlement's source item, if it is one. A
 * deposit application opens the item with a journal that also draws on an
 * earlier item of the same party, in the same currency, on a deposit or
 * advance account (DEPOSIT_SUBLEDGERS): its line moves that item toward nil.
 * Anything else, such as a receipt straight from the bank or in transit, a
 * bill moved onto receivables, a netting that opens both its items, or a
 * journal that adds to a deposit, has no deposit behind it.
 */
function depositBehind(tx: CommitTx, snapshot: Snapshot, opened: ReadonlyMap<Id, OpenItem>, sourceId: Id): OpenItem | undefined {
  const source = opened.get(sourceId) ?? tx.openItem(sourceId);
  if (!source) return undefined;
  const lines: readonly { subledgerRecordId?: Id | undefined; txAmount: bigint }[] | undefined = opened.has(sourceId)
    ? snapshot.journals.find((j) => j.lines.some((l) => l.subledgerRecordId === sourceId))?.lines
    : tx.openingJournal(sourceId)?.lines;
  for (const l of lines ?? []) {
    const id = l.subledgerRecordId;
    if (!id || id === sourceId || opened.has(id) || l.txAmount === 0n) continue;
    const d = tx.openItem(id);
    const side = tx.itemOpening(id);
    if (d && DEPOSIT_SUBLEDGERS.includes(tx.account(d.controlAccountId)?.controlSubledger as never) && d.partyId === source.partyId
      && d.entityId === source.entityId && d.currency === source.currency && side !== 0n && (l.txAmount > 0n) !== (side > 0n)) return d;
  }
  return undefined;
}

function factsOf(request: PostingRequest, moves: ReadonlySet<Id>): RequestFacts {
  const carries = ([["openItems", request.openItems?.length], ["settlements", request.settlements?.length], ["taxEntries", request.taxEntries?.length],
    ["documentEvent", request.documentEvent ? 1 : 0], ["taxReturn", request.taxReturn ? 1 : 0]] as const).flatMap(([k, n]) => (n ? [k] : []));
  return { settlements: request.settlements ?? [], taxEntries: request.taxEntries ?? [], moves, taxReturn: request.taxReturn, revaluation: request.revaluation, carries };
}

function refused(error: LedgerError): PostingResult {
  return { status: "refused", errors: [error] };
}

/**
 * What a store's "out of range" becomes (LED-9, LED-14). The commit wrote
 * nothing. A line above the cap can't reach a store through validate(), so
 * that one is a backstop.
 */
function outOfRange(e: unknown): LedgerError | undefined {
  if (!(e instanceof Error)) return undefined;
  if (e.message.startsWith("Balance out of range")) {
    return { code: "BALANCE_TOO_LARGE", message: "An account's total for the period would be too large to store" };
  }
  if (e.message.startsWith("Amount out of range")) {
    return { code: "AMOUNT_TOO_LARGE", message: `An amount or quantity can't be more than ${AMOUNT_MAX} minor units` };
  }
  return undefined;
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("Unique violation");
}

/**
 * The refusal for what a store says was duplicated (the words listed on
 * LedgerStore.commit), or undefined for anything else. The more specific
 * phrases come first.
 */
function duplicateError(what: string): LedgerError | undefined {
  const known: readonly [string, ErrorCode, string][] = [
    ["journal already reversed", "JOURNAL_ALREADY_REVERSED", "That journal has already been reversed"],
    ["settlement already released", "SETTLEMENT_RELEASE_INVALID", "That settlement is already released"],
    ["settlement", "SETTLEMENT_INVALID", "That settlement already exists"],
    ["tax entry already filed", "TAX_ENTRY_FILED", "An entry in this return was filed in another while it was prepared; prepare it again"],
    ["tax entry already reported", "TAX_ENTRY_REPORTED", "An entry this return reports was already reported to its authorities; prepare it again"],
    ["tax entry", "DUPLICATE_RECORD", "That tax entry already exists"],
    ["tax return", "TAX_RETURN_INVALID", "That return is already filed"],
    ["return already paid", "TAX_RETURN_INVALID", "That return is already paid"],
    ["document version", "DOCUMENT_STALE", "The document changed while this was being posted; open it again"],
    ["open item", "DUPLICATE_RECORD", "That open item already exists"],
    ["revaluation run", "DUPLICATE_RECORD", "That revaluation run already exists"],
  ];
  for (const [phrase, code, message] of known) {
    if (what.startsWith(phrase)) return { code, message };
  }
  return undefined;
}

function scopeOf(request: PostingRequest): string {
  return request.keyScope === "natural" ? "natural" : request.principalId;
}

/** Shapes 32 hex digits as a UUID, so derived IDs fit uuid columns. */
function uuidFromHash(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function intentRequestHash(intentHash: string): string {
  return hashOf({ intentHash });
}

/**
 * The request's content, without mode or token, so validate→post keeps one key.
 *
 * Defaults are filled in before hashing (LED-12), so a retry that spells one
 * out hashes the same as one that leaves it out: key scope "caller", module
 * "gl", each journal's layer (the base layer) and type, each line's currency
 * (its entity's functional currency), tax code and dimensions, and the empty
 * lists. A stated rate is hashed in its shortest form. The form is written
 * down in docs/hash-spec.md; change both together.
 */
export function requestHashOf(request: PostingRequest, s: Pick<LedgerSetup, "entity" | "baseLayerId">): string {
  // A service's intent stands for the request: what it builds depends on state that moves.
  if (request.intentHash != null) return intentRequestHash(request.intentHash);
  const { mode: _mode, token: _token, otherModules, paysParties, ...content } = request;
  return hashOf({
    ...content,
    // Named only when it names a module: an empty list is none, and a request with none hashes as before the field.
    ...(otherModules?.length ? { otherModules } : {}),
    // The same for the parties it pays (CTL-7).
    ...(paysParties?.length ? { paysParties } : {}),
    keyScope: content.keyScope ?? "caller",
    module: content.module ?? "gl",
    openItems: content.openItems ?? [],
    settlements: content.settlements ?? [],
    taxEntries: content.taxEntries ?? [],
    journals: content.journals.map((j) => {
      const functionalCurrency = s.entity(j.entityId)?.functionalCurrency;
      return {
        ...j,
        layerId: j.layerId ?? s.baseLayerId(),
        type: j.type ?? (j.reversesJournalId ? "reversal" : "standard"),
        lines: j.lines.map((l) => ({
          ...l,
          currency: l.currency ?? functionalCurrency,
          taxCode: l.taxCode ?? OUT_OF_SCOPE,
          dimensions: l.dimensions ?? {},
          // "1.06" and "1.060" are one rate; a rate the engine will refuse is hashed as sent.
          rate: l.rate !== undefined && rateProblem(l.rate) === undefined ? normalizeDecimal(l.rate) : l.rate,
        })),
      };
    }),
  });
}

function rescale(amount: bigint, from: number, to: number): bigint {
  if (from === to) return amount;
  return convert(amount, from, "1", to);
}

function storeText(tx: CommitTx, body: string): string {
  const salt = randomSalt();
  const digest = sha256Hex(`${salt}:${body}`);
  tx.storeText(digest, salt, body);
  return digest;
}

/**
 * Whether a posting may go ahead over a proposal waiting under its key
 * (`PostingRequest.returnAgentProposal`): the service asked for it, a person
 * is posting, and the proposal is an AI agent's, still waiting, for something
 * else. The same intent is the same request: it replays the proposal.
 */
function outranks(
  request: PostingRequest, requestHash: string, poster: Principal, proposal: Proposal | undefined, principalOf: (id: Id) => Principal | undefined,
): boolean {
  return request.returnAgentProposal === true && poster.kind === "person" && proposal?.status === "waiting"
    && proposal.requestHash !== requestHash && principalOf(proposal.proposedBy)?.kind === "ai_agent";
}

/** A commit found a proposal to return with the audit chain unlocked: it runs again with the chain locked. */
class ReturnNotLogged extends Error {}

/** The key of the audit entry that logs a return. A posting key returns at most one proposal, so it is unique. */
function returnKeyOf(keyScope: string, key: string): { keyScope: string; key: string } {
  return { keyScope, key: `proposal.return:${key}` };
}

/**
 * The audit entry for a returned proposal, in the organization's chain
 * (CTL-6): who returned it, the agent who proposed it, the posting that
 * replaced it, and why.
 */
function returnEntry(
  tx: CommitTx, returned: Proposal, keyScope: string, key: string, requestHash: string, postedBy: Id, postingId: Id, recordedAt: string,
): AuditEntry {
  const head = tx.auditHead(undefined);
  const unhashed: Omit<AuditEntry, "hash"> = {
    id: uuidv7(), scopeEntityId: undefined, sequenceNo: head.sequenceNo + 1, principalId: postedBy,
    command: "proposal.return", targetType: "proposal", targetId: returned.id,
    oldValue: { status: returned.status, proposedBy: returned.proposedBy },
    newValue: { status: "returned", postingId, reason: "A person posted under the same request key, so the AI agent's proposal went back to the agent" },
    recordedAt, ...returnKeyOf(keyScope, key), requestHash, hashVersion: 1, prevHash: head.hash,
  };
  return { ...unhashed, hash: auditHash(unhashed) };
}

/** The draft that reverses a posted journal at its original amounts, naming the same subledger items. */
export function reversalDraft(original: PostedJournal, effectiveDate?: string): DraftJournal {
  return {
    entityId: original.entityId,
    layerId: original.layerId,
    effectiveDate: effectiveDate ?? original.effectiveDate,
    periodId: effectiveDate ? undefined : original.periodId,
    type: "reversal",
    reversesJournalId: original.id,
    lines: original.lines.map((l): DraftLine => ({
      accountId: l.accountId,
      amount: -l.txAmount,
      currency: l.txCurrency,
      dimensions: l.dimensions,
      partyId: l.partyId,
      taxCode: l.taxCode,
      quantity: l.quantity !== undefined ? { value: -l.quantity, scale: l.quantityScale ?? 0, unit: l.unit ?? "" } : undefined,
      functionalAmount: -l.functionalAmount,
      reportingAmount: -l.reportingAmount,
      subledgerRecordId: l.subledgerRecordId,
    })),
  };
}

/** A journal's source as the hash and both stores keep it: its type, ID and version (docs/hash-spec.md). */
function journalSource(s: PostedJournal["source"]): PostedJournal["source"] {
  return { type: s.type, ...(s.id === undefined ? {} : { id: s.id }), ...(s.version === undefined ? {} : { version: s.version }) };
}

/**
 * The journal hash: SHA-256 over the canonical JSON of the journal's fixed
 * content, including the previous journal's hash (LED-2). See docs/hash-spec.md.
 */
export function journalHash(j: Omit<PostedJournal, "hash">): string {
  return sha256Hex(canonicalJson(journalHashContent(j)));
}

/**
 * What the journal hash covers, as docs/hash-spec.md publishes it (version
 * 1): the lines in line-number order, the source as its type, ID and version,
 * each rate as its decimal in shortest form.
 */
export function journalHashContent(j: Omit<PostedJournal, "hash">): unknown {
  const rate = (r: Rate | undefined) => (r ? normalizeDecimal(r.rate) : undefined);
  return {
    v: j.hashVersion,
    prevHash: j.prevHash,
    id: j.id,
    entityId: j.entityId,
    layerId: j.layerId,
    sequenceNo: j.sequenceNo,
    effectiveDate: j.effectiveDate,
    periodId: j.periodId,
    recordedAt: j.recordedAt,
    type: j.type,
    module: j.module,
    source: journalSource(j.source),
    postingGroupId: j.postingGroupId,
    reversesJournalId: j.reversesJournalId,
    correctionId: j.correctionId,
    postedBy: j.postedBy,
    approvedBy: j.approvedBy,
    functionalCurrency: j.functionalCurrency,
    reportingCurrency: j.reportingCurrency,
    descriptionDigest: j.descriptionDigest,
    lines: [...j.lines].sort((a, b) => a.lineNo - b.lineNo).map((l) => ({
      lineNo: l.lineNo, accountId: l.accountId, dimensionSetId: l.dimensionSetId, partyId: l.partyId,
      txCurrency: l.txCurrency, txScale: l.txScale, txAmount: l.txAmount,
      functionalRate: rate(l.functionalRate), functionalScale: l.functionalScale, functionalAmount: l.functionalAmount,
      reportingRate: rate(l.reportingRate), reportingScale: l.reportingScale, reportingAmount: l.reportingAmount,
      taxCode: l.taxCode, quantity: l.quantity, quantityScale: l.quantityScale, unit: l.unit,
      descriptionDigest: l.descriptionDigest, engineLine: l.engineLine,
      subledgerKind: l.subledgerKind, subledgerRecordId: l.subledgerRecordId,
    })),
  };
}
