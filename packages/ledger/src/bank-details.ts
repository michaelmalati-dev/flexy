// A party's payment details (CTL-7; documents design, "Parties"): the bank
// account it is paid into and its remittance address, kept as dated versions
// that never change.
//
// A change is a request. Anyone in the organization may ask, an AI agent too:
// asking changes nothing and only holds payment. A different person decides,
// never an AI agent (AI-4). An approval records a call-back to a phone number
// the party had on file before the request was made (who called, when, which
// number) and, when given, the second factor the approver used (DOC-9). The
// number was put on file by someone other than the approver and the caller:
// a call to a number you chose proves nothing. From the moment a change is
// asked until it is decided, the party is on payment hold: the engine refuses
// any posting that pays it or settles its documents (paymentHoldProblems),
// under the commit's locks, finding the payee from the posting's own lines.
//
// Full numbers stay with the request. Reads for display mask them
// (maskPaymentDetails); payment files read them in full. Nothing kept outside
// the request holds them, a request hash included (proposalForHash).

import { canonicalJson } from "./canonical";
import type { Account, AuditEntry, CommandError, Id, LedgerError, Party, PostingRequest, SetupChange, SnapshotJournal } from "./model";
import { checkPostalAddress, isCountryCode, rowId, type PostalAddress } from "./party-contacts";
import { BANK_DETAIL_TYPES, detailKind, MONETARY_DETAIL_TYPES, NON_MONETARY_DETAIL_TYPES } from "./revaluation";
import type { LedgerSetup } from "./store";
import { isStorableText } from "./text";

/** The bank account a party is paid into. Identifiers are kept in capitals, without spaces or hyphens. */
export interface BankAccount {
  /** The name on the account. */
  accountName: string;
  /** Where the bank is: ISO 3166-1 alpha-2, such as US or GB. */
  country: string;
  /** The account's currency, when known. */
  currency?: string | undefined;
  bankName?: string | undefined;
  /** In an IBAN country: the IBAN, which says the country, bank and account. */
  iban?: string | undefined;
  /** The bank's SWIFT code (BIC): with an IBAN, or with an account number outside the US and the UK. */
  bic?: string | undefined;
  accountNumber?: string | undefined;
  /** US: the bank's nine-digit routing number (ABA). */
  routingNumber?: string | undefined;
  /** UK: the bank's six-digit sort code. */
  sortCode?: string | undefined;
  /** US: what an ACH file needs to know about the account. */
  accountType?: "checking" | "savings" | undefined;
}

/** Where and how a party is paid. At least one of the two. */
export interface PaymentDetails {
  bankAccount?: BankAccount | undefined;
  /** Where checks and remittance advice are posted. */
  remittanceAddress?: PostalAddress | undefined;
}

/** A phone number a party had on file, on one of its contacts (DOC-25). */
export interface PhoneOnFile {
  contactId: Id;
  phone: string;
  /**
   * Who put the number on file, and when, by the party's audit entries: the
   * principal of the command that set it. Absent when nobody is on record,
   * as for a party loaded outside the commands: then nobody calls it back.
   */
  recordedBy?: Id | undefined;
  recordedAt?: string | undefined;
}

/** The call that confirmed a change with the party (CTL-7). */
export interface CallBack {
  /** Who made the call: a person, not whoever asked for the change. */
  calledBy: Id;
  /** When, as an ISO timestamp: after the change was asked, and not after it was decided. */
  calledAt: string;
  /** The number called, as it was on file, and the contact it belongs to. */
  phone: string;
  contactId: Id;
}

/** The second factor a person used to decide, such as Face ID or a fingerprint on mobile (DOC-9). */
export interface SecondFactor {
  method: string;
  /** When it was checked, as an ISO timestamp. */
  verifiedAt: string;
}

/** A request to change a party's payment details. What it asks never changes; it is decided once. */
export interface BankDetailsRequest {
  id: Id;
  partyId: Id;
  /** What it asks for, in full. */
  details: PaymentDetails;
  /** The version in effect when it was asked; 0 when the party had none. */
  baseVersion: number;
  reason?: string | undefined;
  /** The captured document whose bank details differ from the party's record (BNK-5), when one started it. */
  documentId?: Id | undefined;
  proposedBy: Id;
  proposedAt: string;
  /** The phone numbers the party had on file when it was asked: the call-back goes to one of them. */
  phonesOnFile: readonly PhoneOnFile[];
  state: "waiting" | "approved" | "rejected";
  decidedBy?: Id | undefined;
  decidedAt?: string | undefined;
  decisionReason?: string | undefined;
  callBack?: CallBack | undefined;
  secondFactor?: SecondFactor | undefined;
}

/** One version of a party's payment details, in effect from its approval until the next. */
export interface BankDetailsVersion {
  partyId: Id;
  /** 1, 2, 3...: one more than the version it replaces. */
  version: number;
  details: PaymentDetails;
  /** The approved request it came from. */
  requestId: Id;
  proposedBy: Id;
  approvedBy: Id;
  /** When it took effect: when its request was approved. */
  effectiveFrom: string;
}

