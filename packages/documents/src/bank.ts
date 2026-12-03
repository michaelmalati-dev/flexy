// Bank lines and matching (BNK-1, BNK-2, BNK-4; documents design, "Bank
// lines are evidence"). A bank line never posts. Reconciling it means
// matching it to something that did post, or creating that thing from it.
//
//   Something already recorded   match it to the posted bank line, or to money
//                                 in transit, which posts the clearing entry
//   Something new                 create a spend or receive money from it
//   Several things at once        one bank line, many documents: they must add
//                                 up, and any gap is named and posted
//
// Unmatching writes a second record and reverses whatever the match posted,
// so the earlier state comes back exactly.

import {
  reversalDraft, uuidv7,
  type BankLine, type BankMatch, type DraftJournal, type DraftLine, type Id, type IsoDate, type MatchTarget, type PostingEngine,
  type PostingRequest,
} from "@flexy/ledger";
import type { DocumentError } from "./model";
import { toMinor } from "./payments";
import { derivedUuid, type DocumentService } from "./service";
import type { DocumentStore } from "./store";

export interface StatementLineInput {
  date: IsoDate;
  /** Money in positive, such as "1250.00" or "-42.10". */
  amount: string;
  payee?: string | undefined;
  reference?: string | undefined;
  externalId?: string | undefined;
}

export interface ImportRequest {
  key: string;
  principalId: Id;
  entityId: Id;
  bankAccountId: Id;
  lines: readonly StatementLineInput[];
}

export interface MatchRequest {
  key: string;
  principalId: Id;
  bankLineIds: readonly Id[];
  /** Posted lines on the bank account: a receipt, a payment, a spend or receive money, a transfer. */
  postedLines?: readonly { journalId: Id; lineNo: number }[] | undefined;
  /** Money in transit the bank lines clear; matching posts the clearing entry. */
  inTransitItemIds?: readonly Id[] | undefined;
  /** A gap between the bank and the documents, named and posted, such as a bank fee. */
  difference?: { accountId: Id; description?: string | undefined } | undefined;
  date?: IsoDate | undefined;
}

export interface CreateFromLineRequest {
  key: string;
  principalId: Id;
  bankLineId: Id;
  accountId: Id;
  partyId?: Id | undefined;
  taxCode?: string | undefined;
  description?: string | undefined;
  dimensions?: Readonly<Record<Id, Id>> | undefined;
}

export interface Suggestion {
  kind: "posted_line" | "in_transit";
  journalId?: Id | undefined;
  lineNo?: number | undefined;
  itemId?: Id | undefined;
  date: IsoDate;
  amount: bigint;
  /** Why it was suggested, for the screen. */
  reason: string;
}

export type BankResult<T> = T | { status: "refused"; errors: DocumentError[] } | { status: "proposed"; proposalId: Id };

export class BankService {
  constructor(
    private readonly store: DocumentStore,
    private readonly engine: PostingEngine,
    private readonly documents: DocumentService,
  ) {}

