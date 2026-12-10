// Captured bills (BNK-5): a bill read from an entity's inbox or an upload
// becomes a draft whose captured fields carry the source "capture", each with
// the model version and the place in the attachment it was read from. The
// extraction model itself is outside this package: an inbox or upload adapter
// sends what it read. The four checks run on every save and before approval
// (capture-checks.ts). Nothing captured posts alone: auto-posting stays off,
// and each supplier's measured accuracy is there for a later policy to read.

import { checkPaymentDetails, isStorableText, uuidv7, type BankAccount, type Id, type IsoDate, type LedgerSetup, type Party } from "@flexy/ledger";
import type { BankDetailsService } from "./bank-details";
import { bankMismatch, captureChecks, domainOf, isFlagged, knownDomains, type CaptureCheck, type CapturedFrom, type CheckNumber } from "./capture-checks";
import { accuracyOf, type AccuracyRow, type AiSuggestion, type CaptureOrigin, type FieldSuggestion, type ReadFrom } from "./field-sources";
import { derivedUuid } from "./ids";
import type { DocumentError, DocumentRecord, DocumentResult, DocumentVersion, DraftLineInput, SaveDraftRequest } from "./model";
import type { DocumentService } from "./service";
import type { DocumentStore } from "./store";

/** A value the extraction read, with where it read it (AI-2: the source fields are highlighted). */
export interface Read<T> extends ReadFrom {
  value: T;
}

export interface CapturedLine {
  description?: Read<string> | undefined;
  quantity?: Read<string> | undefined;
  unitPrice?: Read<string> | undefined;
  /** The line's amount as the bill shows it. Without a unit price, the line is one of this. */
  amount?: Read<string> | undefined;
  /** The line's tax as the bill shows it, if it shows one per line. */
  tax?: Read<string> | undefined;
  /** Coding an agent suggests for the line, filling only what nothing else fills. */
  aiSuggestions?: readonly AiSuggestion[] | undefined;
}

export interface CaptureRequest {
  /** The message's or upload's own ID: a retry names the same draft. */
  key: string;
  /** Who captured it: an inbox adapter, an agent, or the person who uploaded it. */
  principalId: Id;
  entityId: Id;
  message: { channel: "inbox" | "upload"; sender?: string | undefined; receivedAt: string; attachment: string };
  /** The model that read the attachment. */
  modelVersion: string;
  /** What the bill says about who sent it. */
  supplier?: { partyId?: Read<Id> | undefined; name?: Read<string> | undefined; email?: Read<string> | undefined; taxId?: Read<string> | undefined } | undefined;
  /** The supplier's invoice number. */
  number?: Read<string> | undefined;
  documentDate: Read<IsoDate>;
  dueDate?: Read<IsoDate> | undefined;
  currency?: Read<string> | undefined;
  lines: readonly CapturedLine[];
  tax?: Read<string> | undefined;
  total: Read<string>;
  /** The bank details printed on the bill. */
  bankAccount?: Read<unknown> | undefined;
}

export type CaptureResult =
  | (Extract<DocumentResult, { status: "saved" }> & {
    checks: CaptureCheck[];
    /** The bank-detail change this capture started, when its bank details differ from the record (CTL-7). */
    bankChange?: { status: "started" | "waiting" | "refused"; requestId?: Id | undefined; errors?: DocumentError[] | undefined } | undefined;
    replay: boolean;
  })
  | { status: "refused"; errors: DocumentError[] };

const TEXT_MAX = 500;

export class CaptureService {
  private readonly now: () => string;