/** A party's payment details: every version, oldest first, and every change request, oldest first. */
export interface PartyBankDetails {
  versions: readonly BankDetailsVersion[];
  requests: readonly BankDetailsRequest[];
}

/** Why a party may not be paid now: a change to its bank details waits for a decision (CTL-7). */
export interface PaymentHold {
  partyId: Id;
  requestId: Id;
  proposedBy: Id;
  since: string;
}

export type BankDetailsCommand =
  | {
    type: "bankDetails.propose";
    /** A UUID the caller chooses, so a retry names the same request. */
    requestId: Id;
    partyId: Id;
    details: PaymentDetails;
    reason?: string | undefined;
    /** The captured document whose bank details differ from the party's record (BNK-5). */
    documentId?: Id | undefined;
  }
  | {
    type: "bankDetails.decide";
    requestId: Id;
    decision: "approve" | "reject";
    /** Required to reject; kept with the request either way. */
    reason?: string | undefined;
    /** Required to approve: who called the party back, when, and on which number it had on file. */
    callBack?: { calledBy: Id; calledAt: string; phone: string } | undefined;
    /** The second factor the approver used, when the screen asked for one (DOC-9). */
    secondFactor?: SecondFactor | undefined;
  };

/** The rows a bank-detail command writes. A decision is written before the version it makes. */
export type BankDetailsChange =
  | { kind: "bankDetailsRequest"; request: BankDetailsRequest }
  | { kind: "bankDetailsVersion"; version: BankDetailsVersion };

export type BankDetailsErrorCode =
  | "BANK_DETAILS_INVALID" | "BANK_DETAILS_UNCHANGED" | "BANK_DETAILS_STALE" | "BANK_CHANGE_WAITING"
  | "BANK_REQUEST_INVALID" | "BANK_REQUEST_EXISTS" | "BANK_REQUEST_UNKNOWN" | "BANK_REQUEST_DECIDED"
  | "CALL_BACK_REQUIRED" | "CALL_BACK_INVALID" | "CALL_BACK_NUMBER_NOT_ON_FILE";

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** The version in effect now, or at a moment (an ISO timestamp), if the party has one. */
export function bankDetailsAt(s: Pick<LedgerSetup, "bankDetails">, partyId: Id, at?: string): BankDetailsVersion | undefined {
  const versions = s.bankDetails(partyId).versions;
  if (at === undefined) return versions.at(-1);
  return versions.filter((v) => v.effectiveFrom <= at).at(-1);
}

/** The party's payment hold, if a change to its bank details waits for a decision. */
export function paymentHoldOf(s: Pick<LedgerSetup, "bankDetails">, partyId: Id): PaymentHold | undefined {
  const waiting = s.bankDetails(partyId).requests.find((r) => r.state === "waiting");
  return waiting && { partyId, requestId: waiting.id, proposedBy: waiting.proposedBy, since: waiting.proposedAt };
}

/**
 * The phone numbers on a party's contacts, in contact order. With the party's
 * audit entries, each says who put it on file (phoneRecorders).
 */
export function phonesOnFile(party: Pick<Party, "contacts">, entries?: readonly AuditEntry[]): PhoneOnFile[] {
  const recorders = entries ? phoneRecorders(entries) : undefined;
  return (party.contacts ?? []).flatMap((c) => {
    if (!c.phone) return [];
    const r = recorders?.get(c.id);
    return [{ contactId: c.id, phone: c.phone, ...(r && r.digits === digitsOf(c.phone) ? { recordedBy: r.recordedBy, recordedAt: r.recordedAt } : {}) }];
  });
}

/**
 * Who put each contact's number on file, from the party's audit entries,
 * oldest first: the principal of the party.create or party.update that set
 * the number its contact has now. A number counts as the same while its
 * digits stay the same, so a change of spacing keeps its recorder. A number
 * set outside the commands has no entry, so no recorder.
 */
export function phoneRecorders(entries: readonly AuditEntry[]): Map<Id, { digits: string; recordedBy: Id; recordedAt: string }> {
  let now = new Map<Id, { digits: string; recordedBy: Id; recordedAt: string }>();
  for (const e of entries) {
    if (e.command !== "party.create" && e.command !== "party.update") continue;
    const v = e.newValue;
    // An update that left the contacts alone doesn't list them.
    if (!isRecord(v) || (e.command === "party.update" && !("contacts" in v))) continue;
    const next = new Map<Id, { digits: string; recordedBy: Id; recordedAt: string }>();
    for (const c of Array.isArray(v.contacts) ? v.contacts : []) {
      if (!isRecord(c) || typeof c.id !== "string" || typeof c.phone !== "string" || digitsOf(c.phone) === "") continue;
      const digits = digitsOf(c.phone);
      const before = now.get(c.id);
      next.set(c.id, before?.digits === digits ? before : { digits, recordedBy: e.principalId, recordedAt: e.recordedAt });
    }
    now = next;
  }
  return now;
}

/**
 * Payment details for display: account numbers and IBANs show only their last
 * four characters. Bank codes, names and the remittance address show in full:
 * they say which bank, not which account.
 */
