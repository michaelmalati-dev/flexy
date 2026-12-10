// Reads and corrections of coding (AI-1, AI-5, AI-8): how accurate each
// source's suggestions have been at approval, and "always for this party",
// which shows its full reach before it spreads.

import type { CommandEngine, CommandError, Id, LedgerSetup, Party, PartyRole } from "@flexy/ledger";
import { accuracyOf, lineValue, NO_HISTORY, usableValue, type AccuracyKey, type AccuracyRow } from "./field-sources";
import type { DocumentError, DocumentRecord, DocumentVersion, DraftLineInput, SaveDraftRequest } from "./model";
import { build, type DocumentService } from "./service";
import type { DocumentStore } from "./store";

/** A field a party's role has a default for. */
export type DefaultField = "accountId" | "taxCode" | `dimensions.${string}`;

export interface AlwaysRequest {
  principalId: Id;
  partyId: Id;
  role: PartyRole["role"];
  field: DefaultField;
  /** The new default: an account ID, a tax code or a dimension value ID. */
  value: string;
}

/** One line of an open draft that would change, and how. */
export interface AlwaysLineChange {
  lineNo: number;
  lineId?: Id | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

/** Everything "always for this party" would change, before anything does (AI-5). */
export interface AlwaysPreview {
  status: "preview";
  partyId: Id;
  /** The party's version the change is built on: applying it after the party changed is refused. */
  partyVersion: number;
  role: PartyRole["role"];
  field: DefaultField;
  /** The role's default now, and what it becomes. */
  from?: string | undefined;
  to: string;
  /** Open drafts of this party whose lines would take the new default. Values a person typed never change. */
  drafts: { documentId: Id; version: number; number?: string | undefined; lines: AlwaysLineChange[] }[];
  /** Repeating templates that would take it. Templates don't exist yet, so this is always empty. */
  templates: never[];
}

export type AlwaysResult =
  | { status: "done"; default: { from?: string | undefined; to: string }; drafts: { documentId: Id; status: "saved" | "refused"; version?: number | undefined; errors?: DocumentError[] | undefined }[] }
  | { status: "refused"; errors: (DocumentError | CommandError)[] };

export class CodingService {
  constructor(private readonly store: DocumentStore, private readonly documents: DocumentService, private readonly commands: CommandEngine) {}

  /**
   * How suggestions fared at approval, grouped by any of source, model
   * version, party, field, rule and template (AI-1, AI-8). A party's figures
   * are what a policy that lets a supplier's bills post alone reads (BNK-5).
   */
  async accuracy(req: { entityId?: Id | undefined; partyId?: Id | undefined; by?: readonly AccuracyKey[] | undefined } = {}): Promise<AccuracyRow[]> {
    const outcomes = await this.store.outcomes({ ...(req.entityId ? { entityId: req.entityId } : {}), ...(req.partyId ? { partyId: req.partyId } : {}) });
    return accuracyOf(outcomes, req.by ?? ["source"]);
  }

  /** What making `value` the party's default for `field` would change: the role's default and open drafts (AI-5). */
  async previewAlways(req: AlwaysRequest): Promise<AlwaysPreview | { status: "refused"; errors: DocumentError[] }> {
    const s = await this.store.setup();
    const party = s.party(req.partyId);
    const at = party?.roles.findIndex((r) => r.role === req.role) ?? -1;
    if (!party) return refused("PARTY_UNKNOWN", "No such party", "partyId");
    if (at < 0) return refused("PARTY_ROLE_MISSING", `${party.name} isn't set up as a ${req.role}`, "role");
    if (!isDefaultField(req.field)) return refused("FIELD_INVALID", "A party's default is an account, a tax code or a dimension's value", "field");
    if (!usableDefault(s, req.field, req.value)) return refused("VALUE_INVALID", "That value can't be a default for this field", "value");
    const role = party.roles[at]!;
    const changed = withDefault(party, at, req.field, req.value);
    const view: LedgerSetup = Object.assign(Object.create(s) as LedgerSetup, { party: (id: Id) => (id === party.id ? changed : s.party(id)) });

    const drafts: AlwaysPreview["drafts"] = [];
    for (const status of ["draft", "submitted"] as const) {
      for (const r of await this.store.listDocuments({ status })) {
        if (!roleTakes(req.role, r)) continue;
        const v = await this.store.loadVersion(r.id, r.currentVersion);
        if (!v || v.header.partyId !== party.id) continue;
        // Rebuilt against the new default, with only this field left to the sources where a person didn't type it.
        const rebuilt = build(view, resave(r, v, req.principalId, req.field), { version: v, issued: r.number !== undefined }, undefined, { history: NO_HISTORY });
        const lines = v.lines.flatMap((l, i): AlwaysLineChange[] => {
          const from = lineValue(l, req.field);
          const to = rebuilt.lines[i] ? lineValue(rebuilt.lines[i]!, req.field) : from;
          return from === to ? [] : [{ lineNo: l.lineNo, lineId: l.lineId, from, to }];
        });
        if (lines.length) drafts.push({ documentId: r.id, version: v.version, number: r.number, lines });
      }
    }
    return {
      status: "preview", partyId: party.id, partyVersion: party.version, role: req.role, field: req.field,
      from: defaultOf(role, req.field), to: req.value, drafts, templates: [],
    };
  }

