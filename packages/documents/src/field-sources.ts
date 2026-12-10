// Where each filled field's value came from (documents design, "Coding without
// typing"; DIM-5, AI-1, AI-2, AI-8). Sources are tried in order and the first
// with an answer wins: what was entered (a bank rule or a template counts as
// entered, and is named), the item, the party, the account's and then the
// person's defaults, this party's history, and last an AI suggestion, which
// fills only what is still blank.
//
// Every field the system fills keeps a suggestion record on its line: the
// source, the value, and what stands behind it (the rule or template, the
// model version, the AI's reason and the text it read, how many earlier
// documents agree). The record follows its line from version to version. When
// a person changes the value, the record stays as it was, to be judged at
// approval: a suggestion a person changed is a measured miss (AI-1). At
// approval each record counts once, kept or changed, and the accuracy read
// adds them up by source, model version, party and field.

import { isStorableText, parseDecimal, uuidv7, type Id, type LedgerSetup } from "@flexy/ledger";
import { DOCUMENT_TYPES, type Direction, type DocumentKind, type DocumentLine, type DocumentRecord, type DocumentVersion, type FieldSource } from "./model";
import type { HistoryEntry } from "./store";

/**
 * What filled a suggested value: one of the design's sources, a rule or
 * template that counts as entered, or a captured bill's extraction (BNK-5).
 */
export type SuggestionSource = "item" | "party" | "account" | "user" | "history" | "ai" | "rule" | "template" | "capture";

/** A value the system put in a field, and what stands behind it. */
export interface FieldSuggestion {
  /** Stays the same while the suggestion stands, so it counts once at approval. */
  id: Id;
  source: SuggestionSource;
  /** The value as the field holds it: an account or dimension value ID, a tax code, a price, a description. */
  value: string;
  ruleId?: Id | undefined;
  templateId?: Id | undefined;
  /** The rule's or template's version. */
  version?: number | undefined;
  /** The AI model behind it. */
  modelVersion?: string | undefined;
  /** An AI suggestion's reason, shown where it appears (AI-2). */
  reason?: string | undefined;
  /** The text the AI read (AI-2). */
  sourceText?: string | undefined;
  /** History: how many of the party's most recent documents in a row agree. */
  agreeing?: number | undefined;
  /** A capture: where in the attachment the text was read, for the screen to highlight (BNK-5). */
  location?: string | undefined;
}

/** An AI suggestion for one field of a line (AI-2). */
export interface AiSuggestion {
  field: string;
  value: string;
  reason: string;
  sourceText?: string | undefined;
  modelVersion: string;
}

/** What gave a new line its values when a person didn't type them: a bank rule or a repeating template (source 1, named). */
export interface LineOrigin {
  kind: "rule" | "template";
  id: Id;
  version?: number | undefined;
}

/** Where a captured field was read: the text, its place in the attachment, and the model, when not the capture's own. */
export interface ReadFrom {
  sourceText?: string | undefined;
  location?: string | undefined;
  modelVersion?: string | undefined;
}

/**
 * A captured line's origin (BNK-5): its values are what the capture read,
 * each with where it read it. Only the capture service sets it, so nobody can
 * claim a capture's accuracy for values they typed.
 */
export interface CaptureOrigin {
  kind: "capture";
  modelVersion: string;
  fields: Readonly<Record<string, ReadFrom>>;
}

const REASON_MAX = 500;
const SOURCE_TEXT_MAX = 1000;
const MODEL_MAX = 100;

/** The fields a line's sources fill. */
export function isLineField(field: unknown): field is string {
  return typeof field === "string" && (["accountId", "description", "unitPrice", "taxCode"].includes(field) || /^dimensions\.[^.\s]+$/.test(field));
}