export function maskPaymentDetails(d: PaymentDetails): PaymentDetails {
  const a = d.bankAccount;
  return {
    ...(a ? { bankAccount: {
      ...a,
      ...(a.accountNumber !== undefined ? { accountNumber: lastFour(a.accountNumber) } : {}),
      ...(a.iban !== undefined ? { iban: `${a.iban.slice(0, 2)}${lastFour(a.iban)}` } : {}),
    } } : {}),
    ...(d.remittanceAddress ? { remittanceAddress: d.remittanceAddress } : {}),
  };
}

function lastFour(x: string): string {
  return x.length > 4 ? `••••${x.slice(-4)}` : "••••";
}

/** Whether two sets of details say the same thing, field for field. */
export function samePaymentDetails(a: PaymentDetails | undefined, b: PaymentDetails | undefined): boolean {
  return canonicalJson(a ?? {}) === canonicalJson(b ?? {});
}

type Proposal = Extract<BankDetailsCommand, { type: "bankDetails.propose" }>;

/**
 * A proposal as its request hash takes it: the details tidied and masked, as
 * its audit entry shows them. The hash is kept in the audit log beside that
 * entry, so over the full details it would let anyone who reads the log find
 * the hidden digits by trying them (review of #129, B1). A retry with other
 * hidden digits hashes the same; sameProposal tells it apart.
 */
export function proposalForHash(c: Proposal): unknown {
  const checked = checkPaymentDetails(c.details, () => true);
  return { ...c, details: checked.details ? maskPaymentDetails(checked.details) : "invalid" };
}

/** Whether a retried proposal asks for what its request holds, in full: the request it names has the same details. */
export function sameProposal(s: Pick<LedgerSetup, "bankDetailsRequest">, c: Proposal): boolean {
  const id = rowId(c.requestId);
  const stored = id ? s.bankDetailsRequest(id) : undefined;
  const checked = checkPaymentDetails(c.details, () => true);
  return stored !== undefined && checked.details !== undefined && samePaymentDetails(stored.details, checked.details);
}

// ---------------------------------------------------------------------------
// The payment hold, as the engine checks it
// ---------------------------------------------------------------------------

/** What the commit's locks let the hold check read: every item, and the side each opened on. */
export interface HoldReads {
  itemOf: (id: Id) => { partyId: Id } | undefined;
  /** The item's opening amount, whose sign is its side (CommitTx.itemOpening). */
  itemOpening: (id: Id) => bigint;
}

/**
 * Why a posting can't go ahead while a party it pays or settles with is on
 * payment hold (CTL-7): a party it names in `paysParties`, a party its lines
 * pay (partiesPaid), or the party of either item of a settlement it makes. A
 * release undoes a settlement and pays nobody, so it goes ahead. Before the
 * locks only the items the request opens are known; under them `locked`
 * reads every item.
 */
export function paymentHoldProblems(
  s: Pick<LedgerSetup, "party" | "bankDetails" | "account">,
  request: Pick<PostingRequest, "paysParties" | "settlements" | "openItems" | "documentEvent">,
  journals: readonly Pick<SnapshotJournal, "type" | "lines">[],
  locked?: HoldReads,
): LedgerError[] {
  const opened = new Map([...(request.documentEvent?.openItems ?? []), ...(request.openItems ?? [])].map((i) => [i.id, i]));
  const parties = new Set(request.paysParties ?? []);
  for (const partyId of partiesPaid(s, journals, (id) => opened.has(id), locked?.itemOpening)) parties.add(partyId);
  for (const st of request.settlements ?? []) {
    if (st.releasesSettlementId !== undefined) continue;
    for (const id of [st.debitItemId, st.creditItemId]) {
      const partyId = opened.get(id)?.partyId ?? locked?.itemOf(id)?.partyId;
      if (partyId !== undefined) parties.add(partyId);
    }
  }
  const errors: LedgerError[] = [];
  for (const partyId of [...parties].sort()) {
    const hold = paymentHoldOf(s, partyId);
    if (!hold) continue;
    errors.push({
      code: "PAYMENT_HOLD",
      message: `${s.party(partyId)?.name ?? "This party"} is on payment hold: a change to its bank details waits for a decision. `
        + `Approve or reject that change (request ${hold.requestId}) before paying or settling anything of theirs`,
    });
  }
  return errors;
}

/**
 * Whether money comes and goes through an account: cash, bank and card
 * accounts (BANK_DETAIL_TYPES), money in transit, and an asset account whose
 * detail type says nothing known, which may be the bank: it counts, failing
 * closed. Receivables, loans, prepayments and the like say otherwise.
 */
export function holdsMoney(a: Pick<Account, "type" | "statistical" | "controlSubledger" | "detailType">): boolean {
  if (a.statistical) return false;
  if (a.controlSubledger !== undefined) return a.controlSubledger.endsWith("_in_transit");
  const kind = detailKind(a.detailType);
  if (kind !== undefined && BANK_DETAIL_TYPES.includes(kind)) return true;
  return a.type === "asset" && (kind === undefined || (!MONETARY_DETAIL_TYPES.includes(kind) && !NON_MONETARY_DETAIL_TYPES.includes(kind)));
}

