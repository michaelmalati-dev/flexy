// The four checks on a captured bill (documents design, "Checks on a captured
// bill"; BNK-5, CTL-7, CTL-10, AI-2). They run on every save and again before
// approval:
//
//   1. The lines add up to the total, and each tax amount is its rate times its base.
//   2. No other bill from the supplier has the same number. A near match on amount and date warns.
//   3. The bank details on the bill match the supplier's record. A mismatch holds payment.
//   4. The sender's domain isn't a lookalike of the supplier's.
//
// A failed check 1, 2 (the same number) or 4 blocks approval until it is
// fixed, or until a person, not an AI agent, clears it with a reason. Check 3
// never blocks approval: it holds payment, and starts the bank-detail change
// (CTL-7). Any check that didn't pass flags the bill, and a flagged bill is
// approved one at a time (AI-2).

import { bankDetailsAt, paymentHoldOf, roundDiv, type BankAccount, type Id, type LedgerSetup, type PostingRequest } from "@flexy/ledger";
import type { DocumentError, DocumentRecord, DocumentVersion } from "./model";
import { formatMinor, toMinor } from "./payments";
import type { DocumentStore } from "./store";
import { rateOn, taxLines } from "./tax";

export type CheckNumber = 1 | 2 | 3 | 4;

/** What a captured bill was made from (BNK-5), kept on its header from version to version. */
export interface CapturedFrom {
  channel: "inbox" | "upload";
  /** The sender's email address, for a message. */
  sender?: string | undefined;
  /** When the message or upload arrived, as an ISO timestamp. */
  receivedAt: string;
  /** A reference to the attachment; the file is stored elsewhere. */
  attachment: string;
  /** The model that read it. */
  modelVersion: string;
  /** What the bill shows, as read: its total and tax, and each line's amount and tax, as exact decimals. */
  total: string;
  tax?: string | undefined;
  lines: readonly { amount?: string | undefined; tax?: string | undefined }[];
  /** The bank details printed on it, tidied, or why they couldn't be read as an account. */
  bankAccount?: BankAccount | undefined;
  bankAccountUnreadable?: string | undefined;
  /** Failures a person cleared: each names the failure as it was, so a different one needs clearing again. */
  clearances: readonly { check: CheckNumber; failure: string; by: Id; at: string; reason: string }[];
}

export interface CaptureCheck {
  check: CheckNumber;
  name: "arithmetic" | "duplicate" | "bank_details" | "sender";
  outcome: "pass" | "warn" | "fail";
  /** What it found, in plain words. */
  message: string;
  /** A failure of check 1, 2 or 4 blocks approval until it is fixed or cleared. */
  blocks: boolean;
  /** The person who cleared this failure, and why. */
  cleared?: { by: Id; at: string; reason: string } | undefined;
  /** Check 2: the other bills it matched. */
  matches?: Id[] | undefined;
}

/** How many days apart a near duplicate's dates may be. */
export const NEAR_DUPLICATE_DAYS = 7;

/** The checks on a captured bill as it stands. Empty for a document that wasn't captured. */
export async function captureChecks(store: DocumentStore, s: LedgerSetup, r: DocumentRecord, v: DocumentVersion): Promise<CaptureCheck[]> {
  const c = v.header.capture;
  if (!c) return [];
  const checks = [arithmetic(s, r, v, c), await duplicates(store, r, v), bankDetails(s, v, c), sender(s, v, c)];
  return checks.map((x) => {
    const cleared = x.outcome === "fail" && x.blocks ? c.clearances.find((k) => k.check === x.check && k.failure === x.message) : undefined;
    return cleared ? { ...x, blocks: false, cleared: { by: cleared.by, at: cleared.at, reason: cleared.reason } } : x;
  });
}

/** Whether a bill must be approved on its own: any check didn't pass, cleared or not (AI-2). */
export function isFlagged(checks: readonly CaptureCheck[]): boolean {
  return checks.some((x) => x.outcome !== "pass");
}

// ---- 1. Arithmetic and tax --------------------------------------------------