  /** Imports statement lines, skipping any the account already holds (BNK-7). They post nothing. */
  async importLines(req: ImportRequest): Promise<BankResult<{ status: "imported"; lineIds: Id[]; skipped: number }>> {
    const s = await this.store.setup();
    const account = s.account(req.bankAccountId);
    const entity = s.entity(req.entityId);
    if (!account || !entity) return refused("BANK_LINE_INVALID", "Choose the bank account and entity", "bankAccountId");
    const currency = account.fixedCurrency ?? entity.functionalCurrency;
    const scale = s.currency(currency)?.minorScale ?? 2;
    const existing = await this.store.bankLines(req.bankAccountId);
    const seen = new Set(existing.map(dedupeKey));
    const batch = derivedUuid(`bank-import:${req.principalId}:${req.key}`);
    const lines: BankLine[] = [];
    let skipped = 0;
    for (const [i, x] of req.lines.entries()) {
      const amount = toMinor(x.amount, scale);
      if (amount === undefined || amount === 0n || !/^\d{4}-\d{2}-\d{2}$/.test(x.date)) {
        return refused("BANK_LINE_INVALID", `Line ${i + 1}: a date and a non-zero amount with at most ${scale} decimals`, `lines.${i}`);
      }
      const line: BankLine = {
        id: derivedUuid(`${batch}:${i}`), entityId: entity.id, bankAccountId: account.id, date: x.date, amount, currency,
        payee: x.payee || undefined, reference: x.reference || undefined, externalId: x.externalId || undefined, importBatch: batch,
      };
      const k = dedupeKey(line);
      if (seen.has(k)) { skipped++; continue; }
      seen.add(k);
      lines.push(line);
    }
    const r = await this.engine.submit({
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "bank.import", id: batch }, module: "bank", journals: [], bankLines: lines,
    });
    if (r.status === "posted") return { status: "imported", lineIds: lines.map((l) => l.id), skipped };
    return failed(r);
  }

  /** Candidates for a bank line: unmatched posted lines and money in transit for the same amount, nearest date first. */
  async suggest(bankLineId: Id): Promise<Suggestion[]> {
    const line = await this.store.bankLine(bankLineId);
    if (!line) return [];
    const out: Suggestion[] = [];
    for (const p of await this.store.unmatchedBankAccountLines(line.bankAccountId)) {
      if (p.amount === line.amount) out.push({ kind: "posted_line", journalId: p.journalId, lineNo: p.lineNo, date: p.date, amount: p.amount, reason: "Same amount, already posted" });
    }
    for (const i of await this.store.openItems({ entityId: line.entityId })) {
      if (i.item.kind !== "in_transit" || i.open === 0n) continue;
      // Money out sits as a credit in transit; the bank line for it is money out too.
      if (-i.open === line.amount && i.item.currency === line.currency) {
        out.push({ kind: "in_transit", itemId: i.item.id, date: i.item.openedOn, amount: -i.open, reason: "Money in transit for the same amount" });
      }
    }
    const distance = (d: IsoDate) => Math.abs(Date.parse(d) - Date.parse(line.date));
    return out.sort((a, b) => distance(a.date) - distance(b.date));
  }

  /**
   * Matches bank lines to what they evidence, in one commit with any
   * clearing entry and named difference. They must add up.
   */
  async match(req: MatchRequest): Promise<BankResult<{ status: "matched"; matchId: Id; journalIds: Id[] }>> {
    const s = await this.store.setup();
    const lines: BankLine[] = [];
    for (const id of req.bankLineIds) {
      const l = await this.store.bankLine(id);
      if (!l) return refused("BANK_LINE_INVALID", "No such bank line", "bankLineIds");
      lines.push(l);
    }
    if (!lines.length) return refused("BANK_LINE_INVALID", "Choose at least one bank line", "bankLineIds");
    const account = lines[0]!.bankAccountId, entityId = lines[0]!.entityId, currency = lines[0]!.currency;
    const date = req.date ?? lines.map((l) => l.date).reduce((a, b) => (b > a ? b : a));
    const journals: DraftJournal[] = [];
    const targets: MatchTarget[] = (req.postedLines ?? []).map((p) => ({ journalId: p.journalId, lineNo: p.lineNo }));
    let posted = 0n;
    for (const p of req.postedLines ?? []) {
      const l = (await this.store.loadJournal(p.journalId))?.lines.find((x) => x.lineNo === p.lineNo);
      if (l) posted += l.txAmount;
    }

    // Money in transit: post the clearing entry, and match its bank line.
    const ids = req.inTransitItemIds ?? [];
    for (const b of ids.length ? await this.store.openItems({ ids }) : []) {
      if (b.item.kind !== "in_transit" && b.item.kind !== "chargeback" && b.item.kind !== "chargeback_fee") return refused("MATCH_TARGET_INVALID", "That isn't money in transit", "inTransitItemIds");
      if (b.open === 0n) return refused("MATCH_TARGET_MATCHED", "That money in transit has already cleared", "inTransitItemIds");
      if (b.item.currency !== currency) return refused("CURRENCY_NOT_ALLOWED", "The money in transit is in another currency", "inTransitItemIds");
      const at = journals.length;
      journals.push({
        entityId, effectiveDate: date, description: "Cleared by the bank",
        lines: [
          { accountId: b.item.controlAccountId, amount: -b.open, currency, partyId: b.item.partyId, subledgerRecordId: b.item.id },
          { accountId: account, amount: b.open, currency, partyId: b.item.partyId },
        ],
      });
      targets.push({ journal: at, lineNo: 2 });
      posted += b.open;
    }

    // A named difference, such as a bank fee, posts as its own line.
    const bank = lines.reduce((t, l) => t + l.amount, 0n);
    const gap = bank - posted;
    if (gap !== 0n) {
      if (!req.difference || !s.account(req.difference.accountId)) {
        return refused("MATCH_UNBALANCED", `The bank lines come to ${fmt(bank)} and the matched items to ${fmt(posted)}; name the ${fmt(gap < 0n ? -gap : gap)} difference`, "difference");
      }
      const at = journals.length;
      const lines2: DraftLine[] = [
        { accountId: account, amount: gap, currency, description: req.difference.description ?? "Bank difference" },
        { accountId: req.difference.accountId, amount: -gap, currency, description: req.difference.description ?? "Bank difference" },
      ];
      journals.push({ entityId, effectiveDate: date, description: req.difference.description ?? "Bank difference", lines: lines2 });
      targets.push({ journal: at, lineNo: 1 });
    }

    const matchId = uuidv7();
    const r = await this.engine.submit({
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "bank.match", id: matchId }, module: "bank", journals,
      bankMatch: { id: matchId, entityId, bankAccountId: account, bankLineIds: req.bankLineIds, targets, journals: journals.map((_, i) => i) },
    } satisfies PostingRequest);
    if (r.status === "posted") return { status: "matched", matchId, journalIds: [...r.journalIds] };
    return failed(r);
  }

  /** Undoes a match: a second record, and a reversal of what it posted, so the earlier state comes back. */
  async unmatch(req: { key: string; principalId: Id; matchId: Id; date?: IsoDate }): Promise<BankResult<{ status: "unmatched" }>> {
    const m = await this.store.loadBankMatch(req.matchId);
    if (!m || m.unmatches) return refused("UNMATCH_INVALID", "No such match", "matchId");
    const journals: DraftJournal[] = [];
    for (const id of m.journalIds) {
      const j = await this.store.loadJournal(id);
      if (j) journals.push(reversalDraft(j, req.date && req.date > j.effectiveDate ? req.date : undefined));
    }
    const r = await this.engine.submit({
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "bank.unmatch", id: m.id }, module: "bank", journals,
      bankMatch: { id: derivedUuid(`unmatch:${m.id}`), entityId: m.entityId, bankAccountId: m.bankAccountId, bankLineIds: m.bankLineIds, targets: m.targets, unmatches: m.id },
    });
    if (r.status === "posted") return { status: "unmatched" };
    return failed(r);
  }

  /**
   * Creates a spend or receive money from a bank line, and matches it
   * (BNK-2 "Create"). The document is approved, then matched; if the match
   * is refused the document stays, unmatched.
   */
  async createFromLine(req: CreateFromLineRequest): Promise<BankResult<{ status: "matched"; documentId: Id; matchId: Id }>> {
    const line = await this.store.bankLine(req.bankLineId);
    if (!line) return refused("BANK_LINE_INVALID", "No such bank line", "bankLineId");
    const amount = line.amount < 0n ? -line.amount : line.amount;
    const s = await this.store.setup();
    const scale = s.currency(line.currency)?.minorScale ?? 2;
    const d = await this.documents.saveDraft({
      kind: "cash", direction: line.amount > 0n ? "sales" : "purchase", principalId: req.principalId,
      header: { entityId: line.entityId, partyId: req.partyId, documentDate: line.date, currency: line.currency, bankAccountId: line.bankAccountId, reference: line.reference, taxMode: req.taxCode ? "inclusive" : "exclusive" },
      lines: [{ accountId: req.accountId, description: req.description ?? line.payee ?? "Bank line", quantity: "1", unitPrice: minorText(amount, scale), taxCode: req.taxCode, dimensions: req.dimensions }],
    });
    if (d.status !== "saved") return { status: "refused", errors: d.status === "refused" ? d.errors : [] };
    const a = await this.documents.approve(d.documentId, d.version, req.principalId);
    if (a.status === "proposed") return { status: "proposed", proposalId: a.proposalId };
    if (a.status !== "saved") return { status: "refused", errors: a.status === "refused" ? a.errors : [] };
    // The bank line is line 1 of the document's journal.
    const m = await this.match({ key: `${req.key}:match`, principalId: req.principalId, bankLineIds: [line.id], postedLines: [{ journalId: a.record.journalIds[0]!, lineNo: 1 }] });
    if (m.status !== "matched") return m;
    return { status: "matched", documentId: d.documentId, matchId: m.matchId };
  }
}