/**
 * The parties a posting pays, found from its lines, so the hold never rests
 * on a caller naming the payee (review of #129, S2). A party is paid when
 * its lines on money accounts (holdsMoney) net to money going out, in any
 * currency; or when money goes out of the posting while a debit on a control
 * account names it: the posting pays down what is owed to it, or advances it
 * money. A coding correction nets to nil, so it pays nobody.
 *
 * Not counted: balance loads (opening and migration journals), which record
 * money rather than move it; a reversal's credits, which give back money that
 * came in (a reversal mirrors its original exactly); and a credit on money in
 * transit that clears an item opened as money coming in, which is that money
 * arriving. Lines with no transaction amount move no money. Before the locks
 * an item's side can't be read, so a credit on money in transit that the
 * posting doesn't open counts for nothing there, and the commit decides.
 */
export function partiesPaid(
  s: Pick<LedgerSetup, "account">, journals: readonly Pick<SnapshotJournal, "type" | "lines">[],
  opens: (itemId: Id) => boolean, itemOpening?: (itemId: Id) => bigint,
): Id[] {
  const byParty = new Map<string, bigint>();
  const byCurrency = new Map<string, bigint>();
  const debited = new Set<Id>();
  const add = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);
  for (const j of journals) {
    if (j.type === "opening" || j.type === "migration") continue;
    for (const l of j.lines) {
      const a = s.account(l.accountId);
      if (!a || l.txAmount === 0n) continue;
      if (!holdsMoney(a)) {
        if (l.txAmount > 0n && a.controlSubledger !== undefined && l.partyId !== undefined && j.type !== "reversal") debited.add(l.partyId);
        continue;
      }
      if (l.txAmount < 0n) {
        if (j.type === "reversal") continue;
        const item = l.subledgerRecordId;
        if (item !== undefined && !opens(item) && (!itemOpening || itemOpening(item) > 0n)) continue;
      }
      add(byCurrency, l.txCurrency, l.txAmount);
      if (l.partyId !== undefined) add(byParty, `${l.partyId}\u0000${l.txCurrency}`, l.txAmount);
    }
  }
  const paid = new Set<Id>();
  for (const [k, v] of byParty) if (v < 0n) paid.add(k.slice(0, k.indexOf("\u0000")));
  if ([...byCurrency.values()].some((v) => v < 0n)) for (const p of debited) paid.add(p);
  return [...paid];
}

// ---------------------------------------------------------------------------
// Checking details as given
// ---------------------------------------------------------------------------

const NAME_MAX = 200;
const REASON_MAX = 500;
const METHOD_MAX = 50;

type Fail = (code: CommandError["code"], message: string, field: string) => void;
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * Checks payment details as given and returns them tidied: identifiers in
 * capitals without spaces or hyphens, and nothing left blank. `currencyKnown`
 * says whether a currency code exists.
 */
export function checkPaymentDetails(
  input: unknown, currencyKnown: (code: string) => boolean, field = "details",
): { details?: PaymentDetails; errors: CommandError[] } {
  const errors: CommandError[] = [];
  const fail: Fail = (code, message, f) => errors.push({ code, message, field: f });
  if (!isRecord(input)) {
    fail("BANK_DETAILS_INVALID", "Payment details are a bank account, a remittance address, or both", field);
    return { errors };
  }
  for (const k of Object.keys(input)) {
    if (k !== "bankAccount" && k !== "remittanceAddress") fail("BANK_DETAILS_INVALID", `Payment details have no ${k}`, `${field}.${k}`);
  }
  if (input.bankAccount === undefined && input.remittanceAddress === undefined) {
    fail("BANK_DETAILS_INVALID", "Give a bank account, a remittance address, or both", field);
  }
  const details: PaymentDetails = {};
  if (input.bankAccount !== undefined) {
    const account = checkBankAccount(input.bankAccount, currencyKnown, `${field}.bankAccount`, fail);
    if (account) details.bankAccount = account;
  }
  if (input.remittanceAddress !== undefined) {
    const checked = checkPostalAddress(input.remittanceAddress, `${field}.remittanceAddress`);
    for (const e of checked.errors) fail(e.code, e.message, e.field);
    if (checked.address) details.remittanceAddress = checked.address;
  }
  return errors.length ? { errors } : { details, errors };
}

const ACCOUNT_FIELDS = ["accountName", "country", "currency", "bankName", "iban", "bic", "accountNumber", "routingNumber", "sortCode", "accountType"];