function arithmetic(s: LedgerSetup, r: DocumentRecord, v: DocumentVersion, c: CapturedFrom): CaptureCheck {
  const scale = s.currency(v.header.currency)?.minorScale ?? 2;
  const money = (x: bigint) => `${formatMinor(x, scale)} ${v.header.currency}`;
  const problems: string[] = [];
  const read = (text: string | undefined) => (text === undefined ? undefined : toMinor(text, scale));
  v.lines.forEach((l, i) => {
    const shown = c.lines[i];
    const amount = read(shown?.amount);
    if (shown?.amount !== undefined && amount === undefined) problems.push(`line ${l.lineNo}'s amount, ${shown.amount}, isn't an amount in ${v.header.currency}`);
    else if (amount !== undefined && amount !== l.amount) problems.push(`line ${l.lineNo} comes to ${money(l.amount)}; the bill shows ${money(amount)}`);
    // Each tax amount is its rate times its base.
    const tax = read(shown?.tax);
    const code = l.taxCode ? s.taxCode(l.taxCode) : undefined;
    if (shown?.tax !== undefined && tax !== undefined && v.header.taxMode === "exclusive") {
      const rates = (code?.kind === "taxable" ? code.components : []).map((x) => rateOn(x, v.header.documentDate));
      if (rates.some((x) => x === undefined)) problems.push(`line ${l.lineNo}'s tax code has no rate on ${v.header.documentDate}`);
      else {
        const expected = rates.reduce((t, rate) => t + percentOf(l.amount, rate!), 0n);
        if (expected !== tax) problems.push(`line ${l.lineNo}'s tax at its code's rate is ${money(expected)}; the bill shows ${money(tax)}`);
      }
    }
  });
  if (c.lines.length > v.lines.length) problems.push(`the bill shows ${c.lines.length} lines; this has ${v.lines.length}`);
  const computed = taxLines(s, v, "purchase", -1n, `${r.id}:check`, r.id);
  if (computed.errors.length) problems.push(...computed.errors.map((e) => e.message));
  else {
    const total = read(c.total);
    if (total === undefined) problems.push(`the total, ${c.total}, isn't an amount in ${v.header.currency}`);
    else if (-computed.control !== total) problems.push(`the lines and tax come to ${money(-computed.control)}; the bill's total is ${money(total)}`);
    const tax = read(c.tax);
    if (c.tax !== undefined && tax !== computed.taxTotal) problems.push(`tax at the lines' codes is ${money(computed.taxTotal)}; the bill shows ${c.tax}`);
  }
  return problems.length
    ? { check: 1, name: "arithmetic", outcome: "fail", blocks: true, message: `Doesn't add up: ${problems.join("; ")}` }
    : { check: 1, name: "arithmetic", outcome: "pass", blocks: false, message: "The lines add up to the total, and the tax to its rates" };
}

/** An amount times a rate, rounded half away from zero, as the tax lines round it. */
function percentOf(amount: bigint, rate: string): bigint {
  const [whole, frac = ""] = rate.split(".");
  const scale = 10n ** BigInt(frac.length);
  return roundDiv(amount * BigInt(`${whole}${frac}`), scale);
}

// ---- 2. Duplicates ----------------------------------------------------------

/** A supplier's invoice number as compared: capitals, letters and digits only, each run of digits without its leading zeros. */
export function invoiceNumberKey(n: string | undefined): string | undefined {
  const k = n?.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/\d+/g, (d) => d.replace(/^0+(?=\d)/, ""));
  return k ? k : undefined;
}

async function duplicates(store: DocumentStore, r: DocumentRecord, v: DocumentVersion): Promise<CaptureCheck> {
  const partyId = v.header.partyId;
  if (!partyId) return { check: 2, name: "duplicate", outcome: "warn", blocks: false, message: "No supplier yet, so duplicates can't be looked for" };
  const others = (await store.partyDocuments({ entityId: r.entityId, partyId, kind: r.kind, direction: r.direction }))
    .filter((x) => x.record.id !== r.id && x.record.status !== "voided");
  const key = invoiceNumberKey(v.header.reference);
  const same = key ? others.filter((x) => invoiceNumberKey(x.version.header.reference) === key) : [];
  if (same.length) {
    return {
      check: 2, name: "duplicate", outcome: "fail", blocks: true, matches: same.map((x) => x.record.id),
      message: `Another bill from this supplier has number ${v.header.reference}: ${same.map((x) => x.record.number ?? `a ${x.record.status} bill`).join(", ")}`,
    };
  }
  const near = others.filter((x) => x.version.subtotal === v.subtotal && daysApart(x.version.header.documentDate, v.header.documentDate) <= NEAR_DUPLICATE_DAYS);
  if (near.length) {
    return {
      check: 2, name: "duplicate", outcome: "warn", blocks: false, matches: near.map((x) => x.record.id),
      message: `A bill from this supplier for the same amount within ${NEAR_DUPLICATE_DAYS} days: ${near.map((x) => x.record.number ?? `a ${x.record.status} bill`).join(", ")}`,
    };
  }
  return { check: 2, name: "duplicate", outcome: "pass", blocks: false, message: "No other bill from this supplier has this number or a near match" };
}