/** A line's value for one of its fields, as text. */
export function lineValue(
  l: Pick<DocumentLine, "accountId" | "dimensions"> & Partial<Pick<DocumentLine, "description" | "unitPrice" | "taxCode">>, field: string,
): string | undefined {
  if (field.startsWith("dimensions.")) return l.dimensions[field.slice("dimensions.".length)];
  const v = field === "accountId" ? l.accountId : field === "description" ? l.description : field === "unitPrice" ? l.unitPrice : field === "taxCode" ? l.taxCode : undefined;
  return v === "" ? undefined : v;
}

/** Why a line's AI suggestions or origin can't be read, as (field, message) pairs. */
export function suggestionInputProblems(input: { origin?: unknown; aiSuggestions?: unknown }): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
  if (input.origin !== undefined) {
    const o = input.origin;
    if (!isRecord(o) || (o.kind !== "rule" && o.kind !== "template") || !isStorableText(o.id, 100)
      || (o.version !== undefined && !(Number.isInteger(o.version) && (o.version as number) > 0))) {
      out.push({ field: "origin", message: "A line's origin is a bank rule or a template, by its ID, with its version if it has one" });
    }
  }
  if (input.aiSuggestions !== undefined) {
    if (!Array.isArray(input.aiSuggestions)) out.push({ field: "aiSuggestions", message: "AI suggestions are a list" });
    else {
      input.aiSuggestions.forEach((x: unknown, i) => {
        if (!isRecord(x) || !isLineField(x.field) || typeof x.value !== "string" || x.value.trim() === ""
          || !isStorableText(x.reason, REASON_MAX) || !isStorableText(x.modelVersion, MODEL_MAX)
          || (x.sourceText !== undefined && !isStorableText(x.sourceText, SOURCE_TEXT_MAX))) {
          out.push({ field: `aiSuggestions.${i}`, message: `An AI suggestion names a field and a value, says why in up to ${REASON_MAX} characters, and names its model version; the text it read is optional, on one line` });
        }
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Picking a value, and keeping its record
// ---------------------------------------------------------------------------

/** One source's answer for a field. */
export interface Candidate {
  source: Exclude<SuggestionSource, "rule" | "template">;
  value: string | undefined;
  detail?: Pick<FieldSuggestion, "modelVersion" | "reason" | "sourceText" | "agreeing"> | undefined;
}

/**
 * The sources and suggestion records of one line as it is built. `prior` is
 * the same line in the version the editor started from; `origin` is read only
 * for a new line.
 */
export class LineSources {
  readonly sources: Record<string, FieldSource> = {};
  readonly suggestions: Record<string, FieldSuggestion> = {};

  constructor(private readonly prior: DocumentLine | undefined, private readonly origin: LineOrigin | CaptureOrigin | undefined) {}

  /** A field's value: what was given, else the first source with an answer. Records where it came from. */
  pick(field: string, given: string | undefined, candidates: readonly (Candidate | undefined)[]): string | undefined {
    const before = this.prior?.suggestions?.[field];
    const priorSource = this.prior?.sources[field];
    if (given !== undefined && given !== "") {
      if (before && before.value === given) {
        // The suggested value, sent back as it was: still the suggestion's.
        this.sources[field] = priorSource ?? "entered";
        this.suggestions[field] = before;
      } else if (this.origin?.kind === "capture") {
        // What a capture read, with where it read it (BNK-5). Only the fields it read are its.
        const read = this.origin.fields[field];
        this.sources[field] = read ? "capture" : "entered";
        if (read) {
          this.suggestions[field] = {
            id: uuidv7(), source: "capture", value: given, modelVersion: read.modelVersion ?? this.origin.modelVersion,
            ...(read.sourceText !== undefined ? { sourceText: read.sourceText } : {}), ...(read.location !== undefined ? { location: read.location } : {}),
          };
        }
      } else if (this.origin) {
        // A bank rule's or a template's value counts as entered, with the rule or template named.
        this.sources[field] = "entered";
        this.suggestions[field] = {
          id: uuidv7(), source: this.origin.kind, value: given,
          ...(this.origin.kind === "rule" ? { ruleId: this.origin.id } : { templateId: this.origin.id }),
          ...(this.origin.version !== undefined ? { version: this.origin.version } : {}),
        };
      } else {
        // A person typed it. What the system suggested before stays, to count as changed at approval.
        this.sources[field] = "entered";
        if (before) this.suggestions[field] = before;
      }
      return given;
    }
    for (const c of candidates) {
      if (!c || c.value === undefined || c.value === "") continue;
      this.sources[field] = c.source;
      const same = before && priorSource === c.source && before.source === c.source && before.value === c.value;
      this.suggestions[field] = same ? { ...before, ...c.detail } : { id: uuidv7(), source: c.source, value: c.value, ...c.detail };
      return c.value;
    }
    // Nothing fills it. A suggestion the person cleared stays, to count as changed.
    if (before) this.suggestions[field] = before;
    return undefined;
  }
}

/** The line in the version the editor started from that an input line continues: by its ID, or else by position. */
export function priorLineFor(prior: DocumentVersion | undefined, lineId: Id | undefined, lineNo: number): DocumentLine | undefined | null {
  if (!prior) return lineId === undefined ? undefined : null;
  if (lineId !== undefined) return prior.lines.find((l) => l.lineId === lineId) ?? null;
  return prior.lines[lineNo - 1];
}

/** Whether the system may put this value in this field: what a source offers is checked before it is used. */
export function usableValue(s: LedgerSetup, entityId: Id, field: string, value: string): boolean {
  if (field === "accountId") {
    const a = s.account(value);
    return a !== undefined && !a.controlSubledger && !a.statistical && !s.accountHasChildren(a.id) && (!a.entityIds || a.entityIds.includes(entityId));
  }
  if (field === "taxCode") return s.taxCodeExists(value);
  if (field === "description") return isStorableText(value, REASON_MAX);
  if (field === "unitPrice") {
    try { parseDecimal(value); return true; } catch { return false; }
  }
  if (field.startsWith("dimensions.")) {
    const v = s.dimensionValue(value);
    return v !== undefined && v.dimensionId === field.slice("dimensions.".length) && v.acceptsPostings;
  }
  return false;
}

/**
 * A line's tax-code sources before an AI suggestion, in LED-16's order: the
 * item's code, then the party's. This is the hook for DOC-22 and the account's
 * default, which the tax setup work (#127) brings: it puts the party's code
 * first while the party is exempt from an authority the item's code charges,
 * and adds the account's code after the party's. Whichever is picked is
 * recorded with its source, like any other field.
 */
export function taxCodeCandidates(itemCode: string | undefined, partyCode: string | undefined): Candidate[] {
  return [{ source: "item", value: itemCode }, { source: "party", value: partyCode }];
}

/**
 * The AI candidate for a field: the first suggestion for it in this save, if
 * its value is usable, or else the AI suggestion the line already carries. An
 * agent sends its suggestions once, so a later save that leaves the field out
 * still offers it, and it isn't counted as a miss.
 */
export function aiCandidate(
  s: LedgerSetup, entityId: Id, suggestions: readonly AiSuggestion[] | undefined, field: string, prior?: DocumentLine,
): Candidate | undefined {
  const x = suggestions?.find((a) => a.field === field);
  if (x) {
    if (!usableValue(s, entityId, field, x.value)) return undefined;
    return {
      source: "ai", value: x.value,
      detail: { reason: x.reason.trim(), modelVersion: x.modelVersion.trim(), ...(x.sourceText !== undefined ? { sourceText: x.sourceText } : {}) },
    };
  }
  const before = prior?.suggestions?.[field];
  if (before?.source !== "ai" || !usableValue(s, entityId, field, before.value)) return undefined;
  return { source: "ai", value: before.value, detail: { reason: before.reason, modelVersion: before.modelVersion, sourceText: before.sourceText } };
}

// ---------------------------------------------------------------------------
// This party's history (source 5)
// ---------------------------------------------------------------------------

/** How many of a party's most recent documents history reads. */
export const HISTORY_DEPTH = 20;

/** What the party's most recent documents used on the same line: account and dimensions. */
export interface PartyHistory {
  at(lineNo: number, field: string): Candidate | undefined;
  /** The dimensions history has a value for on a line. */
  dimensionsAt(lineNo: number): string[];
}

/**
 * History from the party's approved documents of the same type, most recent
 * first. A line takes the value the most recent document used on the same
 * line, labelled with how many of the most recent documents in a row agree.
 */
export function partyHistoryOf(versions: readonly HistoryEntry[]): PartyHistory {
  const at = (lineNo: number, field: string): Candidate | undefined => {
    const values = versions.map((v) => {
      const l = v.lines[lineNo - 1];
      return l ? lineValue(l, field) : undefined;
    });
    const first = values[0];
    if (first === undefined) return undefined;
    let agreeing = 0;
    while (agreeing < values.length && values[agreeing] === first) agreeing++;
    return { source: "history", value: first, detail: { agreeing } };
  };
  return {
    at: (lineNo, field) => (field === "accountId" || field.startsWith("dimensions.") ? at(lineNo, field) : undefined),
    dimensionsAt: (lineNo) => Object.keys(versions[0]?.lines[lineNo - 1]?.dimensions ?? {}),
  };
}

/** No history: a document without a party, or one built outside a save. */
export const NO_HISTORY: PartyHistory = { at: () => undefined, dimensionsAt: () => [] };

// ---------------------------------------------------------------------------
// What a screen shows beside a field
// ---------------------------------------------------------------------------

/** The words beside a filled field (the design's "Shown beside the field as"), or undefined when it was typed. */
export function fieldLabel(kind: DocumentKind, direction: Direction, line: Pick<DocumentLine, "sources" | "suggestions" | "accountId" | "description" | "unitPrice" | "taxCode" | "dimensions">, field: string): string | undefined {
  const source = line.sources[field];
  const s = line.suggestions?.[field];
  const current = lineValue(line, field);
  switch (source) {
    case "item": return "From item";
    case "party": return "Party default";
    case "account": return "Account default";
    case "user": return "Your default";
    case "mileage_rate": return "Mileage rate";
    case "capture": return s?.sourceText !== undefined ? `Read from the bill: "${s.sourceText}"` : "Read from the bill";
    case "history": {
      const n = s?.agreeing ?? 1;
      const label = (DOCUMENT_TYPES[kind][direction]?.label ?? "document").toLowerCase();
      return n === 1 ? `Same as the last ${label}` : `Same as the last ${n} ${label}s`;
    }
    case "ai": return s?.reason;
    case "entered":
    case undefined:
      // A rule's or template's value, still as it gave it.
      if (s && s.value === current && (s.source === "rule" || s.source === "template")) return s.source === "rule" ? `Bank rule ${s.ruleId}` : `Template ${s.templateId}`;
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Outcomes at approval, and accuracy
// ---------------------------------------------------------------------------

/** One suggestion judged at an approval: kept if the approved value is still the suggested one. */
export interface SuggestionOutcome {
  suggestionId: Id;
  documentId: Id;
  entityId: Id;
  partyId?: Id | undefined;
  kind: DocumentKind;
  direction: Direction;
  /** The approval it was judged at: its request key and hash. It counts once that approval has posted. */
  approvalKey: string;
  approvalHash: string;
  /** The document's event count at that approval: a later approval of the same suggestion counts instead. */
  eventCount: number;
  version: number;
  lineNo: number;
  field: string;
  source: SuggestionSource;
  ruleId?: Id | undefined;
  templateId?: Id | undefined;
  modelVersion?: string | undefined;
  suggested: string;
  approved?: string | undefined;
  outcome: "kept" | "changed";
  recordedAt: string;
}

/** Every suggestion on the version being approved, judged kept or changed. */
export function outcomesAt(
  record: DocumentRecord, version: DocumentVersion, approval: { key: string; hash: string; at: string },
): SuggestionOutcome[] {
  const out: SuggestionOutcome[] = [];
  // A captured header's fields count as line 0, named header.<field>.
  for (const [field, s] of Object.entries(version.header.suggestions ?? {})) {
    const value = (version.header as unknown as Record<string, unknown>)[field];
    const approved = typeof value === "string" && value !== "" ? value : undefined;
    out.push({
      suggestionId: s.id, documentId: record.id, entityId: record.entityId, partyId: version.header.partyId,
      kind: record.kind, direction: record.direction, approvalKey: approval.key, approvalHash: approval.hash,
      eventCount: record.eventCount, version: version.version, lineNo: 0, field: `header.${field}`, source: s.source,
      ruleId: s.ruleId, templateId: s.templateId, modelVersion: s.modelVersion,
      suggested: s.value, approved, outcome: approved === s.value ? "kept" : "changed", recordedAt: approval.at,
    });
  }
  for (const line of version.lines) {
    for (const [field, s] of Object.entries(line.suggestions ?? {})) {
      const approved = lineValue(line, field);
      out.push({
        suggestionId: s.id, documentId: record.id, entityId: record.entityId, partyId: version.header.partyId,
        kind: record.kind, direction: record.direction, approvalKey: approval.key, approvalHash: approval.hash,
        eventCount: record.eventCount, version: version.version, lineNo: line.lineNo, field, source: s.source,
        ruleId: s.ruleId, templateId: s.templateId, modelVersion: s.modelVersion,
        suggested: s.value, approved, outcome: approved === s.value ? "kept" : "changed", recordedAt: approval.at,
      });
    }
  }
  return out;
}

/** What the accuracy read groups by. */
export type AccuracyKey = "source" | "modelVersion" | "partyId" | "field" | "ruleId" | "templateId";

export interface AccuracyRow {
  source?: SuggestionSource | undefined;
  modelVersion?: string | undefined;
  partyId?: Id | undefined;
  field?: string | undefined;
  ruleId?: Id | undefined;
  templateId?: Id | undefined;
  suggested: number;
  kept: number;
  changed: number;
  /** Kept per 10,000 suggested, rounded down: 9,250 is 92.5%. */
  accuracyBasisPoints: number;
}

/** Outcomes added up by the keys asked for, in key order. */
export function accuracyOf(outcomes: readonly SuggestionOutcome[], by: readonly AccuracyKey[]): AccuracyRow[] {
  const groups = new Map<string, AccuracyRow>();
  for (const o of outcomes) {
    const key = JSON.stringify(by.map((k) => o[k] ?? null));
    let row = groups.get(key);
    if (!row) {
      row = { suggested: 0, kept: 0, changed: 0, accuracyBasisPoints: 0 };
      for (const k of by) if (o[k] !== undefined) (row as unknown as Record<string, unknown>)[k] = o[k];
      groups.set(key, row);
    }
    row.suggested++;
    if (o.outcome === "kept") row.kept++;
    else row.changed++;
  }
  return [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, r]) => ({
    ...r, accuracyBasisPoints: Math.floor((r.kept * 10_000) / r.suggested),
  }));
}

/**
 * The outcomes that count: those of approvals that posted (the request key's
 * posting has the hash they were judged under), and of each suggestion only its
 * latest such approval.
 */
export function countedOutcomes(outcomes: readonly SuggestionOutcome[], postedHash: (key: string) => string | undefined): SuggestionOutcome[] {
  const latest = new Map<Id, SuggestionOutcome>();
  for (const o of outcomes) {
    if (postedHash(o.approvalKey) !== o.approvalHash) continue;
    const seen = latest.get(o.suggestionId);
    if (!seen || seen.eventCount < o.eventCount) latest.set(o.suggestionId, o);
  }
  return [...latest.values()];
}