function checkBankAccount(input: unknown, currencyKnown: (code: string) => boolean, field: string, fail: Fail): BankAccount | undefined {
  if (!isRecord(input)) { fail("BANK_DETAILS_INVALID", "A bank account has a name, a country and its numbers", field); return undefined; }
  const before = { n: 0 };
  const f: Fail = (code, message, at) => { before.n++; fail(code, message, at); };
  for (const k of Object.keys(input)) if (!ACCOUNT_FIELDS.includes(k)) f("BANK_DETAILS_INVALID", `A bank account has no ${k}`, `${field}.${k}`);
  const text = (k: string, required: boolean): string | undefined => {
    const v = input[k];
    if (v === undefined || v === null || v === "") {
      if (required) f("BANK_DETAILS_INVALID", `Give the ${k === "accountName" ? "name on the account" : k}`, `${field}.${k}`);
      return undefined;
    }
    if (!isStorableText(v, NAME_MAX)) { f("BANK_DETAILS_INVALID", `The ${k} is plain text on one line, up to ${NAME_MAX} characters`, `${field}.${k}`); return undefined; }
    return v.trim();
  };
  /** An identifier as kept: capitals, no spaces or hyphens. */
  const code = (k: string): string | undefined => {
    const v = input[k];
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string" || v.length > 64) { f("BANK_DETAILS_INVALID", `The ${k} is text`, `${field}.${k}`); return undefined; }
    return v.replace(/[\s-]/g, "").toUpperCase();
  };

  const accountName = text("accountName", true);
  const bankName = text("bankName", false);
  const country = typeof input.country === "string" ? input.country.trim().toUpperCase() : "";
  if (!isCountryCode(country)) f("COUNTRY_UNKNOWN", "The bank's country is a two-letter ISO code, such as US or GB", `${field}.country`);
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : input.currency;
  if (currency !== undefined && (typeof currency !== "string" || !currencyKnown(currency))) f("CURRENCY_UNKNOWN", "Unknown currency", `${field}.currency`);
  const accountType = input.accountType;
  if (accountType !== undefined && accountType !== "checking" && accountType !== "savings") {
    f("BANK_DETAILS_INVALID", "The account type is checking or savings", `${field}.accountType`);
  }
  const iban = code("iban"), bic = code("bic"), accountNumber = code("accountNumber");
  const routingNumber = code("routingNumber"), sortCode = code("sortCode");

  if (iban !== undefined && !isIban(iban)) f("BANK_DETAILS_INVALID", "That IBAN's check digits don't match; check it against the bill or the supplier's letter", `${field}.iban`);
  else if (iban !== undefined && iban.slice(0, 2) !== country) f("BANK_DETAILS_INVALID", `That IBAN is for an account in ${iban.slice(0, 2)}, not ${country}`, `${field}.iban`);
  if (bic !== undefined && !/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(bic)) f("BANK_DETAILS_INVALID", "A SWIFT code (BIC) is 8 or 11 letters and digits", `${field}.bic`);
  else if (bic !== undefined && bic.slice(4, 6) !== country) f("BANK_DETAILS_INVALID", `That SWIFT code is for a bank in ${bic.slice(4, 6)}, not ${country}`, `${field}.bic`);
  if (routingNumber !== undefined && !isRoutingNumber(routingNumber)) f("BANK_DETAILS_INVALID", "A routing number is nine digits, and these don't check out", `${field}.routingNumber`);
  if (sortCode !== undefined && !/^\d{6}$/.test(sortCode)) f("BANK_DETAILS_INVALID", "A sort code is six digits", `${field}.sortCode`);
  if (accountNumber !== undefined && !/^[A-Z0-9]{1,34}$/.test(accountNumber)) f("BANK_DETAILS_INVALID", "An account number is letters and digits, up to 34", `${field}.accountNumber`);

  // One way to name the account, and the one its country uses.
  if (iban !== undefined && (accountNumber !== undefined || routingNumber !== undefined || sortCode !== undefined)) {
    f("BANK_DETAILS_INVALID", "Give either an IBAN or the bank's code and account number, not both", `${field}.iban`);
  } else if (iban === undefined) {
    if (accountNumber === undefined) f("BANK_DETAILS_INVALID", "Give the account number, or the IBAN", `${field}.accountNumber`);
    if (country === "US") {
      if (routingNumber === undefined) f("BANK_DETAILS_INVALID", "A US account needs its bank's routing number", `${field}.routingNumber`);
      if (accountNumber !== undefined && !/^\d{4,17}$/.test(accountNumber)) f("BANK_DETAILS_INVALID", "A US account number is 4 to 17 digits", `${field}.accountNumber`);
    } else if (country === "GB") {
      if (sortCode === undefined) f("BANK_DETAILS_INVALID", "A UK account needs its sort code, or give its IBAN", `${field}.sortCode`);
      if (accountNumber !== undefined && !/^\d{8}$/.test(accountNumber)) f("BANK_DETAILS_INVALID", "A UK account number is 8 digits", `${field}.accountNumber`);
    } else if (bic === undefined) {
      f("BANK_DETAILS_INVALID", "Give the bank's SWIFT code (BIC) with the account number, or the IBAN", `${field}.bic`);
    }
    if (routingNumber !== undefined && country !== "US") f("BANK_DETAILS_INVALID", "Routing numbers are for US banks", `${field}.routingNumber`);
    if (sortCode !== undefined && country !== "GB") f("BANK_DETAILS_INVALID", "Sort codes are for UK banks", `${field}.sortCode`);
  }
  if (before.n > 0 || accountName === undefined) return undefined;
  const out: BankAccount = { accountName, country };
  if (typeof currency === "string") out.currency = currency;
  if (bankName !== undefined) out.bankName = bankName;
  if (iban !== undefined) out.iban = iban;
  if (bic !== undefined) out.bic = bic;
  if (accountNumber !== undefined) out.accountNumber = accountNumber;
  if (routingNumber !== undefined) out.routingNumber = routingNumber;
  if (sortCode !== undefined) out.sortCode = sortCode;
  if (accountType === "checking" || accountType === "savings") out.accountType = accountType;
  return out;
}