function daysApart(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

// ---- 3. Bank details --------------------------------------------------------

/** The identifiers that say which account: its IBAN, or its bank's code and account number. */
export function accountKey(a: BankAccount): string {
  return a.iban ?? [a.country, a.routingNumber ?? a.sortCode ?? a.bic ?? "", a.accountNumber ?? ""].join("|");
}

/** Whether the bill's bank details differ from what the party has on record now. */
export function bankMismatch(s: LedgerSetup, partyId: Id | undefined, c: CapturedFrom): boolean {
  if (c.bankAccountUnreadable !== undefined) return true;
  if (!c.bankAccount) return false;
  const record = partyId ? bankDetailsAt(s, partyId)?.details.bankAccount : undefined;
  return !record || accountKey(record) !== accountKey(c.bankAccount);
}

function bankDetails(s: LedgerSetup, v: DocumentVersion, c: CapturedFrom): CaptureCheck {
  const base = { check: 3 as const, name: "bank_details" as const, blocks: false };
  if (c.bankAccountUnreadable !== undefined) {
    return { ...base, outcome: "fail", message: `The bank details on the bill can't be read as an account (${c.bankAccountUnreadable}); payment is held` };
  }
  if (!c.bankAccount) return { ...base, outcome: "pass", message: "The bill shows no bank details" };
  const partyId = v.header.partyId;
  if (!partyId) return { ...base, outcome: "fail", message: "The bill shows bank details and has no supplier to check them against; payment is held" };
  if (!bankMismatch(s, partyId, c)) return { ...base, outcome: "pass", message: "The bank details on the bill match the supplier's record" };
  const hold = paymentHoldOf(s, partyId);
  const onRecord = bankDetailsAt(s, partyId)?.details.bankAccount;
  return {
    ...base, outcome: "fail",
    message: `The bank details on the bill (${masked(c.bankAccount)}) differ from the supplier's record (${onRecord ? masked(onRecord) : "none on record"}); payment is held`
      + (hold ? ` while change request ${hold.requestId} waits for a decision` : ""),
  };
}

function masked(a: BankAccount): string {
  const last = (x: string) => (x.length > 4 ? `••••${x.slice(-4)}` : "••••");
  return a.iban ? `${a.iban.slice(0, 2)}${last(a.iban)}` : `${a.routingNumber ?? a.sortCode ?? a.bic ?? ""} ${last(a.accountNumber ?? "")}`.trim();
}

// ---- 4. The sender's domain -------------------------------------------------

/** The domains the supplier is known by: its own email's and its contacts'. */
export function knownDomains(s: LedgerSetup, partyId: Id): string[] {
  const p = s.party(partyId);
  const emails = [p?.email, ...(p?.contacts ?? []).map((c) => c.email)].filter((e): e is string => typeof e === "string");
  return [...new Set(emails.map((e) => domainOf(e)).filter((d): d is string => d !== undefined))];
}

export function domainOf(email: string): string | undefined {
  const at = email.lastIndexOf("@");
  const d = at < 0 ? undefined : email.slice(at + 1).trim().toLowerCase().replace(/\.$/, "");
  return d ? d : undefined;
}

/** Letters that look alike, folded to one: 0 and o, 1 and l, rn and m, vv and w, and common Cyrillic and Greek twins. */
const TWINS: readonly [RegExp, string][] = [
  [/rn/g, "m"], [/vv/g, "w"], [/cl/g, "d"], [/0/g, "o"], [/[1i|!]/g, "l"], [/5/g, "s"], [/8/g, "b"], [/3/g, "e"], [/_/g, "-"],
  [/а/g, "a"], [/е/g, "e"], [/о/g, "o"], [/р/g, "p"], [/с/g, "c"], [/х/g, "x"], [/у/g, "y"], [/і/g, "l"], [/ο/g, "o"], [/α/g, "a"], [/ν/g, "v"],
];

function skeleton(name: string): string {
  return TWINS.reduce((x, [from, to]) => x.replace(from, to), name.normalize("NFKC").toLowerCase());
}

/** The part of a domain an organization registers, roughly: the last two labels, or three under a two-letter country's second level (co.uk). */
function registered(domain: string): { name: string; suffix: string } {
  const labels = domain.split(".");
  const n = labels.length >= 3 && labels.at(-1)!.length === 2 && ["co", "com", "org", "net", "ac", "gov"].includes(labels.at(-2)!) ? 3 : 2;
  const kept = labels.slice(-n);
  return { name: kept[0] ?? domain, suffix: kept.slice(1).join(".") };
}

/** Edits (insert, delete, substitute, swap neighbours) between two short strings. */
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/**
 * Whether a sender's domain imitates a known one without being it: the same
 * name with letters that look alike, a letter or two off, the same name under
 * another suffix, the known domain with a word added, or the known domain
 * used as a label of someone else's. A subdomain of a known domain is the
 * supplier's own.
 */
export function isLookalike(sender: string, known: string): boolean {
  if (sender === known || sender.endsWith(`.${known}`)) return false;
  if (sender.startsWith(`${known}.`) || sender.includes(`.${known}.`)) return true;
  // The whole domain with letters that look alike, alone or as part of someone else's.
  const sk = skeleton(sender), kk = skeleton(known);
  if (sk === kk || sk.startsWith(`${kk}.`) || sk.includes(`.${kk}.`) || sk.endsWith(`.${kk}`)) return true;
  const a = registered(sender), b = registered(known);
  if (a.name.startsWith("xn--") || sender.split(".").some((l) => l.startsWith("xn--"))) return true;
  if (a.name === b.name) return true;
  if (skeleton(a.name) === skeleton(b.name)) return true;
  const shorter = Math.min(a.name.length, b.name.length);
  if (shorter >= 4 && editDistance(a.name, b.name) <= (shorter >= 8 ? 2 : 1)) return true;
  // The known name with words around it: acme-billing.com, acmeinvoices.com, secure-acme.net.
  return b.name.length >= 4 && a.name.includes(b.name);
}

function sender(s: LedgerSetup, v: DocumentVersion, c: CapturedFrom): CaptureCheck {
  const base = { check: 4 as const, name: "sender" as const };
  if (c.channel === "upload" || c.sender === undefined) return { ...base, outcome: "pass", blocks: false, message: "Uploaded, not emailed: no sender to check" };
  const domain = domainOf(c.sender);
  if (!domain) return { ...base, outcome: "fail", blocks: true, message: `The sender, ${c.sender}, has no domain` };
  const partyId = v.header.partyId;
  if (!partyId) return { ...base, outcome: "warn", blocks: false, message: `No supplier yet to check the sender's domain, ${domain}, against` };
  const known = knownDomains(s, partyId);
  if (known.some((k) => domain === k || domain.endsWith(`.${k}`))) return { ...base, outcome: "pass", blocks: false, message: `Sent from ${domain}, a domain the supplier is known by` };
  const like = known.find((k) => isLookalike(domain, k));
  if (like) return { ...base, outcome: "fail", blocks: true, message: `Sent from ${domain}, which looks like ${like} but isn't it` };
  return {
    ...base, outcome: "warn", blocks: false,
    message: known.length ? `Sent from ${domain}, which isn't a domain the supplier is known by (${known.join(", ")})` : `Sent from ${domain}; the supplier has no email on file to check it against`,
  };
}

// ---- Paying a held bill -----------------------------------------------------

/**
 * Why a posting can't pay or settle a captured bill on payment hold: its
 * bank details still differ from the supplier's record, and no person has
 * released it. Once a change to the record makes them match, the hold lifts
 * by itself. Releases go ahead.
 */
export async function heldBillProblems(
  store: DocumentStore, request: Pick<PostingRequest, "settlements" | "openItems">,
): Promise<DocumentError[]> {
  const opened = new Set((request.openItems ?? []).map((i) => i.id));
  const ids = [...new Set((request.settlements ?? []).filter((st) => st.releasesSettlementId === undefined)
    .flatMap((st) => [st.debitItemId, st.creditItemId]).filter((id) => !opened.has(id)))];
  if (!ids.length) return [];
  const s = await store.setup();
  const errors: DocumentError[] = [];
  const seen = new Set<Id>();
  for (const { item } of await store.openItems({ ids })) {
    if (!item.documentId || seen.has(item.documentId)) continue;
    seen.add(item.documentId);
    const r = await store.loadDocument(item.documentId);
    if (!r?.flags.onHold) continue;
    const v = await store.loadVersion(r.id, r.currentVersion);
    if (!v?.header.capture || !bankMismatch(s, v.header.partyId, v.header.capture)) continue;
    errors.push({
      code: "PAYMENT_HOLD", field: "items",
      message: `${r.number ?? "This bill"} is on payment hold: the bank details on it differ from the supplier's record. `
        + "Decide the bank-detail change, or have a person release the bill with a reason, before paying or settling it",
    });
  }
  return errors;
}