/** A minimal CSV statement: date, amount, payee, reference, and an optional bank ID, with a header row. */
export function parseStatementCsv(text: string): StatementLineInput[] {
  const rows = text.trim().split(/\r?\n/).map(splitCsv);
  const head = rows.shift()?.map((h) => h.trim().toLowerCase()) ?? [];
  const at = (name: string) => head.indexOf(name);
  return rows.filter((r) => r.some((c) => c.trim())).map((r) => ({
    date: r[at("date")]?.trim() ?? "", amount: (r[at("amount")] ?? "").replace(/[,\s$]/g, ""),
    payee: at("payee") >= 0 ? r[at("payee")]?.trim() : undefined, reference: at("reference") >= 0 ? r[at("reference")]?.trim() : undefined,
    externalId: at("id") >= 0 ? r[at("id")]?.trim() : undefined,
  }));
}

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === "\"" && line[i + 1] === "\"") { cur += "\""; i++; } else if (ch === "\"") quoted = false; else cur += ch;
    } else if (ch === "\"") quoted = true;
    else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur);
  return out;
}

function dedupeKey(l: BankLine): string {
  return l.externalId ? `id:${l.externalId}` : `${l.date}|${l.amount}|${l.reference ?? ""}|${l.payee ?? ""}`;
}

function minorText(v: bigint, scale: number): string {
  if (scale === 0) return v.toString();
  const s = v.toString().padStart(scale + 1, "0");
  return `${s.slice(0, -scale)}.${s.slice(-scale)}`;
}

function fmt(v: bigint): string {
  const neg = v < 0n, a = neg ? -v : v;
  return `${neg ? "-" : ""}${minorText(a, 2)}`;
}

function refused(code: string, message: string, field?: string) {
  return { status: "refused" as const, errors: [{ code, message, field }] };
}

function failed(r: Awaited<ReturnType<PostingEngine["submit"]>>) {
  if (r.status === "proposed") return { status: "proposed" as const, proposalId: r.proposalId };
  return { status: "refused" as const, errors: r.status === "refused" ? r.errors.map((e) => ({ code: e.code, message: e.message, field: e.field })) : [] };
}

export type { BankMatch };