/** An IBAN: country, two check digits and up to 30 letters and digits, whose remainder mod 97 is 1 (ISO 13616). */
export function isIban(iban: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  let rem = 0;
  for (const ch of iban.slice(4) + iban.slice(0, 4)) {
    const digits = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of digits) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

/** A US routing number (ABA): nine digits whose weighted sum (3, 7, 1) is a multiple of ten. */
export function isRoutingNumber(r: string): boolean {
  if (!/^\d{9}$/.test(r)) return false;
  const d = [...r].map((c) => c.charCodeAt(0) - 48);
  return (3 * (d[0]! + d[3]! + d[6]!) + 7 * (d[1]! + d[4]! + d[7]!) + (d[2]! + d[5]! + d[8]!)) % 10 === 0;
}

/** An ISO timestamp as both stores keep it (milliseconds, UTC), or undefined if it isn't one. */
export function isoTimestamp(x: unknown): string | undefined {
  if (typeof x !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/.test(x)) return undefined;
  const t = Date.parse(x);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

const digitsOf = (x: string) => x.replace(/\D/g, "");

/** A reason as given, trimmed: "" when none is given, null when it isn't text both stores can keep (#99). */
function reasonText(given: unknown): string | null {
  if (given === undefined || given === null) return "";
  if (typeof given !== "string") return null;
  const t = given.trim();
  return t === "" || isStorableText(t, REASON_MAX) ? t : null;
}

// ---------------------------------------------------------------------------
// Deciding the commands (called by the command engine, steps 7 and 8)
// ---------------------------------------------------------------------------

export interface BankDetailsDecision {
  changes: SetupChange[];
  targetType: string;
  targetId: string;
  oldValue?: unknown;
  newValue?: unknown;
}

/**
 * Checks a bank-detail command against setup and works out the rows it
 * writes. `now` is the command's own clock, as an ISO timestamp: it dates the
 * request, the decision and the version. `auditOf` reads a target's audit
 * entries under the commit's locks: a request notes who put each number on
 * file from them. Without it (before the locks) nobody is noted, and the
 * request built is only checked, never written.
 */
export function decideBankDetails(
  s: LedgerSetup, c: BankDetailsCommand, actorId: Id, now: string, auditOf?: (targetType: string, targetId: Id) => readonly AuditEntry[],
): BankDetailsDecision | { errors: CommandError[] } {
  return c.type === "bankDetails.propose" ? propose(s, c, actorId, now, auditOf) : decideRequest(s, c, actorId, now);
}

function propose(
  s: LedgerSetup, c: Proposal, actorId: Id, now: string, auditOf?: (targetType: string, targetId: Id) => readonly AuditEntry[],
): BankDetailsDecision | { errors: CommandError[] } {
  const errors: CommandError[] = [];
  const fail = (code: CommandError["code"], message: string, field?: string) => errors.push({ code, message, field });
  const party = s.party(c.partyId);
  if (!party) return { errors: [{ code: "PARTY_UNKNOWN", message: "No such party", field: "partyId" }] };
  const id = rowId(c.requestId);
  if (!id) fail("BANK_REQUEST_INVALID", "A request's ID is a UUID", "requestId");
  else if (s.bankDetailsRequest(id)) fail("BANK_REQUEST_EXISTS", "A request with this ID exists", "requestId");
  const documentId = c.documentId === undefined ? undefined : rowId(c.documentId);
  if (c.documentId !== undefined && !documentId) fail("BANK_REQUEST_INVALID", "A document's ID is a UUID", "documentId");
  const reason = reasonText(c.reason);
  if (reason === null) fail("REASON_INVALID", `A reason is plain text on one line, up to ${REASON_MAX} characters`, "reason");
  const checked = checkPaymentDetails(c.details, (code) => s.currency(code) !== undefined);
  errors.push(...checked.errors);
  if (errors.length || !id || !checked.details || reason === null) return { errors };

  const hold = paymentHoldOf(s, party.id);
  if (hold) {
    return { errors: [{ code: "BANK_CHANGE_WAITING", field: "partyId",
      message: `${party.name} already has a change to its bank details waiting (request ${hold.requestId}); approve or reject it first` }] };
  }
  const current = bankDetailsAt(s, party.id);
  if (current && samePaymentDetails(current.details, checked.details)) {
    return { errors: [{ code: "BANK_DETAILS_UNCHANGED", message: `These are ${party.name}'s payment details already`, field: "details" }] };
  }
  const request: BankDetailsRequest = {
    id, partyId: party.id, details: checked.details, baseVersion: current?.version ?? 0,
    ...(reason ? { reason } : {}), ...(documentId ? { documentId } : {}),
    proposedBy: actorId, proposedAt: now, phonesOnFile: phonesOnFile(party, auditOf?.("party", party.id)), state: "waiting",
  };
  return {
    changes: [{ kind: "bankDetailsRequest", request }],
    targetType: "bankDetailsRequest", targetId: id,
    // The audit log keeps the details masked: the request holds them in full.
    newValue: {
      partyId: party.id, details: maskPaymentDetails(request.details), baseVersion: request.baseVersion,
      reason: request.reason, documentId: request.documentId, phonesOnFile: request.phonesOnFile, state: "waiting",
    },
  };
}

function decideRequest(s: LedgerSetup, c: Extract<BankDetailsCommand, { type: "bankDetails.decide" }>, actorId: Id, now: string): BankDetailsDecision | { errors: CommandError[] } {
  const r = s.bankDetailsRequest(rowId(c.requestId) ?? String(c.requestId));
  if (!r) return { errors: [{ code: "BANK_REQUEST_UNKNOWN", message: "No such bank-detail change request", field: "requestId" }] };
  if (r.state !== "waiting") return { errors: [{ code: "BANK_REQUEST_DECIDED", message: `This request was already ${r.state}`, field: "requestId" }] };
  const actor = s.principal(actorId);
  // A person decides a bank-detail change, never an AI agent or an app (AI-4).
  if (actor?.kind !== "person") return { errors: [{ code: "NOT_AUTHORIZED", message: "Only a person decides a change to bank details" }] };
  const party = s.party(r.partyId);
  if (!party) return { errors: [{ code: "PARTY_UNKNOWN", message: "The request's party no longer exists", field: "requestId" }] };
  const reason = reasonText(c.reason);
  if (reason === null) return { errors: [{ code: "REASON_INVALID", message: `A reason is plain text on one line, up to ${REASON_MAX} characters`, field: "reason" }] };

  if (c.decision === "reject") {
    if (!reason) return { errors: [{ code: "REASON_REQUIRED", message: "Say why the change is rejected; the reason is kept with the request", field: "reason" }] };
    const decided: BankDetailsRequest = { ...r, state: "rejected", decidedBy: actor.id, decidedAt: now, decisionReason: reason };
    return {
      changes: [{ kind: "bankDetailsRequest", request: decided }],
      targetType: "bankDetailsRequest", targetId: r.id,
      oldValue: { state: "waiting" }, newValue: { state: "rejected", partyId: r.partyId, reason },
    };
  }
  if (c.decision !== "approve") return { errors: [{ code: "BANK_REQUEST_INVALID", message: "The decision is approve or reject", field: "decision" }] };

  // Two people: whoever asked, or the person an asking agent belongs to, neither approves nor calls (CTL-7, AI-6).
  const proposer = s.principal(r.proposedBy);
  const asked = new Set([r.proposedBy, proposer?.ownerPrincipalId].filter((x): x is Id => x !== undefined));
  if (asked.has(actor.id)) {
    return { errors: [{ code: "SELF_APPROVAL", message: "Someone other than whoever asked for this change approves it" }] };
  }
  const cb = c.callBack;
  if (!cb) {
    return { errors: [{ code: "CALL_BACK_REQUIRED", field: "callBack",
      message: `Call ${party.name} back on a number it had on file before the change was asked, and record who called, when and which number` }] };
  }
  const caller = s.principal(cb.calledBy);
  if (caller?.kind !== "person") return { errors: [{ code: "CALL_BACK_INVALID", message: "The call-back is made by a person of this organization", field: "callBack.calledBy" }] };
  if (asked.has(caller.id)) {
    return { errors: [{ code: "SELF_APPROVAL", message: "Someone other than whoever asked for this change makes the call-back", field: "callBack.calledBy" }] };
  }
  const calledAt = isoTimestamp(cb.calledAt);
  if (!calledAt) return { errors: [{ code: "CALL_BACK_INVALID", message: "When the call was made is an ISO timestamp, such as 2026-12-04T15:30:00Z", field: "callBack.calledAt" }] };
  if (calledAt < r.proposedAt) {
    return { errors: [{ code: "CALL_BACK_INVALID", message: "That call was made before the change was asked; call again", field: "callBack.calledAt" }] };
  }
  if (calledAt > now) return { errors: [{ code: "CALL_BACK_INVALID", message: "That call is dated in the future", field: "callBack.calledAt" }] };
  const called = typeof cb.phone === "string" && digitsOf(cb.phone) !== "" ? r.phonesOnFile.find((p) => digitsOf(p.phone) === digitsOf(cb.phone)) : undefined;
  if (!called) {
    return { errors: [{ code: "CALL_BACK_NUMBER_NOT_ON_FILE", field: "callBack.phone",
      message: r.phonesOnFile.length
        ? `That number wasn't on file for ${party.name} when the change was asked; call one that was`
        : `${party.name} had no phone number on file when the change was asked: reject it, record a number on a contact, and ask again` }] };
  }
  // Someone else put the number on file: a call to a number you chose proves nothing (review of #129, S1).
  if (called.recordedBy === undefined) {
    return { errors: [{ code: "CALL_BACK_NUMBER_NOT_ON_FILE", field: "callBack.phone",
      message: `Nobody is on record as putting that number on file for ${party.name}: reject the change, have someone record the number on the contact, and ask again` }] };
  }
  if (called.recordedBy === actor.id || called.recordedBy === caller.id) {
    const who = called.recordedBy === actor.id ? "You" : caller.name;
    return { errors: [{ code: "SELF_APPROVAL", field: "callBack.phone",
      message: `${who} recorded that number for ${party.name}. Someone who didn't record it calls it and approves the change` }] };
  }
  let secondFactor: SecondFactor | undefined;
  if (c.secondFactor !== undefined) {
    const verifiedAt = isoTimestamp(c.secondFactor?.verifiedAt);
    if (!isRecord(c.secondFactor) || !isStorableText(c.secondFactor.method, METHOD_MAX) || !verifiedAt || verifiedAt > now) {
      return { errors: [{ code: "BANK_REQUEST_INVALID", message: `A second factor names its method, up to ${METHOD_MAX} characters, and when it was checked`, field: "secondFactor" }] };
    }
    secondFactor = { method: c.secondFactor.method.trim(), verifiedAt };
  }
  const current = bankDetailsAt(s, r.partyId);
  if ((current?.version ?? 0) !== r.baseVersion) {
    return { errors: [{ code: "BANK_DETAILS_STALE", message: `${party.name}'s payment details changed after this was asked; reject it and ask again`, field: "requestId" }] };
  }
  const callBack: CallBack = { calledBy: caller.id, calledAt, phone: called.phone, contactId: called.contactId };
  const decided: BankDetailsRequest = {
    ...r, state: "approved", decidedBy: actor.id, decidedAt: now, ...(reason ? { decisionReason: reason } : {}),
    callBack, ...(secondFactor ? { secondFactor } : {}),
  };
  const version: BankDetailsVersion = {
    partyId: r.partyId, version: r.baseVersion + 1, details: r.details, requestId: r.id,
    proposedBy: r.proposedBy, approvedBy: actor.id, effectiveFrom: now,
  };
  return {
    changes: [{ kind: "bankDetailsRequest", request: decided }, { kind: "bankDetailsVersion", version }],
    targetType: "bankDetailsRequest", targetId: r.id,
    oldValue: { state: "waiting", version: r.baseVersion },
    newValue: { state: "approved", partyId: r.partyId, version: version.version, callBack, secondFactor, reason: decided.decisionReason },
  };
}

/**
 * Why a store must refuse a bank-detail row, in the database's words: a
 * request starts waiting and is decided once, and what it asks never changes;
 * a version is the next of its party's, made by its own approved request.
 * The memory store refuses with this, as Postgres refuses the row (0057).
 * `staged` is what the same commit wrote before it, which it sees as written.
 */
export function bankDetailsChangeProblem(
  s: Pick<LedgerSetup, "bankDetails" | "bankDetailsRequest">, change: BankDetailsChange, staged: readonly SetupChange[] = [],
): string | undefined {
  const requestOf = (id: Id): BankDetailsRequest | undefined => {
    for (let i = staged.length - 1; i >= 0; i--) {
      const x = staged[i]!;
      if (x.kind === "bankDetailsRequest" && x.request.id === id) return x.request;
    }
    return s.bankDetailsRequest(id);
  };
  if (change.kind === "bankDetailsRequest") {
    const r = change.request;
    const old = requestOf(r.id);
    if (!old) return r.state === "waiting" ? undefined : "BANK_REQUEST_STATE: a bank-detail change request starts waiting";
    const asked = (x: BankDetailsRequest) => canonicalJson([x.partyId, x.details, x.baseVersion, x.reason, x.documentId, x.proposedBy, x.proposedAt, x.phonesOnFile]);
    if (old.state !== "waiting" || r.state === "waiting" || asked(old) !== asked(r)) {
      return "APPEND_ONLY: a bank-detail change request is decided once, and what it asks never changes";
    }
    return undefined;
  }
  const v = change.version;
  const r = requestOf(v.requestId);
  const last = Math.max(s.bankDetails(v.partyId).versions.at(-1)?.version ?? 0,
    ...staged.flatMap((x) => (x.kind === "bankDetailsVersion" && x.version.partyId === v.partyId ? [x.version.version] : [])));
  if (v.version !== last + 1) return "BANK_DETAILS_VERSION: a party's next version is one more than its last";
  if (!r || r.state !== "approved" || r.partyId !== v.partyId || r.decidedBy !== v.approvedBy || r.decidedAt !== v.effectiveFrom || r.baseVersion !== last) {
    return "BANK_DETAILS_VERSION: a version comes from its party's approved request, as approved";
  }
  return undefined;
}
