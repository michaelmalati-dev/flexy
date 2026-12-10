// Drafts (M2 slice 1). A draft posts nothing. Each save is a new, unchanging
// version; numbers wait for approval; every field the system fills says where
// its value came from. Approval, posting and open items arrive in slice 2.

import {
  AMOUNT_MAX, EMPLOYEE_CLAIMS_SUBLEDGER, accountDimensionDefaults, hashOf, parseDecimal, personDimensionDefaults, pow10, requestHashOf, reversalDraft, roundDiv, uuidv7, withinAmountCap,
  type DraftLine, type Id, type LedgerError, type LedgerSetup, type OpenItem, type Party, type PartyRole,
  type PostingEngine, type PostingRequest, type PostingResult, type Settlement, type SettlementDraft, type TaxEntry, type TaxEntryDraft,
} from "@flexy/ledger";
import {
  DOCUMENT_TYPES,
  type DocumentError, type DocumentHeader, type DocumentLine, type DocumentRecord, type DocumentResult,
  type DocumentVersion, type SaveDraftRequest, type SettlementState,
} from "./model";
import { expectedStateOf, type DocumentStore, type OpenItemBalance } from "./store";
import { prepareCorrection, type CorrectionKind } from "./corrections";
import { reversingEntries, taxLines, untaxedReversals, withFunctionalBases } from "./tax";
import { activeSettlements, firstOpenDay, releaseAll } from "./release";
import { canonicalDecimal, formatMinor, toMinor } from "./payments";
import { derivedUuid } from "./ids";
import { resolveAddresses, type PriorVersion } from "./addresses";
import { isReceiptReference, priceMileage, staleMileage, tripsAhead } from "./mileage";
import {
  HISTORY_DEPTH, LineSources, NO_HISTORY, aiCandidate, outcomesAt, partyHistoryOf, priorLineFor, suggestionInputProblems, taxCodeCandidates, usableValue,
  type Candidate, type CaptureOrigin, type FieldSuggestion, type PartyHistory,
} from "./field-sources";
import { captureChecks, type CapturedFrom } from "./capture-checks";

/**
 * What only this package's own services set on a save, never a client: a
 * captured bill's ID (so a retried capture names the same draft), what it was
 * made from, and which of its fields the capture read (BNK-5). A client that
 * could set these could claim a capture's accuracy for values it typed.
 */
export interface SaveInternals {
  id?: Id | undefined;
  capture?: CapturedFrom | undefined;
  headerSuggestions?: Readonly<Record<string, FieldSuggestion>> | undefined;
  lineOrigins?: readonly (CaptureOrigin | undefined)[] | undefined;
}

export { derivedUuid };

/** A stored tax entry as a draft again, for reversing it. */
export function asDraft(e: TaxEntry): TaxEntryDraft {
  const { postingId: _p, journalId: _j, ...rest } = e;
  return rest;
}

export interface DocumentServiceOptions {
  now?: () => string;
}

export class DocumentService {
  private readonly now: () => string;