  /**
   * Makes the change a preview showed: the role's default, then each draft it
   * listed, where the lines take the new value as the person's own choice, so
   * the suggestion they replace counts as changed at approval. Refused if
   * anything moved since the preview; preview again.
   */
  async applyAlways(req: AlwaysRequest & { key: string; preview: AlwaysPreview }): Promise<AlwaysResult> {
    const now = await this.previewAlways(req);
    if (now.status !== "preview") return now;
    if (JSON.stringify([now.partyVersion, now.from, now.to, now.drafts]) !== JSON.stringify([req.preview.partyVersion, req.preview.from, req.preview.to, req.preview.drafts])) {
      return refused("PREVIEW_STALE", "Something changed since the preview; preview again to see what this would change now", "preview");
    }
    const s = await this.store.setup();
    const party = s.party(req.partyId)!;
    const at = party.roles.findIndex((r) => r.role === req.role);
    const roles = withDefault(party, at, req.field, req.value).roles;
    const done = await this.commands.execute({
      key: `${req.key}:default`, principalId: req.principalId,
      command: { type: "party.update", partyId: party.id, expectedVersion: now.partyVersion, changes: { roles } },
    });
    if (done.status === "refused") return { status: "refused", errors: done.errors };
    const drafts: Extract<AlwaysResult, { status: "done" }>["drafts"] = [];
    for (const d of now.drafts) {
      const r = await this.store.loadDocument(d.documentId);
      const v = r && (await this.store.loadVersion(r.id, d.version));
      if (!r || !v) { drafts.push({ documentId: d.documentId, status: "refused", errors: [{ code: "VERSION_STALE", message: "The draft changed since the preview" }] }); continue; }
      const request = resave(r, v, req.principalId);
      const lines = request.lines.map((l, i) => {
        const change = d.lines.find((c) => c.lineNo === i + 1);
        return change ? withField(l, req.field, change.to) : l;
      });
      const saved = await this.documents.saveDraft({ ...request, lines });
      drafts.push(saved.status === "saved"
        ? { documentId: d.documentId, status: "saved", version: saved.version }
        : { documentId: d.documentId, status: "refused", errors: saved.status === "refused" ? saved.errors : [] });
    }
    return { status: "done", default: { from: now.from, to: now.to }, drafts };
  }
}

function refused(code: string, message: string, field?: string): { status: "refused"; errors: DocumentError[] } {
  return { status: "refused", errors: [{ code, message, field }] };
}

function isDefaultField(field: unknown): field is DefaultField {
  return field === "accountId" || field === "taxCode" || (typeof field === "string" && /^dimensions\.[^.\s]+$/.test(field));
}

/** A value a party's default may hold: as a source's offer is checked, for any entity the account is open to. */
function usableDefault(s: LedgerSetup, field: DefaultField, value: string): boolean {
  if (field === "accountId") {
    const a = typeof value === "string" ? s.account(value) : undefined;
    return a !== undefined && usableValue(s, a.entityIds?.[0] ?? "", field, value);
  }
  return usableValue(s, "", field, value);
}

function defaultOf(role: PartyRole, field: DefaultField): string | undefined {
  if (field === "accountId") return role.defaultAccountId;
  if (field === "taxCode") return role.defaultTaxCode;
  return role.defaultDimensions?.[field.slice("dimensions.".length)];
}

/** The party with one role's default for `field` set to `value`. */
function withDefault(party: Party, at: number, field: DefaultField, value: string): Party {
  const roles = party.roles.map((r, i) => {
    if (i !== at) return r;
    if (field === "accountId") return { ...r, defaultAccountId: value };
    if (field === "taxCode") return { ...r, defaultTaxCode: value };
    return { ...r, defaultDimensions: { ...(r.defaultDimensions ?? {}), [field.slice("dimensions.".length)]: value } };
  });
  return { ...party, roles };
}

/** Which documents a role's default reaches. */
function roleTakes(role: PartyRole["role"], r: DocumentRecord): boolean {
  if (role === "customer") return r.direction === "sales";
  if (role === "employee") return r.kind === "expense_claim";
  return r.direction === "purchase" && r.kind !== "expense_claim" && r.kind !== "transfer";
}

/**
 * A save of a draft that gives every value its current version holds, so each
 * keeps its source, except `leave`, where a person didn't type it: that field
 * goes back to the sources.
 */
function resave(r: DocumentRecord, v: DocumentVersion, principalId: Id, leave?: DefaultField): SaveDraftRequest {
  const h = v.header;
  return {
    documentId: r.id, expectedVersion: v.version, kind: r.kind, direction: r.direction, principalId,
    header: {
      entityId: h.entityId, partyId: h.partyId, documentDate: h.documentDate, dueDate: h.dueDate, currency: h.currency, taxMode: h.taxMode,
      reference: h.reference, memo: h.memo, bankAccountId: h.bankAccountId, toBankAccountId: h.toBankAccountId, amount: h.amount, toAmount: h.toAmount,
    },
    lines: v.lines.map((l): DraftLineInput => {
      const typed = leave !== undefined && l.sources[leave] === "entered";
      const input: DraftLineInput = {
        lineId: l.lineId, itemId: l.itemId, accountId: l.accountId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice,
        taxCode: l.taxCode, dimensions: { ...l.dimensions }, receipt: l.receipt, mileage: l.mileage,
      };
      return leave === undefined || typed ? input : withField(input, leave, undefined);
    }),
  };
}

/** A line input with one field set, or left to the sources when `value` is undefined. */
function withField(l: DraftLineInput, field: DefaultField, value: string | undefined): DraftLineInput {
  if (field.startsWith("dimensions.")) {
    const dims: Record<Id, Id> = { ...(l.dimensions ?? {}) };
    const d = field.slice("dimensions.".length);
    if (value === undefined) delete dims[d];
    else dims[d] = value;
    return { ...l, dimensions: dims };
  }
  return { ...l, [field]: value };
}