  constructor(
    private readonly store: DocumentStore, private readonly documents: DocumentService, private readonly bank: BankDetailsService,
    options: { now?: () => string } = {},
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Saves a captured bill as a draft, runs the four checks, and holds payment if its bank details differ. */
  async capture(req: CaptureRequest): Promise<CaptureResult> {
    const id = derivedUuid(`capture:${req.principalId}:${req.key}`);
    const existing = await this.store.loadDocument(id);
    if (existing) {
      const v = (await this.store.loadVersion(id, existing.currentVersion))!;
      return { status: "saved", documentId: id, version: v.version, record: existing, current: v, checks: await this.checksOf(existing, v), replay: true };
    }
    const problems = captureProblems(req);
    if (problems.length) return { status: "refused", errors: problems };
    const s = await this.store.setup();

    // Who sent it: the bill's own words first, then the sender's domain.
    const supplier = matchSupplier(s, req);
    const read = (r: ReadFrom | undefined): ReadFrom => ({ sourceText: r?.sourceText, location: r?.location, modelVersion: r?.modelVersion ?? req.modelVersion });
    const header: Record<string, { value: string; from: ReadFrom }> = {};
    if (supplier) header.partyId = { value: supplier.party.id, from: read(supplier.from) };
    if (req.number) header.reference = { value: req.number.value.trim(), from: read(req.number) };
    header.documentDate = { value: req.documentDate.value, from: read(req.documentDate) };
    if (req.dueDate) header.dueDate = { value: req.dueDate.value, from: read(req.dueDate) };
    if (req.currency) header.currency = { value: req.currency.value.trim().toUpperCase(), from: read(req.currency) };
    const headerSuggestions: Record<string, FieldSuggestion> = Object.fromEntries(Object.entries(header).map(([field, h]) => [field, {
      id: uuidv7(), source: "capture" as const, value: h.value, modelVersion: h.from.modelVersion ?? req.modelVersion,
      ...(h.from.sourceText !== undefined ? { sourceText: h.from.sourceText } : {}), ...(h.from.location !== undefined ? { location: h.from.location } : {}),
    }]));

    const lines: DraftLineInput[] = [];
    const lineOrigins: CaptureOrigin[] = [];
    for (const l of req.lines) {
      const fields: Record<string, ReadFrom> = {};
      const input: DraftLineInput = { aiSuggestions: l.aiSuggestions };
      if (l.description) { input.description = l.description.value; fields.description = read(l.description); }
      if (l.unitPrice) {
        input.unitPrice = l.unitPrice.value; fields.unitPrice = read(l.unitPrice);
        if (l.quantity) input.quantity = l.quantity.value;
      } else if (l.amount) {
        // A line shown only by its amount is one of that amount.
        input.unitPrice = l.amount.value; fields.unitPrice = read(l.amount);
        input.quantity = l.quantity?.value ?? "1";
      } else if (l.quantity) input.quantity = l.quantity.value;
      lines.push(input);
      lineOrigins.push({ kind: "capture", modelVersion: req.modelVersion, fields });
    }

    // The bank details as an account, if they read as one (CTL-7's checks); otherwise why not.
    let bankAccount: BankAccount | undefined;
    let bankAccountUnreadable: string | undefined;
    if (req.bankAccount !== undefined) {
      const checked = checkPaymentDetails({ bankAccount: req.bankAccount.value }, (code) => s.currency(code) !== undefined);
      if (checked.details?.bankAccount) bankAccount = checked.details.bankAccount;
      else bankAccountUnreadable = checked.errors.map((e) => e.message).join("; ");
    }
    const capture: CapturedFrom = {
      channel: req.message.channel, sender: req.message.sender, receivedAt: req.message.receivedAt, attachment: req.message.attachment,
      modelVersion: req.modelVersion, total: req.total.value, tax: req.tax?.value,
      lines: req.lines.map((l) => ({ amount: l.amount?.value, tax: l.tax?.value })), bankAccount, bankAccountUnreadable, clearances: [],
    };
    const draft: SaveDraftRequest = {
      kind: "invoice", direction: "purchase", principalId: req.principalId,
      header: {
        entityId: req.entityId, partyId: header.partyId?.value, documentDate: header.documentDate!.value, dueDate: header.dueDate?.value,
        currency: header.currency?.value, reference: header.reference?.value,
      },
      lines,
    };
    const saved = await this.documents.saveDraft(draft, { id, capture, headerSuggestions, lineOrigins });
    if (saved.status !== "saved") return saved.status === "refused" ? saved : { status: "refused", errors: [] };
    return this.afterSave(saved, req.principalId, `${req.key}`);
  }

  /** The checks on a captured bill as it stands now. */
  async checks(documentId: Id): Promise<CaptureCheck[]> {
    const r = await this.store.loadDocument(documentId);
    if (!r) return [];
    return this.checksOf(r, (await this.store.loadVersion(documentId, r.currentVersion))!);
  }

  /**
   * Runs the checks again, as after a person's edit: a bank mismatch holds
   * payment and starts the bank-detail change, and a hold whose bank details
   * now match the record is lifted.
   */
  async recheck(documentId: Id, principalId: Id, key: string): Promise<CaptureCheck[] | undefined> {
    const r = await this.store.loadDocument(documentId);
    const v = r && (await this.store.loadVersion(documentId, r.currentVersion));
    if (!r || !v?.header.capture) return undefined;
    const done = await this.afterSave({ status: "saved", documentId, version: v.version, record: r, current: v }, principalId, key);
    return done.status === "saved" ? done.checks : undefined;
  }

  /**
   * A person clears a failed check 1, 2 or 4 with a reason, on a draft. The
   * clearance names the failure as it was: if the bill changes and the check
   * fails differently, it must be cleared again. Never an AI agent or an app (AI-2).
   */
  async clear(req: { documentId: Id; version: number; check: CheckNumber; reason: string; principalId: Id }): Promise<CaptureResult> {
    const s = await this.store.setup();
    const who = s.principal(req.principalId);
    if (who?.kind !== "person") return refused("NOT_A_PERSON", "Only a person clears a failed check on a captured bill");
    if (!isStorableText(req.reason, TEXT_MAX)) return refused("REASON_REQUIRED", "Say why the check can be cleared; the reason is kept with the bill", "reason");
    const r = await this.store.loadDocument(req.documentId);
    const v = r && (await this.store.loadVersion(req.documentId, r.currentVersion));
    if (!r || !v?.header.capture) return refused("DOCUMENT_UNKNOWN", "No such captured bill", "documentId");
    if (r.currentVersion !== req.version) return refused("VERSION_STALE", "The bill changed since you opened it");
    const failing = (await this.checksOf(r, v)).find((c) => c.check === req.check && c.outcome === "fail" && c.blocks);
    if (!failing) return refused("CHECK_NOT_FAILING", `Check ${req.check} isn't failing in a way that blocks approval`, "check");
    const capture: CapturedFrom = {
      ...v.header.capture,
      clearances: [...v.header.capture.clearances, { check: req.check, failure: failing.message, by: who.id, at: this.now(), reason: req.reason.trim() }],
    };
    const saved = await this.documents.saveDraft(resaveOf(r, v, req.principalId), { capture });
    if (saved.status !== "saved") return saved.status === "refused" ? saved : { status: "refused", errors: [] };
    return { ...saved, checks: await this.checksOf(saved.record, saved.current), replay: false };
  }

  /**
   * Whether a captured bill's payment is held, and why: its bank details still
   * differ from the supplier's record and no person released it.
   */
  async paymentHold(documentId: Id): Promise<{ held: boolean; message?: string | undefined; released?: DocumentRecord["flags"]["holdReleased"] }> {
    const r = await this.store.loadDocument(documentId);
    const v = r && (await this.store.loadVersion(documentId, r.currentVersion));
    if (!r || !v?.header.capture) return { held: false };
    const s = await this.store.setup();
    if (r.flags.onHold && bankMismatch(s, v.header.partyId, v.header.capture)) {
      return { held: true, message: (await this.checksOf(r, v)).find((c) => c.check === 3)?.message };
    }
    return { held: false, released: r.flags.holdReleased };
  }

  /** A person releases a bill's payment hold, saying why: it is then paid into the supplier's record, never the bill's details. */
  async releaseHold(req: { documentId: Id; principalId: Id; reason: string }): Promise<{ status: "released" } | { status: "refused"; errors: DocumentError[] }> {
    const s = await this.store.setup();
    if (s.principal(req.principalId)?.kind !== "person") return refused("NOT_A_PERSON", "Only a person releases a bill's payment hold");
    if (!isStorableText(req.reason, TEXT_MAX)) return refused("REASON_REQUIRED", "Say why the bill can be paid; the reason is kept with it", "reason");
    const r = await this.store.loadDocument(req.documentId);
    if (!r?.flags.onHold) return refused("NOT_ON_HOLD", "That bill isn't on payment hold", "documentId");
    await this.store.setFlags(r.id, { ...r.flags, onHold: false, holdReleased: { by: req.principalId, at: this.now(), reason: req.reason.trim() } });
    return { status: "released" };
  }

  /**
   * Approves captured bills together. A flagged bill (any check that didn't
   * pass, cleared or not) is approved on its own, so the whole batch is
   * refused if any is flagged (AI-2).
   */
  async approveBatch(req: { principalId: Id; documents: readonly { documentId: Id; version: number }[] }): Promise<{ status: "done"; results: DocumentResult[] } | { status: "refused"; errors: DocumentError[] }> {
    const flagged: DocumentError[] = [];
    for (const d of req.documents) {
      const r = await this.store.loadDocument(d.documentId);
      const v = r && (await this.store.loadVersion(d.documentId, r.currentVersion));
      if (r && v?.header.capture && isFlagged(await this.checksOf(r, v))) {
        flagged.push({ code: "FLAGGED_ONE_AT_A_TIME", field: d.documentId, message: `${v.header.reference ?? "A captured bill"} has checks that didn't pass; review and approve it on its own` });
      }
    }
    if (flagged.length) return { status: "refused", errors: flagged };
    const results: DocumentResult[] = [];
    for (const d of req.documents) results.push(await this.documents.approve(d.documentId, d.version, req.principalId));
    return { status: "done", results };
  }

  /**
   * How a supplier's captured bills fared at approval, field by field: what a
   * policy that lets a supplier's bills post alone reads (BNK-5, AI-1).
   * Nothing posts alone yet.
   */
  async supplierAccuracy(partyId: Id): Promise<AccuracyRow[]> {
    return accuracyOf((await this.store.outcomes({ partyId })).filter((o) => o.source === "capture"), ["partyId", "field"]);
  }

  private async checksOf(r: DocumentRecord, v: DocumentVersion): Promise<CaptureCheck[]> {
    return captureChecks(this.store, await this.store.setup(), r, v);
  }

  /** The checks after a save, and what a failed check 3 does: hold the bill's payment and start the bank-detail change. */
  private async afterSave(saved: Extract<DocumentResult, { status: "saved" }>, principalId: Id, key: string): Promise<CaptureResult> {
    const s = await this.store.setup();
    let { record } = saved;
    const v = saved.current;
    const checks = await this.checksOf(record, v);
    const bank = checks.find((c) => c.check === 3);
    let bankChange: Extract<CaptureResult, { status: "saved" }>["bankChange"];
    if (bank?.outcome === "fail") {
      if (!record.flags.onHold) {
        const flags = { ...record.flags, onHold: true };
        await this.store.setFlags(record.id, flags);
        record = { ...record, flags };
      }
      const c = v.header.capture!;
      const partyId = v.header.partyId;
      if (partyId && c.bankAccount) {
        const waiting = s.bankDetails(partyId).requests.find((x) => x.state === "waiting");
        if (waiting) bankChange = { status: "waiting", requestId: waiting.id };
        else {
          const asked = await this.bank.propose({
            key: `${key}:bank`, principalId, partyId, details: { ...(bankDetailsOnRecord(s, partyId) ?? {}), bankAccount: c.bankAccount },
            reason: `The bank details on captured bill ${v.header.reference ?? record.id} differ from the record`, documentId: record.id,
          });
          bankChange = asked.status === "done"
            ? { status: "started", requestId: asked.requestId }
            : { status: "refused", errors: asked.errors.map((e) => ({ code: e.code, message: e.message, field: e.field })) };
        }
      }
    } else if (record.flags.onHold && v.header.capture && !bankMismatch(s, v.header.partyId, v.header.capture)) {
      // The record now matches the bill: the hold has nothing left to hold.
      const flags = { ...record.flags, onHold: false };
      await this.store.setFlags(record.id, flags);
      record = { ...record, flags };
    }
    return { ...saved, record, checks, bankChange, replay: false };
  }
}

/** The details on record, without the bank account: a captured account replaces only the account, never the remittance address. */
function bankDetailsOnRecord(s: LedgerSetup, partyId: Id) {
  const v = s.bankDetails(partyId).versions.at(-1);
  return v?.details.remittanceAddress ? { remittanceAddress: v.details.remittanceAddress } : undefined;
}

/** A save of a draft as it is, for a change the capture service makes to what it was made from. */
function resaveOf(r: DocumentRecord, v: DocumentVersion, principalId: Id): SaveDraftRequest {
  const h = v.header;
  return {
    documentId: r.id, expectedVersion: v.version, kind: r.kind, direction: r.direction, principalId,
    header: {
      entityId: h.entityId, partyId: h.partyId, documentDate: h.documentDate, dueDate: h.dueDate, currency: h.currency, taxMode: h.taxMode,
      reference: h.reference, memo: h.memo,
    },
    lines: v.lines.map((l) => ({
      lineId: l.lineId, itemId: l.itemId, accountId: l.accountId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice,
      taxCode: l.taxCode, dimensions: { ...l.dimensions },
    })),
  };
}

/** The supplier a captured bill names: by its ID, its tax ID, its email, the sender's domain, or its exact name. */
function matchSupplier(s: LedgerSetup, req: CaptureRequest): { party: Party; from?: ReadFrom | undefined } | undefined {
  const suppliers = s.parties().filter((p) => !p.archived && p.roles.some((r) => r.role === "supplier"));
  const h = req.supplier;
  const one = (list: Party[]) => (list.length === 1 ? list[0] : undefined);
  const byId = h?.partyId ? suppliers.find((p) => p.id === h.partyId!.value) : undefined;
  if (byId) return { party: byId, from: h!.partyId };
  const digits = (x: string) => x.replace(/[^0-9A-Za-z]/g, "").toUpperCase();
  const byTax = h?.taxId ? one(suppliers.filter((p) => p.taxId !== undefined && digits(p.taxId) === digits(h.taxId!.value))) : undefined;
  if (byTax) return { party: byTax, from: h!.taxId };
  const email = h?.email?.value.trim().toLowerCase();
  const byEmail = email ? one(suppliers.filter((p) => [p.email, ...(p.contacts ?? []).map((c) => c.email)].some((e) => e?.toLowerCase() === email))) : undefined;
  if (byEmail) return { party: byEmail, from: h!.email };
  const domain = req.message.sender ? domainOf(req.message.sender) : undefined;
  const byDomain = domain ? one(suppliers.filter((p) => knownDomains(s, p.id).includes(domain))) : undefined;
  if (byDomain) return { party: byDomain, from: { sourceText: req.message.sender } };
  const name = h?.name?.value.trim().toLowerCase();
  const byName = name ? one(suppliers.filter((p) => p.name.trim().toLowerCase() === name)) : undefined;
  return byName ? { party: byName, from: h!.name } : undefined;
}

function captureProblems(req: CaptureRequest): DocumentError[] {
  const errors: DocumentError[] = [];
  const fail = (message: string, field: string) => errors.push({ code: "CAPTURE_INVALID", message, field });
  if (!isStorableText(req.key, 200)) fail("A capture names its message or upload by a key: plain text, up to 200 characters", "key");
  const m = req.message;
  if (!m || (m.channel !== "inbox" && m.channel !== "upload")) fail("A capture came by the inbox or an upload", "message.channel");
  else {
    if (m.channel === "inbox" && (typeof m.sender !== "string" || !domainOf(m.sender) || !isStorableText(m.sender, 254))) fail("A message names its sender's email address", "message.sender");
    if (typeof m.receivedAt !== "string" || Number.isNaN(Date.parse(m.receivedAt))) fail("When it arrived is an ISO timestamp", "message.receivedAt");
    if (!isStorableText(m.attachment, TEXT_MAX)) fail("The attachment is named by a reference, up to 500 characters", "message.attachment");
  }
  if (!isStorableText(req.modelVersion, 100)) fail("A capture names the model that read it", "modelVersion");
  const reads: [string, Read<unknown> | undefined][] = [
    ["number", req.number], ["documentDate", req.documentDate], ["dueDate", req.dueDate], ["currency", req.currency], ["tax", req.tax], ["total", req.total],
    ...req.lines.flatMap((l, i): [string, Read<unknown> | undefined][] => [
      [`lines.${i}.description`, l.description], [`lines.${i}.quantity`, l.quantity], [`lines.${i}.unitPrice`, l.unitPrice], [`lines.${i}.amount`, l.amount], [`lines.${i}.tax`, l.tax],
    ]),
  ];
  for (const [field, x] of reads) {
    if (x === undefined) continue;
    if (typeof x.value !== "string" || (x.sourceText !== undefined && !isStorableText(x.sourceText, 1000))
      || (x.location !== undefined && !isStorableText(x.location, 200)) || (x.modelVersion !== undefined && !isStorableText(x.modelVersion, 100))) {
      fail("A field read is text, with the text it was read from and its place, each on one line", field);
    }
  }
  if (!req.total) fail("A captured bill shows its total", "total");
  if (!Array.isArray(req.lines) || req.lines.length === 0) fail("A captured bill has at least one line", "lines");
  return errors;
}

function refused(code: string, message: string, field?: string): { status: "refused"; errors: DocumentError[] } {
  return { status: "refused", errors: [{ code, message, field }] };
}