  constructor(private readonly store: DocumentStore, private readonly engine: PostingEngine, private readonly options: DocumentServiceOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Fixes a posted document by editing it (LED-2, "Changing a posted
   * document"). Words post nothing. Anything else posts a reversal and a
   * replacement sharing a correction ID, saves the new version, and moves
   * settlements by what changed, all in one commit.
   */
  async correct(req: SaveDraftRequest): Promise<DocumentResult> {
    const r = await this.correctNow(req);
    if (!stateRefusal(r) || !req.documentId) return r;
    const expected = req.expectedVersion;
    return (await this.twinEvent(req.documentId, "correct", correctionIntent(req), (d) => d.status === "approved" && expected !== undefined && d.currentVersion === expected + 1)) ?? r;
  }

  private async correctNow(req: SaveDraftRequest): Promise<DocumentResult> {
    const c = await this.prepareCorrection(req);
    if ("result" in c) return c.result;
    // Words only posts nothing, but it is still one keyed commit through the engine, so a retry replays it.
    return this.afterPosting(c.record.id, await this.submitEvent(c.record, c.request), c.lineMap);
  }

  /** What a correction will do, in plain words, before anything is saved. Exactly what will post. */
  async previewCorrection(req: SaveDraftRequest): Promise<CorrectionPreview | { status: "refused"; errors: DocumentError[] }> {
    const c = await this.prepareCorrection(req);
    if ("result" in c) return c.result.status === "refused" ? c.result : { status: "refused", errors: [] };
    if (c.request.journals.length === 0) return { status: "preview", kind: c.kind, changes: [], sentences: ["Nothing posts. A new version of the document is saved."] };
    const r = await this.engine.submit({ ...c.request, mode: "validate" });
    if (r.status === "refused") return { status: "refused", errors: r.errors.map((e) => ({ code: e.code, message: e.message, field: e.field })) };
    if (r.status !== "valid") return { status: "refused", errors: [] };
    const s = await this.store.setup();
    const totals = new Map<Id, bigint>();
    for (const j of r.snapshot.journals) for (const l of j.lines) {
      if (s.account(l.accountId)?.controlSubledger) continue;
      totals.set(l.accountId, (totals.get(l.accountId) ?? 0n) + l.functionalAmount);
    }
    const changes = [...totals].filter(([, v]) => v !== 0n).map(([accountId, functional]) => ({ accountId, functional }));
    const fc = s.entity(c.record.entityId)!.functionalCurrency;
    const sentences = changes.map(({ accountId, functional }) => {
      const a = s.account(accountId)!;
      const up = a.type === "asset" || a.type === "expense" ? functional > 0n : functional < 0n;
      return `${a.name} ${up ? "up" : "down"} ${formatMinor(functional < 0n ? -functional : functional, s.currency(fc)?.minorScale ?? 2)} ${fc}.`;
    });
    sentences.push(...c.releaseSentences);
    if (!sentences.length) sentences.push("Only the coding moves; totals and payments stay as they are.");
    return { status: "preview", kind: c.kind, changes, sentences };
  }

  private async prepareCorrection(req: SaveDraftRequest) {
    return prepareCorrection(this.store, req, this.now());
  }

  /** Creates a draft, or saves a new version of one. `internals` is for this package's own services (SaveInternals). */
  async saveDraft(req: SaveDraftRequest, internals: SaveInternals = {}): Promise<DocumentResult> {
    const s = await this.store.setup();
    if (!s.principal(req.principalId)) return refused({ code: "PRINCIPAL_UNKNOWN", message: "Unknown principal" });
    const type = DOCUMENT_TYPES[req.kind]?.[req.direction];
    if (!type) return refused({ code: "TYPE_UNSUPPORTED", message: `There is no ${req.direction} ${req.kind.replace("_", " ")} in this release`, field: "kind" });

    let existing: DocumentRecord | undefined;
    if (req.documentId) {
      existing = await this.store.loadDocument(req.documentId);
      if (!existing) return refused({ code: "DOCUMENT_UNKNOWN", message: "No such document", field: "documentId" });
      if (existing.status !== "draft") {
        return refused({ code: "NOT_A_DRAFT", message: `This document is ${existing.status}; only drafts are edited here` });
      }
      if (existing.kind !== req.kind || existing.direction !== req.direction || existing.entityId !== req.header.entityId) {
        return refused({ code: "DOCUMENT_CHANGED_TYPE", message: "A document keeps its type, direction and entity; start a new one instead" });
      }
      if (req.expectedVersion !== existing.currentVersion) {
        return refused({ code: "VERSION_STALE", message: "Someone saved this document since you opened it; reopen it to see their changes" });
      }
    }

    // A draft keeps the addresses it has; one that was issued and unapproved never gains any unasked (DOC-25).
    const last = existing ? await this.store.loadVersion(existing.id, existing.currentVersion) : undefined;
    // This party's history, source 5 of the defaults: its most recent approved documents of the same type.
    const partyId = req.header.partyId;
    const history = partyId && s.party(partyId) && s.entity(req.header.entityId)
      ? partyHistoryOf(await this.store.partyHistory({ entityId: req.header.entityId, partyId, kind: req.kind, direction: req.direction, limit: HISTORY_DEPTH }))
      : NO_HISTORY;
    const built = build(s, req, last ? { version: last, issued: existing!.number !== undefined } : undefined, undefined, {
      history, capture: internals.capture, headerSuggestions: internals.headerSuggestions, lineOrigins: internals.lineOrigins,
    });
    if (built.errors.length) return { status: "refused", errors: built.errors };

    const id = existing?.id ?? internals.id ?? uuidv7();
    const at = this.now();
    const record: DocumentRecord = existing
      ? { ...existing, currentVersion: existing.currentVersion + 1 }
      : {
        id, kind: req.kind, direction: req.direction, entityId: req.header.entityId, status: "draft",
        currentVersion: 1, journalIds: [], eventCount: 0, flags: { sent: false, disputed: false, onHold: false },
        createdBy: req.principalId, createdAt: at,
      };
    const version: DocumentVersion = {
      documentId: id, version: record.currentVersion, header: built.header, lines: built.lines,
      subtotal: built.lines.reduce((t, l) => t + l.amount, 0n), savedBy: req.principalId, savedAt: at,
    };
    try {
      // Saved only if the draft is still a draft at the same version and event: an approval landing first wins.
      await this.store.saveVersion(record, version, existing ? expectedStateOf(existing) : null);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Stale version")) {
        return refused({ code: "VERSION_STALE", message: "Someone saved this document at the same moment; reopen it to see their changes" });
      }
      throw e;
    }
    return { status: "saved", documentId: id, version: version.version, record, current: version };
  }

  /** Draft → submitted, for approval. Posting still waits for approval (slice 2). */
  async submit(documentId: Id, version: number): Promise<DocumentResult> {
    return this.move(documentId, version, "draft", "submitted", "NOT_A_DRAFT", "Only a draft can be submitted");
  }

  /** Submitted → draft, so it can be edited again. */
  async withdraw(documentId: Id, version: number): Promise<DocumentResult> {
    return this.move(documentId, version, "submitted", "draft", "NOT_SUBMITTED", "Only a submitted document can be withdrawn");
  }

  /** Only drafts can be deleted. Nothing that posted is ever removed; its versions stay. */
  async deleteDraft(documentId: Id, version: number): Promise<DocumentResult> {
    return this.move(documentId, version, "draft", "deleted", "NOT_A_DRAFT", "Only a draft can be deleted");
  }

  // -------------------------------------------------------------------------
  // Posting: approve, unapprove, void (slice 2)
  // -------------------------------------------------------------------------

  /**
   * Approves a draft or submitted document. One commit posts its journal,
   * issues its number and opens what is owed (invariant 12). Quotes and
   * purchase orders post nothing to the actual ledger; they take a number.
   * An AI agent's approval becomes a proposal, like any posting (AI-4).
   */
  async approve(documentId: Id, version: number, principalId: Id): Promise<DocumentResult> {
    const r = await this.approveNow(documentId, version, principalId);
    if (!stateRefusal(r)) return r;
    return (await this.twinEvent(documentId, "approve", eventIntent("approve", documentId, version, principalId), (d) => d.status === "approved" && d.currentVersion === version)) ?? r;
  }

  private async approveNow(documentId: Id, version: number, principalId: Id): Promise<DocumentResult> {
    const r = await this.store.loadDocument(documentId);
    if (!r) return refused({ code: "DOCUMENT_UNKNOWN", message: "No such document" });
    if (r.status !== "draft" && r.status !== "submitted") return refused({ code: "NOT_A_DRAFT", message: `This document is already ${r.status}` });
    if (r.currentVersion !== version) return refused({ code: "VERSION_STALE", message: "The document changed since you opened it" });
    const v = (await this.store.loadVersion(documentId, version))!;
    const s = await this.store.setup();
    const type = DOCUMENT_TYPES[r.kind][r.direction]!;

    // A mileage line is approved once its trip has happened, at the rate in force now on its trip date (DOC-15).
    // Today is this service's clock in UTC. The command engine dates rates in force by its own clock: the same
    // system clock in production, so a rate that can still be replaced has priced no approved trip.
    const mileage = [...tripsAhead(v.lines, this.now().slice(0, 10)), ...staleMileage(s, r.entityId, v, r.status)];
    if (mileage.length) return { status: "refused", errors: mileage };
    const plan = postingPlan(s, r, v);
    if ("errors" in plan) return { status: "refused", errors: plan.errors };
    // A captured bill's checks 1, 2 and 4 block approval until fixed or cleared by a person; a failed check 3 holds its
    // payment instead, and doesn't block (BNK-5).
    const checks = await captureChecks(this.store, s, r, v);
    const blocking = checks.filter((c) => c.blocks);
    if (blocking.length) {
      return { status: "refused", errors: blocking.map((c) => ({ code: "CAPTURE_CHECK_FAILED", field: `check${c.check}`, message: `${c.message}. Fix it, or have a person clear the check with a reason` })) };
    }
    if (checks.some((c) => c.check === 3 && c.outcome === "fail") && !r.flags.onHold) await this.store.setFlags(r.id, { ...r.flags, onHold: true });

    // A person's approval returns an AI agent's proposal waiting under the key (Michael, Dec 3): the person wins.
    const request: PostingRequest = {
      mode: "post", key: `doc:${documentId}:${r.eventCount}:approve`, keyScope: "natural", returnAgentProposal: true, principalId,
      intentHash: eventIntent("approve", documentId, version, principalId),
      source: { type: `document.${r.kind}.${r.direction}`, id: documentId, version },
      module: r.kind === "cash" || r.kind === "transfer" ? "bank" : r.direction === "sales" ? "receivables" : "payables",
      journals: plan.lines.length ? [{ entityId: r.entityId, effectiveDate: v.header.documentDate, description: plan.description, lines: plan.lines }] : [],
      taxEntries: plan.taxEntries.map((e) => ({ ...e, journal: e.lineNo === undefined ? undefined : 0 })),
      documentEvent: {
        documentId, expect: { status: r.status, version, eventCount: r.eventCount }, status: "approved",
        number: { key: type.prefix, prefix: type.prefix }, openItems: plan.openItems,
      },
      // Spend money pays its party straight from the bank: refused while the party is on payment hold (CTL-7).
      paysParties: r.kind === "cash" && r.direction === "purchase" && v.header.partyId ? [v.header.partyId] : undefined,
    };
    // Each suggestion on this version is judged now, kept or changed, under the approval's key and hash. It
    // counts once a posting with that key and hash exists, so a refused or returned approval counts nothing (AI-1).
    const outcomes = outcomesAt(r, v, { key: request.key, hash: requestHashOf(request, s), at: this.now() });
    if (outcomes.length) await this.store.saveOutcomes(outcomes);
    const result = await this.submitEvent(r, request);
    return this.afterPosting(documentId, result, plan.lineMap);
  }

  /** Approved → draft. Reverses the journal and keeps the number; refused once anything is settled. */
  async unapprove(documentId: Id, version: number, principalId: Id): Promise<DocumentResult> {
    return this.reverse(documentId, version, principalId, "draft", "unapprove");
  }

  /** Approved → voided, for good. Reverses the journal, releases any settlements and keeps the number. */
  async void(documentId: Id, version: number, principalId: Id): Promise<DocumentResult> {
    return this.reverse(documentId, version, principalId, "voided", "void");
  }

  /**
   * The settlement dial, worked out from the open item and never typed (DOC-3).
   * Only the item the document's current journal names counts: after a change
   * of party, the old item was closed by the correction, not paid.
   */
  async settlementState(documentId: Id): Promise<{ state: SettlementState; items: OpenItemBalance[] } | undefined> {
    const r = await this.store.loadDocument(documentId);
    // Spend money, receive money and transfers leave nothing to settle.
    if (!r || r.status !== "approved" || r.kind === "cash" || r.kind === "transfer") return undefined;
    const owed = new Map<Id, bigint>();
    for (const id of r.journalIds) {
      for (const l of (await this.store.loadJournal(id))?.lines ?? []) {
        if (l.subledgerRecordId) owed.set(l.subledgerRecordId, (owed.get(l.subledgerRecordId) ?? 0n) + l.txAmount);
      }
    }
    const items = (await this.store.openItemsFor(documentId)).filter((i) => owed.has(i.item.id));
    const original = [...owed.values()].reduce((t, v) => t + abs(v), 0n);
    const open = items.reduce((t, i) => t + abs(i.open), 0n);
    return { state: open === 0n && original > 0n ? "paid" : open < original ? "part_paid" : "unpaid", items };
  }

  private async reverse(documentId: Id, version: number, principalId: Id, to: "draft" | "voided", event: string): Promise<DocumentResult> {
    const r = await this.reverseNow(documentId, version, principalId, to, event);
    if (!stateRefusal(r)) return r;
    return (await this.twinEvent(documentId, event, eventIntent(event, documentId, version, principalId), (d) => d.status === to && d.currentVersion === version)) ?? r;
  }

  /**
   * A retry whose twin committed first (LED-12). The checks above read the
   * document before the engine sees the request, and the request key counts
   * the document's events, so a twin that committed first both fails them and
   * moves the key on. If the document's last event is this event, posted
   * under the key this request would have had with this same intent (the
   * same person, version and, for a correction, the same edit), answer with
   * it. Anything else keeps the refusal: another tab's different correction
   * is told the document changed.
   */
  private async twinEvent(documentId: Id, event: string, intent: string, landed: (d: DocumentRecord) => boolean): Promise<DocumentResult | undefined> {
    const d = await this.store.loadDocument(documentId);
    if (!d || d.eventCount === 0 || !landed(d)) return undefined;
    const twin = await this.engine.replayOf("natural", `doc:${documentId}:${d.eventCount - 1}:${event}`, intent);
    if (twin?.status !== "posted") return undefined;
    return this.afterPosting(documentId, twin, () => undefined);
  }

  private async reverseNow(documentId: Id, version: number, principalId: Id, to: "draft" | "voided", event: string): Promise<DocumentResult> {
    // Who asks comes first, as in every other command (CTL-6): an unknown principal is told so, not about the document's periods or settlements.
    const s = await this.store.setup();
    if (!s.principal(principalId)) return refused({ code: "PRINCIPAL_UNKNOWN", message: "Unknown principal" });
    const r = await this.store.loadDocument(documentId);
    if (!r) return refused({ code: "DOCUMENT_UNKNOWN", message: "No such document" });
    if (r.status !== "approved") return refused({ code: "NOT_APPROVED", message: `Only an approved document can be ${event === "void" ? "voided" : "unapproved"}; this one is ${r.status}` });
    if (r.currentVersion !== version) return refused({ code: "VERSION_STALE", message: "The document changed since you opened it" });
    // Settled means a settlement still applied to any item the document opened. Comparing what is open
    // with what was first opened misreads corrections and earlier unapprovals (DOC-3).
    if (event === "unapprove" && await this.hasActiveSettlement(documentId)) {
      return refused({ code: "SETTLED", message: "Something is settled against this document; release it first, or void the document" });
    }
    const journals = [];
    const taxEntries: TaxEntryDraft[] = [];
    const prior = await withFunctionalBases(this.store, s, await this.store.taxEntriesFor(r.id));
    for (const id of r.journalIds) {
      const j = await this.store.loadJournal(id);
      if (!j) continue;
      const own = prior.filter((e) => e.journalId === id);
      taxEntries.push(...reversingEntries(own.map(asDraft), journals.length, `${r.id}:${r.eventCount}:${event}`).map((e) => ({ ...e, id: derivedUuid(e.id) })));
      journals.push(reversalDraft(j));
    }
    taxEntries.push(...untaxedReversals(prior, `${r.id}:${r.eventCount}:${event}`));
    const module = r.kind === "cash" || r.kind === "transfer" ? "bank" : r.direction === "sales" ? "receivables" : "payables";
    // Void is final, so it releases every settlement still applied, in this commit (DOC-3), by the
    // same path as a release: the money goes back to its own item as a credit with the party, and
    // what each settlement posted (a currency difference, tax made due) is reversed. Each release
    // is dated as its settlement was; a date in a closed period moves to the first open day.
    let settlements: SettlementDraft[] = [];
    if (event === "void") {
      const active = new Map<Id, Settlement>();
      for (const { item } of await this.store.openItemsFor(documentId)) {
        for (const st of activeSettlements(await this.store.settlementsFor(item.id))) active.set(st.id, st);
      }
      const poster = s.principal(principalId);
      const on = new Map<Id, string>();
      for (const st of active.values()) {
        const day = poster && firstOpenDay(s, st.entityId, st.date, module, poster);
        if (!day) {
          return refused({ code: "PERIOD_CLOSED", message: `A settlement of this document is dated ${st.date}, and no period from then on is open to release it in` });
        }
        on.set(st.id, day);
      }
      settlements = await releaseAll(this.store, [...active.values()], (st) => on.get(st.id)!, journals, taxEntries);
    }
    // A person's unapprove or void returns an AI agent's proposal waiting under the key: the person wins.
    const result = await this.submitEvent(r, {
      mode: "post", key: `doc:${documentId}:${r.eventCount}:${event}`, keyScope: "natural", returnAgentProposal: true, principalId,
      intentHash: eventIntent(event, documentId, version, principalId),
      source: { type: `document.${r.kind}.${r.direction}`, id: documentId, version },
      module, journals, settlements, taxEntries,
      // The document's own journals come first; the rest undo what its settlements posted.
      documentEvent: { documentId, expect: { status: "approved", version, eventCount: r.eventCount }, status: to },
    });
    return this.afterPosting(documentId, result, (n) => n);
  }

  /**
   * Posts a document event built on `built`, the record as this request read
   * it. Its key counts the document's events, so when another tab or person
   * lands a different event on the same document first, the engine refuses:
   * the key is taken by other content, the document moved under the lock, or
   * its journal is already reversed. Whatever the engine said, if the
   * document has moved the person is told that: the document changed
   * (LED-12). A refusal while the document has not moved (a closed period, a
   * payment that landed first, a proposal waiting under the key) stays the
   * engine's own.
   */
  private async submitEvent(built: DocumentRecord, request: PostingRequest): Promise<PostingResult | Refusal> {
    const result = await this.engine.submit(request);
    if (result.status !== "refused" || !result.errors.length) return result;
    const stale: Refusal = { status: "refused", errors: [{ code: "VERSION_STALE", message: "The document changed since you opened it" }] };
    const now = await this.store.loadDocument(built.id);
    const moved = !now || now.eventCount !== built.eventCount || now.currentVersion !== built.currentVersion || now.status !== built.status;
    return moved ? stale : result;
  }

  /** Whether any item the document opened still has a settlement that hasn't been released. */
  private async hasActiveSettlement(documentId: Id): Promise<boolean> {
    for (const { item } of await this.store.openItemsFor(documentId)) {
      if (activeSettlements(await this.store.settlementsFor(item.id)).length) return true;
    }
    return false;
  }

  /** @internal */
  async afterPosting(documentId: Id, result: PostingResult | Refusal, lineMap: (journalLine: number) => number | undefined): Promise<DocumentResult> {
    if (result.status === "refused") {
      return {
        status: "refused",
        // A rule broken by several journals of one posting, such as a closed period, is said once.
        errors: result.errors.map((e: LedgerError | DocumentError) => ({
          code: e.code, message: e.message, field: e.field,
          line: e.line === undefined ? undefined : lineMap(e.line),
        })).filter((e, i, all) => all.findIndex((x) => x.code === e.code && x.message === e.message && x.line === e.line && x.field === e.field) === i),
      };
    }
    if (result.status === "proposed") return { status: "proposed", documentId, proposalId: result.proposalId };
    if (result.status === "valid") return refused({ code: "POSTING_REFUSED", message: "Nothing was posted" });
    const record = (await this.store.loadDocument(documentId))!;
    const current = (await this.store.loadVersion(documentId, record.currentVersion))!;
    return { status: "saved", documentId, version: record.currentVersion, record, current };
  }

  private async move(
    id: Id, version: number, from: DocumentRecord["status"], to: DocumentRecord["status"],
    code: DocumentError["code"], message: string,
  ): Promise<DocumentResult> {
    const r = await this.store.loadDocument(id);
    if (!r) return refused({ code: "DOCUMENT_UNKNOWN", message: "No such document" });
    if (r.status !== from) return refused({ code, message: `${message}; this one is ${r.status}` });
    if (r.currentVersion !== version) return refused({ code: "VERSION_STALE", message: "The document changed since you opened it" });
    try {
      await this.store.setStatus(id, from, to, version);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Stale version")) return refused({ code: "VERSION_STALE", message: "The document changed since you opened it" });
      throw e;
    }
    const current = (await this.store.loadVersion(id, version))!;
    return { status: "saved", documentId: id, version, record: { ...r, status: to }, current };
  }
}

// ---------------------------------------------------------------------------
// Posting rules (design: "What each document posts")
// ---------------------------------------------------------------------------


export interface Plan {
  lines: DraftLine[];
  openItems: OpenItem[];
  /** Tax entries for the journal these lines make; the caller sets `journal`. */
  taxEntries: TaxEntryDraft[];
  description: string;
  /** Journal line number → document line number, for errors. */
  lineMap: (journalLine: number) => number | undefined;
}

/**
 * Builds the journal a document posts on approval. Invoices and supplier
 * credits debit the control account; bills, credit notes and expense claims
 * credit it. Every control line names the open item it opens.
 */
export function postingPlan(s: LedgerSetup, r: DocumentRecord, v: DocumentVersion): Plan | { errors: DocumentError[] } {
  const errors: DocumentError[] = [];
  const label = DOCUMENT_TYPES[r.kind][r.direction]!.label;
  if (r.kind === "cash" || r.kind === "transfer") return cashPlan(s, r, v, label);
  if (r.kind === "quote" || r.kind === "order") {
    // A promise: approval issues the number and posts nothing (purchase-order commitments come later).
    // A negative one could never become an invoice or a bill, so it is refused like them.
    if (v.subtotal < 0n) return { errors: [wrongSign(r)] };
    return { lines: [], openItems: [], taxEntries: [], description: label, lineMap: () => undefined };
  }
  const party = v.header.partyId ? s.party(v.header.partyId) : undefined;
  if (!party) errors.push({ code: "PARTY_REQUIRED", message: `A ${label.toLowerCase()} needs a ${r.direction === "sales" ? "customer" : r.kind === "expense_claim" ? "employee" : "supplier"}`, field: "partyId" });
  const wanted = r.direction === "sales" ? "customer" : r.kind === "expense_claim" ? "employee" : "supplier";
  const role = party?.roles.find((x) => x.role === wanted);
  if (party && !role) errors.push({ code: "PARTY_ROLE_MISSING", message: `${party.name} isn't set up as a ${wanted}`, field: "partyId" });
  // Lines that net to zero before tax can still owe tax: the total with tax is checked below.
  if (v.lines.length === 0) errors.push({ code: "DOCUMENT_EMPTY", message: "Add at least one line with an amount" });
  for (const l of v.lines) {
    if (!l.accountId) errors.push({ code: "ACCOUNT_REQUIRED", message: "Choose an account or an item", line: l.lineNo, field: "accountId" });
  }
  if (errors.length || !party || !role) return { errors };

  const control = s.account(role.controlAccountId)!;
  // A claim is owed on the employee claims account, and nothing else posts there (DOC-15). Party setup holds
  // to this; a role saved before it did is refused here rather than posted to the wrong account.
  if ((r.kind === "expense_claim") !== (control.controlSubledger === EMPLOYEE_CLAIMS_SUBLEDGER)) {
    return { errors: [{
      code: "CONTROL_ACCOUNT_INVALID", field: "partyId",
      message: r.kind === "expense_claim"
        ? `${party.name}'s employee role posts to ${control.name}, which isn't an employee claims account; set one on the role`
        : `${party.name}'s ${wanted} role posts to ${control.name}, which is for employee claims; set its own control account on the role`,
    }] };
  }
  // Receivable-side documents debit the control account; payable-side ones credit it.
  const debitsControl = (r.kind === "invoice" && r.direction === "sales") || (r.kind === "credit_note" && r.direction === "purchase");
  const sign = debitsControl ? 1n : -1n;
  const item: OpenItem = {
    // Derived from the document and event, so a retried approval is the same request and replays.
    id: derivedUuid(`open-item:${r.id}:${r.eventCount}`), entityId: r.entityId, partyId: party.id, controlAccountId: control.id, subledger: control.controlSubledger!,
    currency: v.header.currency, documentId: r.id, dueDate: v.header.dueDate, openedOn: v.header.documentDate,
  };
  const taxed = taxLines(s, v, r.direction, sign, `${r.id}:${r.eventCount}`, r.id);
  if (taxed.errors.length) return { errors: taxed.errors };
  const lines: DraftLine[] = [
    { accountId: control.id, amount: taxed.control, currency: v.header.currency, partyId: party.id, subledgerRecordId: item.id, taxCode: "OUT_OF_SCOPE" },
    ...taxed.lines,
  ];
  if (taxed.control === 0n) return { errors: [zeroTotal()] };
  if ((taxed.control > 0n) !== (sign > 0n)) return { errors: [wrongSign(r)] };
  const taxEntries = taxed.entries.map((e) => ({ ...e, id: derivedUuid(e.id) }));
  return {
    lines, openItems: [item], taxEntries, description: `${label} · ${party.name}`,
    lineMap: (n) => (n <= 1 || n > v.lines.length + 1 ? undefined : n - 1),
  };
}

/**
 * Spend money, receive money and transfers post straight to the bank, with
 * no open item: nothing is left to settle (DOC-13). Spend and receive money
 * carry line coding and tax like a bill or an invoice. A transfer moves an
 * amount between two bank accounts; across currencies, both amounts are
 * recorded and their ratio is the rate.
 */
function cashPlan(s: LedgerSetup, r: DocumentRecord, v: DocumentVersion, label: string): Plan | { errors: DocumentError[] } {
  const entity = s.entity(r.entityId)!;
  const fc = entity.functionalCurrency;
  const party = v.header.partyId ? s.party(v.header.partyId) : undefined;
  const description = party ? `${label} · ${party.name}` : label;
  if (r.kind === "transfer") {
    const from = s.account(v.header.bankAccountId ?? "")!, to = s.account(v.header.toBankAccountId ?? "")!;
    const fromCur = v.header.currency, toCur = to.fixedCurrency ?? fc;
    const out = toMinor(v.header.amount ?? "0", s.currency(fromCur)?.minorScale ?? 2)!;
    const arrive = fromCur === toCur ? out : toMinor(v.header.toAmount ?? "0", s.currency(toCur)?.minorScale ?? 2)!;
    if (fromCur === toCur && v.header.toAmount !== undefined && toMinor(v.header.toAmount, s.currency(toCur)?.minorScale ?? 2) !== out) {
      return { errors: [{ code: "AMOUNT_INVALID", message: "In one currency, what arrives is what leaves", field: "toAmount" }] };
    }
    if (fromCur !== toCur && fromCur !== fc && toCur !== fc) {
      return { errors: [{ code: "CURRENCY_NOT_ALLOWED", message: `A transfer between two foreign currencies isn't supported yet; one side must be in ${fc}`, field: "toBankAccountId" }] };
    }
    // The foreign side carries the transfer's own rate: the ratio of the two amounts.
    const rateOf = (foreignAmount: bigint, foreignCur: string, homeAmount: bigint) =>
      exactRatio(homeAmount, s.currency(fc)!.minorScale, foreignAmount, s.currency(foreignCur)!.minorScale);
    const lines: DraftLine[] = [
      { accountId: to.id, amount: arrive, currency: toCur, rate: toCur !== fc && fromCur === fc ? rateOf(arrive, toCur, out) : undefined, description: v.header.memo },
      { accountId: from.id, amount: -out, currency: fromCur, rate: fromCur !== fc && toCur === fc ? rateOf(out, fromCur, arrive) : undefined },
    ];
    return { lines, openItems: [], taxEntries: [], description, lineMap: () => undefined };
  }
  const errors: DocumentError[] = [];
  if (v.lines.length === 0) errors.push({ code: "DOCUMENT_EMPTY", message: "Add at least one line with an amount" });
  for (const l of v.lines) if (!l.accountId) errors.push({ code: "ACCOUNT_REQUIRED", message: "Choose an account", line: l.lineNo, field: "accountId" });
  if (errors.length) return { errors };
  // Receive money debits the bank, like an invoice debits receivables; spend money credits it.
  const sign = r.direction === "sales" ? 1n : -1n;
  const taxed = taxLines(s, v, r.direction, sign, `${r.id}:${r.eventCount}`, r.id);
  if (taxed.errors.length) return { errors: taxed.errors };
  if (taxed.control === 0n) return { errors: [zeroTotal()] };
  if ((taxed.control > 0n) !== (sign > 0n)) return { errors: [wrongSign(r)] };
  const lines: DraftLine[] = [
    { accountId: v.header.bankAccountId!, amount: taxed.control, currency: v.header.currency, partyId: party?.id, description: v.header.reference },
    ...taxed.lines.map((l) => ({ ...l, partyId: party?.id })),
  ];
  return {
    lines, openItems: [], taxEntries: taxed.entries.map((e) => ({ ...e, id: derivedUuid(e.id) })), description,
    lineMap: (n) => (n <= 1 || n > v.lines.length + 1 ? undefined : n - 1),
  };
}

/**
 * What to enter in place of a negative line or total: the opposite document
 * in the same direction, or for money through the bank, the opposite direction.
 */
function remedyFor(kind: DocumentRecord["kind"], direction: DocumentRecord["direction"]): string | undefined {
  if (kind === "cash") return `enter it as ${DOCUMENT_TYPES.cash[direction === "sales" ? "purchase" : "sales"]!.label.toLowerCase()} instead`;
  const opposite = kind === "invoice" ? "credit_note" : kind === "credit_note" ? "invoice" : undefined;
  const label = opposite && DOCUMENT_TYPES[opposite][direction]?.label;
  return label ? `issue a ${label.toLowerCase()} instead` : undefined;
}

/** Lines whose total with tax is zero: nothing is owed either way. */
function zeroTotal(): DocumentError {
  return { code: "DOCUMENT_EMPTY", message: "The total comes to zero, so there is nothing to approve" };
}

/** A total on the wrong side for the document's kind: a negative invoice is a credit note. */
function wrongSign(r: DocumentRecord): DocumentError {
  const label = DOCUMENT_TYPES[r.kind][r.direction]!.label;
  const subject = r.kind === "cash" ? label : `${/^[aeiou]/i.test(label) ? "An" : "A"} ${label.toLowerCase()}`;
  const remedy = remedyFor(r.kind, r.direction);
  return { code: "TOTAL_WRONG_SIGN", message: `${subject} can't have a negative total${remedy ? `; ${remedy}` : ""}`, field: "lines" };
}

function isPositiveAmount(text: string, scale: number): boolean {
  const m = toMinor(text, scale);
  return m !== undefined && m > 0n;
}

/** The ratio to/from as an exact decimal string to 12 places. */
function exactRatio(toMinorUnits: bigint, toScale: number, fromMinorUnits: bigint, fromScale: number): string {
  const digits = roundDiv(toMinorUnits * pow10(fromScale) * pow10(12), fromMinorUnits * pow10(toScale));
  const str = digits.toString().padStart(13, "0");
  return `${str.slice(0, -12)}.${str.slice(-12)}`.replace(/\.?0+$/, "") || "0";
}

function abs(x: bigint): bigint { return x < 0n ? -x : x; }

/** What a person asked for when approving, unapproving or voiding: the document, the version they saw, and who. */
function eventIntent(event: string, documentId: Id, version: number, principalId: Id): string {
  return hashOf({ event: `document.${event}`, documentId, version, principalId });
}

/**
 * What a person asked for in a correction: the whole edit, in one canonical
 * form, so a retry that means the same thing is the same intent (LED-12).
 * Numbers take their shortest form ("400.00" is "400"), and the defaults
 * `build` fills without reading setup are filled here too: quantity 1, tax
 * mode exclusive, no dimensions, and a blank field as one left out.
 */
export function correctionIntent(req: SaveDraftRequest): string {
  const blank = <T>(v: T | undefined): T | undefined => (v === "" ? undefined : v);
  const number = (v: string | undefined) => (blank(v) === undefined ? undefined : canonicalDecimal(v!));
  const canonical = {
    ...req,
    header: { ...req.header, taxMode: req.header.taxMode ?? "exclusive", amount: number(req.header.amount), toAmount: number(req.header.toAmount) },
    lines: req.lines.map((l) => ({
      ...l, accountId: blank(l.accountId), description: blank(l.description), taxCode: blank(l.taxCode), receipt: blank(l.receipt),
      quantity: number(l.quantity) ?? "1", unitPrice: number(l.unitPrice), dimensions: l.dimensions ?? {},
    })),
  };
  return hashOf({ event: "document.correct", req: canonical });
}

/** A refusal from the service's own reading of the document, which a twin that committed first can cause. */
function stateRefusal(r: DocumentResult): boolean {
  return r.status === "refused" && r.errors.length > 0 && r.errors.every((e) => e.code === "VERSION_STALE" || e.code === "NOT_A_DRAFT" || e.code === "NOT_APPROVED");
}

export interface CorrectionPreview {
  status: "preview";
  kind: CorrectionKind;
  /** Net change per account in home currency, control accounts left out. */
  changes: { accountId: Id; functional: bigint }[];
  /** What the person reads before saving, such as "Repairs down 100.00 USD." */
  sentences: string[];
}


/** The display number for a sequence value, such as INV-000042. */
export function formatNumber(prefix: string, n: number): string {
  return `${prefix}-${String(n).padStart(6, "0")}`;
}

// ---------------------------------------------------------------------------
// Building a version: defaults first, then exact amounts
// ---------------------------------------------------------------------------

/**
 * `keepRatesOf` is the approved version a correction starts from: its mileage
 * lines' rates stay for the same trip date and unit (DOC-15).
 */
export function build(
  s: LedgerSetup, req: SaveDraftRequest, prior?: PriorVersion, keepRatesOf?: DocumentVersion,
  context: { history?: PartyHistory | undefined } & Pick<SaveInternals, "capture" | "headerSuggestions" | "lineOrigins"> = {},
): { header: DocumentHeader; lines: DocumentLine[]; errors: DocumentError[] } {
  const errors: DocumentError[] = [];
  const fail = (e: DocumentError) => errors.push(e);
  const h = req.header;
  const entity = s.entity(h.entityId);
  if (!entity) fail({ code: "ENTITY_UNKNOWN", message: "Unknown entity", field: "entityId" });
  if (!isDate(h.documentDate)) fail({ code: "DATE_INVALID", message: "The document date is a calendar date, such as 2026-12-03", field: "documentDate" });
  if (h.dueDate !== undefined && !isDate(h.dueDate)) fail({ code: "DATE_INVALID", message: "The due date is a calendar date", field: "dueDate" });

  // The party, and the role this direction needs.
  let party: Party | undefined;
  let role: PartyRole | undefined;
  if (h.partyId) {
    party = s.party(h.partyId);
    if (!party) fail({ code: "PARTY_UNKNOWN", message: "Unknown customer or supplier", field: "partyId" });
    else if (party.archived) fail({ code: "PARTY_ARCHIVED", message: `${party.name} is archived and can't be chosen on a new document`, field: "partyId" });
    else {
      const wanted = req.direction === "sales" ? ["customer"] : req.kind === "expense_claim" ? ["employee"] : ["supplier"];
      role = party.roles.find((r) => wanted.includes(r.role));
      if (!role) fail({ code: "PARTY_ROLE_MISSING", message: `${party.name} isn't set up as a ${wanted[0]}`, field: "partyId" });
    }
  }

  const currency = h.currency ?? role?.currency ?? entity?.functionalCurrency ?? "";
  const scale = s.currency(currency)?.minorScale;
  if (scale === undefined) fail({ code: "CURRENCY_UNKNOWN", message: `Unknown currency ${currency}`, field: "currency" });
  // Every amount a document keeps is capped like the amounts it posts, so a
  // draft that could never be approved is refused when it is saved (LED-9).
  const cap = (cur: string) => `${formatMinor(AMOUNT_MAX, s.currency(cur)?.minorScale ?? 2)} ${cur}`;
  const dueDate = h.dueDate ?? (role && isDate(h.documentDate) ? addDays(h.documentDate, role.termsDays) : undefined);
  const header: DocumentHeader = {
    entityId: h.entityId, partyId: h.partyId, documentDate: h.documentDate, dueDate, currency,
    taxMode: h.taxMode ?? "exclusive", reference: h.reference, memo: h.memo,
    bankAccountId: h.bankAccountId, toBankAccountId: h.toBankAccountId, amount: h.amount, toAmount: h.toAmount,
    ...resolveAddresses(party, req, prior, fail),
  };
  // A captured bill keeps what it was made from, and what its header fields were read as (BNK-5). A field
  // still as it was read shows its source as the capture; one a person changed shows as entered.
  const capture = context.capture ?? prior?.version.header.capture;
  const headerSuggestions = context.headerSuggestions ?? prior?.version.header.suggestions;
  if (capture) header.capture = capture;
  if (headerSuggestions && Object.keys(headerSuggestions).length) {
    header.suggestions = headerSuggestions;
    const now = header as unknown as Record<string, unknown>;
    header.sources = {
      ...(header.sources ?? {}),
      ...Object.fromEntries(Object.entries(headerSuggestions).map(([f, x]) => [f, now[f] === x.value ? "capture" as const : "entered" as const])),
    };
  }
  if (req.kind === "cash" || req.kind === "transfer") {
    const bank = (id: Id | undefined, field: string, what: string) => {
      const a = id ? s.account(id) : undefined;
      if (!a || a.controlSubledger || a.statistical || a.type !== "asset") fail({ code: "BANK_ACCOUNT_REQUIRED", message: `Choose the bank account ${what}`, field });
      return a;
    };
    const from = bank(h.bankAccountId, "bankAccountId", req.kind === "transfer" ? "the money leaves" : "the money moves through");
    const fromCurrency = from?.fixedCurrency ?? entity?.functionalCurrency;
    if (from && fromCurrency !== currency) fail({ code: "CURRENCY_NOT_ALLOWED", message: `${from.name} holds ${fromCurrency}`, field: "currency" });
    if (req.kind === "transfer") {
      const to = bank(h.toBankAccountId, "toBankAccountId", "the money arrives in");
      if (from && to && from.id === to.id) fail({ code: "TRANSFER_SAME_ACCOUNT", message: "A transfer moves money between two accounts", field: "toBankAccountId" });
      if (req.lines.length) fail({ code: "TRANSFER_LINES", message: "A transfer has no lines; give the amount", field: "lines" });
      const toCurrency = to?.fixedCurrency ?? entity?.functionalCurrency;
      if (!h.amount || !isPositiveAmount(h.amount, scale ?? 2)) fail({ code: "AMOUNT_INVALID", message: "Enter how much leaves", field: "amount" });
      else if (!withinAmountCap(toMinor(h.amount, scale ?? 2)!)) fail({ code: "AMOUNT_TOO_LARGE", message: `A transfer can't be more than ${cap(currency)}`, field: "amount" });
      const toScale = s.currency(toCurrency ?? "")?.minorScale ?? 2;
      if (toCurrency !== currency && (!h.toAmount || !isPositiveAmount(h.toAmount, toScale))) {
        fail({ code: "AMOUNT_INVALID", message: `Enter how much ${toCurrency} arrives`, field: "toAmount" });
      } else if (h.toAmount && isPositiveAmount(h.toAmount, toScale) && !withinAmountCap(toMinor(h.toAmount, toScale)!)) {
        fail({ code: "AMOUNT_TOO_LARGE", message: `A transfer can't be more than ${cap(toCurrency ?? currency)}`, field: "toAmount" });
      }
    }
  }

  const history = context.history ?? NO_HISTORY;
  const lineIds = new Set<string>();
  const lines = req.lines.map((input, i): DocumentLine => {
    const lineNo = i + 1;
    const lf = (code: DocumentError["code"], message: string, field: string) => fail({ code, message, line: lineNo, field });
    // The same line in the version the editor started from: its suggestions follow it (field-sources.ts).
    const priorLine = priorLineFor(prior?.version, input.lineId, lineNo);
    if (priorLine === null || (input.lineId !== undefined && lineIds.has(input.lineId))) lf("LINE_UNKNOWN", "That line isn't on the version you started from, or is listed twice", "lineId");
    if (input.lineId !== undefined) lineIds.add(input.lineId);
    for (const p of suggestionInputProblems(input)) lf("SUGGESTION_INVALID", p.message, p.field);
    const fill = new LineSources(priorLine ?? undefined, priorLine ? undefined : (context.lineOrigins?.[i] ?? input.origin));
    const sources = fill.sources;
    // History and AI offer values that are checked before use; an AI suggestion fills only what nothing else does.
    const fromHistory = (field: string): Candidate | undefined => {
      const c = history.at(lineNo, field);
      return c?.value !== undefined && usableValue(s, h.entityId, field, c.value) ? c : undefined;
    };
    const fromAi = (field: string) => aiCandidate(s, h.entityId, input.aiSuggestions, field, priorLine ?? undefined);

    const item = input.itemId ? s.item(input.itemId) : undefined;
    if (input.itemId && !item) lf("ITEM_UNKNOWN", "Unknown item", "itemId");
    if (item?.archived) lf("ITEM_ARCHIVED", `Item ${item.code} is archived`, "itemId");
    const sales = req.direction === "sales";
    const claim = req.kind === "expense_claim";

    // An expense claim's lines carry receipts and mileage (DOC-15). A blank receipt is none.
    const receipt = input.receipt === undefined || input.receipt === "" ? undefined : input.receipt;
    if (receipt !== undefined && (!claim || !isReceiptReference(receipt))) {
      lf("RECEIPT_INVALID", claim ? "A receipt is a reference to its attachment: at most 500 characters, with no control characters" : "Only an expense claim's lines carry a receipt", "receipt");
    }
    if (input.mileage !== undefined && !claim) lf("MILEAGE_INVALID", "Only an expense claim has mileage lines", "mileage");
    // A mileage line's unit price is the rate in force on its trip date, and its quantity is the distance.
    const priced = input.mileage !== undefined && claim
      ? priceMileage(s, h.entityId, currency, input, keepRatesOf, isDate, (code, message, field) => lf(code, message, field)) : undefined;
    if (priced) sources.unitPrice = "mileage_rate";

    const accountId = fill.pick("accountId", input.accountId, [
      { source: "item", value: sales ? item?.incomeAccountId : item?.expenseAccountId }, { source: "party", value: role?.defaultAccountId },
      fromHistory("accountId"), fromAi("accountId"),
    ]);
    const description = fill.pick("description", input.description, [{ source: "item", value: item?.name }, fromAi("description")]) ?? "";
    const unitPrice = priced?.rate
      ?? fill.pick("unitPrice", input.unitPrice, [{ source: "item", value: sales ? item?.salePrice : item?.purchasePrice }, fromAi("unitPrice")]) ?? "0";
    const taxCode = fill.pick("taxCode", input.taxCode, [
      ...taxCodeCandidates(sales ? item?.salesTaxCode : item?.purchaseTaxCode, role?.defaultTaxCode), fromAi("taxCode"),
    ]);
    const quantity = input.quantity && input.quantity !== "" ? input.quantity : "1";
    // Dimensions: entered, then the party's defaults, the account's (this entity's first) and the person's,
    // this party's history, and an AI suggestion (DIM-5). No default fills a dimension the account doesn't allow (DIM-3).
    const lineAccount = accountId ? s.account(accountId) : undefined;
    const accountDefaults = lineAccount ? accountDimensionDefaults(s, lineAccount.id, h.entityId) : {};
    const personDefaults = personDimensionDefaults(s, req.principalId);
    const given = input.dimensions ?? {};
    const dimensions: Record<Id, Id> = {};
    const named = new Set([
      ...Object.keys(given), ...Object.keys(role?.defaultDimensions ?? {}), ...Object.keys(accountDefaults), ...Object.keys(personDefaults),
      ...history.dimensionsAt(lineNo), ...(input.aiSuggestions ?? []).flatMap((x) => (x.field?.startsWith("dimensions.") ? [x.field.slice("dimensions.".length)] : [])),
      ...Object.keys(priorLine?.suggestions ?? {}).flatMap((f) => (f.startsWith("dimensions.") ? [f.slice("dimensions.".length)] : [])),
    ]);
    for (const d of [...named].sort()) {
      const field = `dimensions.${d}`;
      const offered: Candidate[] = lineAccount?.dimensionRules[d] === "not_allowed" ? [] : [
        { source: "party", value: role?.defaultDimensions?.[d] }, { source: "account", value: accountDefaults[d] },
        { source: "user", value: personDefaults[d] }, ...[fromHistory(field), fromAi(field)].filter((c): c is Candidate => c !== undefined),
      ];
      const v = fill.pick(field, given[d], offered);
      if (v !== undefined) dimensions[d] = v;
    }

    if (accountId) {
      const a = s.account(accountId);
      if (!a) lf("ACCOUNT_UNKNOWN", "Unknown account", "accountId");
      else if (a.controlSubledger) lf("CONTROL_ACCOUNT", `Account ${a.code} is a control account; the document posts to it for you`, "accountId");
    }
    if (taxCode && !s.taxCodeExists(taxCode)) lf("TAX_CODE_UNKNOWN", `Unknown tax code ${taxCode}`, "taxCode");
    for (const [d, v] of Object.entries(dimensions)) {
      const value = s.dimensionValue(v);
      if (!value || value.dimensionId !== d) lf("DIMENSION_VALUE_UNKNOWN", "Unknown dimension value", `dimensions.${d}`);
    }

    let amount = 0n;
    try {
      const q = parseDecimal(quantity);
      const p = parseDecimal(unitPrice);
      // A line may be negative, such as a discount line. The document's total may not be on the
      // wrong side for its kind: that is refused when it would post (TOTAL_WRONG_SIGN).
      if (scale !== undefined) amount = roundDiv(q.digits * p.digits * pow10(scale), pow10(q.scale + p.scale));
    } catch {
      lf("NUMBER_INVALID", "Quantity and unit price are numbers, such as 3 or 125.00", "quantity");
    }
    if (!withinAmountCap(amount)) lf("AMOUNT_TOO_LARGE", `A line can't come to more than ${cap(currency)}, either way`, "amount");
    return {
      lineNo, itemId: input.itemId, accountId, description, quantity, unitPrice, amount, taxCode, dimensions, sources,
      ...(receipt !== undefined ? { receipt } : {}), ...(priced ? { mileage: priced.mileage } : {}),
      lineId: priorLine?.lineId ?? uuidv7(),
      ...(Object.keys(fill.suggestions).length ? { suggestions: fill.suggestions } : {}),
    };
  });
  if (lines.every((l) => withinAmountCap(l.amount)) && !withinAmountCap(lines.reduce((t, l) => t + l.amount, 0n))) {
    fail({ code: "AMOUNT_TOO_LARGE", message: `The lines can't come to more than ${cap(currency)} together, either way`, field: "subtotal" });
  }

  return { header, lines, errors };
}

type Refusal = Extract<DocumentResult, { status: "refused" }>;

function refused(e: DocumentError): DocumentResult {
  return { status: "refused", errors: [e] };
}

function isDate(d: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
