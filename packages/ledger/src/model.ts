// Domain types for the ledger kernel. Mirrors packages/db/migrations/0001.

import type { DefaultRecipients, PartyAddress, PartyContact, PartyDetailErrorCode } from "./party-contacts";

export type Id = string;
/** YYYY-MM-DD, compared as strings. */
export type IsoDate = string;

export type PrincipalKind = "person" | "app" | "api_client" | "rule" | "ai_agent" | "system_job";
export type AccountType = "asset" | "liability" | "equity" | "revenue" | "expense";
export type DimensionRule = "required" | "optional" | "not_allowed";
export type PeriodStatus = "not_yet_open" | "open" | "soft_closed" | "closed";
export type JournalType =
  | "standard" | "reversal" | "opening" | "revaluation" | "translation"
  | "elimination" | "allocation" | "migration" | "repair" | "restore_marker"
  /** A settlement's currency difference: lines with no transaction amount (worked example 3). */
  | "settlement";

export interface Organization {
  id: Id;
  name: string;
  reportingCurrency: string;
}

export interface Currency {
  code: string;
  minorScale: number;
}

export interface Principal {
  id: Id;
  kind: PrincipalKind;
  name: string;
  /** Required for AI agents (AI-6). */
  ownerPrincipalId?: Id | undefined;
  /** e.g. "soft_close" lets a person post into a soft-closed period. */
  roles: readonly string[];
}

export interface Entity {
  id: Id;
  code: string;
  name: string;
  kind: "legal" | "elimination";
  functionalCurrency: string;
  calendarId: Id;
  /** Where the engine posts conversion rounding (LED-9). */
  roundingAccountId: Id;
  /**
   * Where a settlement's realized currency difference posts (LED-9): an
   * income or expense account. Without one, the entity can't settle at a
   * currency difference.
   */
  realizedFxAccountId?: Id | undefined;
  /**
   * Where period-end revaluation posts its unrealized currency gains and
   * losses (LED-9): an income or expense account. Without one, the entity
   * can't revalue.
   */
  unrealizedFxAccountId?: Id | undefined;
}

export interface BookLayer {
  id: Id;
  code: string;
  kind: "base" | "adjustment" | "translation";
}

export interface Book {
  id: Id;
  code: string;
  layerIds: readonly Id[];
}

export interface Account {
  id: Id;
  code: string;
  name: string;
  type: AccountType;
  detailType?: string | undefined;
  parentId?: Id | undefined;
  controlSubledger?: string | undefined;
  fixedCurrency?: string | undefined;
  statistical: boolean;
  activeFrom: IsoDate;
  activeTo?: IsoDate | undefined;
  lockedFrom?: IsoDate | undefined;
  /** Entities allowed to post; undefined = every entity. */
  entityIds?: readonly Id[] | undefined;
  /** Keyed by dimension ID. A dimension not listed is optional (DIM-3). */
  dimensionRules: Readonly<Record<Id, DimensionRule>>;
  /**
   * Whether a foreign-currency balance on the account revalues at period
   * end (LED-9), when someone set it on purpose. Unset, the account's kind
   * decides (isMonetary): cash and bank, receivables, payables, loans and
   * notes, accrued liabilities, money in transit and refundable deposits are
   * monetary; fixed assets, inventory, prepaid expenses, deferred revenue,
   * intangibles, equity, advances and non-refundable deposits are not; an
   * account its kind doesn't decide isn't, and runs report its balances.
   */
  monetary?: boolean | undefined;
  /** New document lines on this account start from this tax code, when neither the item nor the party gives one (LED-16). */
  defaultTaxCode?: string | undefined;
  version: number;
}

export interface Dimension {
  id: Id;
  code: string;
  name: string;
  /** A balancing dimension sums to zero per value in every journal (ENT-4). */
  balancing: boolean;
  balancingFrom?: IsoDate | undefined;
  /** Where the engine posts the lines that balance a value. */
  dueFromAccountId?: Id | undefined;
  dueToAccountId?: Id | undefined;
}

export interface DimensionValue {
  id: Id;
  dimensionId: Id;
  code: string;
  name: string;
  activeFrom: IsoDate;
  activeTo?: IsoDate | undefined;
  acceptsPostings: boolean;
  version: number;
}

export type CalendarKind = "monthly" | "4-4-5" | "4-5-4" | "5-4-4" | "13x4";

export interface FiscalCalendar {
  id: Id;
  name: string;
  kind: CalendarKind;
  /** Monthly calendars: 1 = the fiscal year is the calendar year; 7 = it starts in July. */
  startMonth: number;
}

/** A week-based fiscal year: where it starts and whether it has 52 or 53 weeks. */
export interface WeekYear {
  fiscalYear: number;
  start: IsoDate;
  weeks: 52 | 53;
}

/** A request to reopen a closed period, waiting on the period's lock holder (CLS-2). */
export interface ReopenRequest {
  id: Id;
  entityId: Id;
  periodId: Id;
  module: string;
  layerId: Id;
  /** The status the period returns to. */
  status: "open" | "soft_closed";
  reason: string;
  requestedBy: Id;
  lockHolderId: Id;
  /**
   * The period's lock epoch when the request was made. The epoch rises on
   * every change of the period's status or lock holder, so a request decides
   * only the lock it was made against (CLS-2).
   */
  lockEpoch: number;
  state: "waiting" | "approved" | "rejected";
  decidedBy?: Id | undefined;
}

export interface FiscalPeriod {
  id: Id;
  calendarId: Id;
  fiscalYear: number;
  number: number;
  kind: "normal" | "adjustment";
  start: IsoDate;
  end: IsoDate;
}

/**
 * The subledger of what the business owes its employees for their expense
 * claims (DOC-15). The payables module owns it. An employee role posts to an
 * account of this subledger, and no customer or supplier role may.
 */
export const EMPLOYEE_CLAIMS_SUBLEDGER = "employee_claims";

/** A role a party plays, with what that role needs (DOC-1). */
export interface PartyRole {
  role: "customer" | "supplier" | "employee";
  /** Receivables, payables or employee claims (EMPLOYEE_CLAIMS_SUBLEDGER). */
  controlAccountId: Id;
  /**
   * An employee role only: the person who signs in as this employee. Nobody
   * posts or approves an entry on their own records (CTL-4): not a claim, its
   * correction or reversal, a payment of it, nor a release of that payment.
   * A login that person owns (an API client, an agent) counts as them.
   */
  principalId?: Id | undefined;
  /**
   * An employee role only: recorded on purpose when the employee has no login
   * of their own. An employee role says one or the other, a login or none,
   * before anything of theirs posts; until then it is unknown, and fails closed.
   * True or left out, so both stores read back the same role.
   */
  noSignIn?: true | undefined;
  /** Days until due. */
  termsDays: number;
  currency?: string | undefined;
  /** New lines for this role start from these (the design's "Party default"). */
  defaultAccountId?: Id | undefined;
  defaultTaxCode?: string | undefined;
  defaultDimensions?: Readonly<Record<Id, Id>> | undefined;
}

/**
 * One record per counterparty, however many roles it plays (DOC-1). Bank
 * details are not here: they change only by an approved command with a
 * payment hold (CTL-7), which arrives with payments.
 */
export interface Party {
  id: Id;
  name: string;
  roles: readonly PartyRole[];
  taxId?: string | undefined;
  email?: string | undefined;
  parentId?: Id | undefined;
  /** Contact people, addresses and who receives each document type (DOC-25). A party saved by a command always has all three. */
  contacts?: readonly PartyContact[] | undefined;
  addresses?: readonly PartyAddress[] | undefined;
  defaultRecipients?: DefaultRecipients | undefined;
  archived: boolean;
  version: number;
}

/** A price-list entry that also carries coding (DOC-19). */
export interface Item {
  id: Id;
  code: string;
  name: string;
  unit: string;
  /** Exact decimals in the item's currency, such as "125.00" or "0.125". */
  salePrice?: string | undefined;
  purchasePrice?: string | undefined;
  currency: string;
  incomeAccountId?: Id | undefined;
  expenseAccountId?: Id | undefined;
  salesTaxCode?: string | undefined;
  purchaseTaxCode?: string | undefined;
  /** Stored now; tracked quantities wait for inventory (CLS-17). */
  tracked: boolean;
  archived: boolean;
  version: number;
}

export interface Rate {
  from: string;
  to: string;
  date: IsoDate;
  type: "spot" | "daily" | "monthly_average" | "contract" | "manual";
  /** Exact decimal string, e.g. "0.8350". */
  rate: string;
  source: string;
}

export type MileageUnit = "mi" | "km";

/**
 * What one mile or kilometre driven for work is repaid at, for one entity, in
 * one currency, from a date (DOC-15). Kept per entity: each entity is a legal
 * entity in one country, and the allowance is set by that country's rules.
 * Nothing recorded is changed. A rate in force stays: a change is a new rate
 * from a later date. A rate not yet in force can be replaced or withdrawn: the
 * date's next revision, with a reason, and the highest revision stands.
 */
export interface MileageRate {
  entityId: Id;
  unit: MileageUnit;
  currency: string;
  /** Exact decimal amount per unit, such as "0.70". None: this revision withdraws the date's rate. */
  rate?: string | undefined;
  from: IsoDate;
  /** 1 for the first rate recorded for its date; each replacement or withdrawal is the next. */
  revision: number;
  /** Why a later revision replaced or withdrew the rate. */
  reason?: string | undefined;
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export interface DraftLine {
  accountId: Id;
  /** Transaction amount in minor units. Debit positive, credit negative. */
  amount: bigint;
  /** Defaults to the entity's functional currency. */
  currency?: string | undefined;
  /** Dimension ID → value ID. */
  dimensions?: Readonly<Record<Id, Id>> | undefined;
  partyId?: Id | undefined;
  taxCode?: string | undefined;
  quantity?: { value: bigint; scale: number; unit: string } | undefined;
  description?: string | undefined;
  /**
   * The transaction's own rate to functional currency, such as a payment
   * that records both amounts (LED-9). Otherwise the day's rate applies.
   */
  rate?: string | undefined;
  /**
   * Only opening, migration and reversal journals may state these, and
   * settlement journals on lines with no transaction amount.
   */
  functionalAmount?: bigint | undefined;
  reportingAmount?: bigint | undefined;
  /**
   * The subledger record this line belongs to, such as an invoice's open item.
   * Required on every line of a control account (invariant 10, CLS-11).
   */
  subledgerRecordId?: Id | undefined;
}

/**
 * An amount owed, opened by a document's approval. What is still owed is
 * worked out from the ledger lines that name the item (and, from slice 3,
 * settlements), so it can't drift from the control account (CLS-11).
 */
export interface OpenItem {
  id: Id;
  entityId: Id;
  partyId: Id;
  controlAccountId: Id;
  /** The subledger that owns the control account: receivables, payables, employee_claims... */
  subledger: string;
  currency: string;
  documentId?: Id | undefined;
  dueDate?: IsoDate | undefined;
  openedOn: IsoDate;
  /** What opened it: invoice, bill, receipt, payment, refund, discount, write_off, in_transit... */
  kind?: string | undefined;
  /** A reference the party knows it by, such as a check number. */
  reference?: string | undefined;
}

/** A document's state as the posting commit sees it (invariant 12). */
export interface DocumentState {
  id: Id;
  entityId: Id;
  status: string;
  version: number;
  number?: string | undefined;
  /** The journals of the document's current posting, reversed by unapprove or void. */
  journalIds: readonly Id[];
  /** How many posting events the document has had; part of its natural request key. */
  eventCount: number;
}

/** What a posting does to the document behind it, in the same commit. */
export interface DocumentEvent {
  documentId: Id;
  /** The commit refuses if the document is no longer in this state. */
  expect: { status: string; version: number; eventCount: number };
  status: string;
  /** Issue a number from this sequence if the document has none yet. */
  number?: { key: string; prefix: string } | undefined;
  /** Open items this posting opens. */
  openItems?: readonly OpenItem[] | undefined;
  /**
   * A new document version saved in the same commit, as when a posted
   * document is corrected. The payload belongs to the documents layer; the
   * store writes it as the version row, and the document moves to `number`.
   */
  version?: { number: number; payload: unknown } | undefined;
  /**
   * Which of the request's journals the document now stands on, reversed by a
   * later unapprove, void or correction. Defaults to all of them.
   */
  documentJournals?: readonly number[] | undefined;
  /**
   * The document stays on the journals it already stands on, as when a
   * correction changes only words and posts nothing. Wins over `documentJournals`.
   */
  keepJournals?: boolean | undefined;
  /**
   * New due dates for open items of this document, as when a correction
   * changes the due date. Each is kept as dated history beside the item:
   * the item's own row and every posted line stay as they are. Needs
   * `version`, which the history names.
   */
  dueDates?: readonly { itemId: Id; dueDate: IsoDate | undefined }[] | undefined;
}

/** One change of an open item's due date: what it became, and the document version and posting that changed it. */
export interface ItemDueDate {
  itemId: Id;
  dueDate?: IsoDate | undefined;
  documentVersion: number;
  postingId: Id;
  recordedAt: string;
}

export type SettlementType = "cash" | "credit_note" | "deposit" | "discount" | "write_off" | "netting";

/**
 * Pairs a debit open item with a credit open item of one party and moves an
 * amount off both. A plain settlement posts nothing: both items sit on one
 * control account. Settlements are never edited; a release is a second
 * record with the amounts negated.
 */
export interface SettlementDraft {
  id: Id;
  entityId: Id;
  type: SettlementType;
  debitItemId: Id;
  creditItemId: Id;
  /** In the items' currency, positive. Negative only on a release. */
  amount: bigint;
  /** The home-currency value moved off each item. */
  functionalAmount: bigint;
  date: IsoDate;
  releasesSettlementId?: Id | undefined;
  /** Index of the request's journal that posts this settlement's currency difference, if any. */
  differenceJournal?: number | undefined;
  /** Index of the request's journal that makes tax due on this payment, if any. */
  taxJournal?: number | undefined;
}

export interface Settlement extends Omit<SettlementDraft, "differenceJournal" | "taxJournal"> {
  postingId: Id;
  recordedAt: string;
  differenceJournalId?: Id | undefined;
  taxJournalId?: Id | undefined;
}

/** What is still open on an item, from its lines and its settlements. */
export interface ItemBalance {
  tx: bigint;
  functional: bigint;
}

// ---------------------------------------------------------------------------
// Tax (LED-15, LED-16; documents design, "Tax codes and returns")
// ---------------------------------------------------------------------------

/**
 * Taxable charges each component at the rate in force on the tax date.
 * Zero-rated and exempt post a base line that still counts in a return.
 * Out of scope posts a base line and reaches no return. Self-assessed: the
 * buyer owes the tax, as with use tax and reverse-charge VAT.
 */
export type TaxCodeKind = "taxable" | "zero_rated" | "exempt" | "out_of_scope" | "self_assessed";

/** One authority's tax inside a code. */
export interface TaxComponent {
  id: Id;
  name: string;
  /** The code of the authority that taxes (TaxAuthority), such as "TX" or "HMRC". */
  authority: string;
  /** Where the tax posts: tax payable, or tax recoverable on purchases. */
  accountId: Id;
  /** The share of purchase tax that can be recovered, "0" to "1". Defaults to "1". */
  recoverable?: string | undefined;
  /** Dated rates, oldest first, as fractions such as "0.0625". */
  rates: readonly { from: IsoDate; rate: string }[];
  /**
   * The return boxes its base and tax go to, and the box a base exempt from
   * its tax by a party's certificate goes to (DOC-22): none unless named, as
   * for exempt and zero-rated codes, since a taxable-sales box would be wrong.
   */
  boxes?: { base?: string | undefined; tax?: string | undefined; exempt?: string | undefined } | undefined;
  /**
   * Where this component's tax waits when its registration says tax falls
   * due on payment: approval posts it here and each settlement by money moves
   * its share to `accountId`. Left out, it waits in the registration's own
   * not-yet-due account. Whether tax falls due on payment is the
   * registration's to say, never the component's (LED-15).
   */
  notYetDueAccountId?: Id | undefined;
}

export interface TaxCode {
  code: string;
  name: string;
  kind: TaxCodeKind;
  components: readonly TaxComponent[];
  version: number;
}

export type TaxAuthorityLevel = "country" | "state" | "county" | "city" | "district";

/**
 * A government that taxes (documents design, "Tax codes"): a country, state,
 * county, city or district, with the authority above it and the currency its
 * tax is owed in. Components name it by its code. The authority above it
 * (`parent`) is the one whose registration files for it: a state's
 * registration covers its counties, cities and districts, unless the entity
 * holds a registration of their own.
 */
export interface TaxAuthority {
  code: string;
  name: string;
  /** Unknown only for an authority carried over from a component's name (migration 0060). */
  level?: TaxAuthorityLevel | undefined;
  /** The code of the authority above it. */
  parent?: string | undefined;
  /**
   * The currency its tax is owed in, fixed once set. Unknown only for an
   * authority carried over (migration 0060): its tax is in each registered
   * entity's own currency, as all tax was before.
   */
  currency?: string | undefined;
  version: number;
}

export type FilingFrequency = "monthly" | "quarterly" | "semiannual" | "annual";

/**
 * One entity's registration with one authority (documents design, "Tax
 * codes"): its number, the dates it is in force, how often it files, and
 * whether its tax falls due on the invoice or on payment. An entity holds at
 * most one registration with an authority on any day. A code charges only an
 * authority the entity is registered with on the tax date, unless it is
 * self-assessed (LED-15). A posted document keeps the treatment it used.
 */
export interface TaxRegistration {
  id: Id;
  entityId: Id;
  /** The authority's code. */
  authority: string;
  /** The number the authority gave, such as a VAT number or a sales tax permit. */
  number?: string | undefined;
  /** The first day it is in force. */
  validFrom: IsoDate;
  /** Its last day; none while it lasts. The day before `validFrom` withdraws it: it was never in force. */
  validTo?: IsoDate | undefined;
  /** How often it files. Unknown only for a registration carried over (migration 0060) until someone records it. */
  filingFrequency?: FilingFrequency | undefined;
  /** Whether its tax falls due on the invoice or on payment. Fixed: a change of basis is a new registration from that day. */
  dueOn: "invoice" | "payment";
  /** Due on payment: where its tax waits until it is paid, unless the component names its own. */
  notYetDueAccountId?: Id | undefined;
  version: number;
}

/**
 * A party's exemption from one authority's tax (DOC-22; documents design,
 * "Tax codes"): its certificate number and the days it is in force. On a sale
 * to the party on one of those days, that authority's components charge
 * nothing, and the base is reported to it as exempt. Outside them the party
 * is taxed like anyone else. One exemption of a party from an authority is
 * in force on any day. A posted document keeps the treatment it used.
 */
export interface TaxExemption {
  id: Id;
  partyId: Id;
  /** The authority's code. Only that authority's tax: one above or below it needs an exemption of its own. */
  authority: string;
  certificateNumber: string;
  /** The first day it is in force. */
  validFrom: IsoDate;
  /** The day it lapses; none while it lasts. The day before `validFrom` withdraws it: it was never in force. */
  validTo?: IsoDate | undefined;
  version: number;
}

/**
 * One row of the tax sub-ledger per document, code and component, written in
 * the same commit as the journal. Returns are built from these (LED-16).
 */
export interface TaxEntryDraft {
  id: Id;
  entityId: Id;
  documentId?: Id | undefined;
  taxCode: string;
  componentId?: Id | undefined;
  authority?: string | undefined;
  /** Sales tax charged, purchase tax recovered, or self-assessed output and input. */
  direction: "sales" | "purchase" | "self_assessed_output" | "self_assessed_input";
  kind: TaxCodeKind;
  /** The rate used, kept so a later rate change can't alter what posted. */
  rate?: string | undefined;
  currency: string;
  /** The base taxed, in the document's currency. Signed like the base lines. */
  base: bigint;
  /**
   * The base in the entity's own currency, which returns add up (LED-16).
   * The engine works it out when the entry is written: at the rate of the
   * entry's tax line, or of the first rated line in that currency among the
   * posting's journals (a replacement's own lines; reversal lines carry no
   * rate), or the day's rate. It converts the entry's whole base once, so it
   * can differ by rounding from the sum of the lines converted one by one.
   *
   * An entry that undoes earlier ones (`reverses`) gets the negation of what
   * those stored, read under the lock, so the two cancel exactly whatever
   * the rate is now. A caller states this field only when an entry it undoes
   * was stored before functional bases were (migration 0024) and so has none:
   * then the caller works out what that entry stood at and states its negation.
   */
  functionalBase?: bigint | undefined;
  /**
   * The stored entries this one undoes: one for a reversal of a tax line, or
   * every entry of a document's standing zero-rated or exempt group. The
   * engine checks they belong to the same entity, code and currency and that
   * their bases sum to the negation of this one.
   */
  reverses?: readonly Id[] | undefined;
  /** Tax posted to the tax account, in the document's currency, signed as posted. */
  tax: bigint;
  /** Tax that couldn't be recovered and joined the cost of the lines. */
  nonRecoverable?: bigint | undefined;
  taxDate: IsoDate;
  /** Tax posted to tax-not-yet-due: it joins a return only once a settlement makes it due. */
  notYetDue?: boolean | undefined;
  /** Index of the request's journal holding the tax line, and that line's number. */
  journal?: number | undefined;
  lineNo?: number | undefined;
  boxes?: { base?: string | undefined; tax?: string | undefined } | undefined;
  /**
   * The party's exemption that kept this component's tax off a sale (DOC-22):
   * the entry is exempt, carries no tax, and reports its base to the
   * component's authority as exempt.
   */
  exemptionId?: Id | undefined;
  /**
   * The entries that share one base (the components of one tax code on one
   * document posting, or one payment's share of tax due on payment) carry the
   * same group, so a return counts the base once per group. A group starting
   * "due:" is tax that fell due on payment, whose base the document's own
   * entries already report when a return holds both.
   */
  baseGroup?: string | undefined;
}

/** `functionalBase` is missing only on rows written before it was stored; a return then works it out. */
export interface TaxEntry extends Omit<TaxEntryDraft, "journal" | "reverses"> {
  postingId: Id;
  journalId?: Id | undefined;
}

/**
 * A tax return for one entity and one or more authorities over a period
 * (LED-16). Filing stores the figures as filed and locks its entries: an
 * entry belongs to one return, once, and a filed return never reopens.
 * Later changes join the next return as adjustments.
 */
export interface TaxReturn {
  id: Id;
  entityId: Id;
  /**
   * The registration it was filed for (LED-16): its entity's, covering its
   * authorities. Returns filed before registrations (migration 0060) name none.
   */
  registrationId?: Id | undefined;
  authorities: readonly string[];
  from: IsoDate;
  to: IsoDate;
  status: "filed" | "paid";
  /** Entries dated in the period, and earlier entries it takes as adjustments. */
  entryIds: readonly Id[];
  /**
   * Zero-rated and exempt entries it reported without locking them: they
   * name no authority and carry no tax. An entry is reported to an
   * authority once, so later returns for that authority leave it out.
   */
  reportedEntryIds?: readonly Id[] | undefined;
  /**
   * For a reported entry that some of the return's authorities had already
   * had: the authorities this return reports it to. An entry not listed
   * here is reported to every authority of the return.
   */
  reportedAuthorities?: Readonly<Record<Id, readonly string[]>> | undefined;
  /**
   * The figures as filed, in the entity's currency: tax owed less tax
   * recoverable, less any credit carried from earlier returns. Negative
   * means the authority owes the business: a receivable until its refund is
   * received or a later return carries it.
   */
  amountDue: bigint;
  /**
   * Earlier returns for the same authorities that were owed back and whose
   * credit this return carried (LED-16). A credit is carried once. Settling
   * this return settles them with it.
   */
  carriedReturnIds?: readonly Id[] | undefined;
  figures: Readonly<Record<string, string>>;
  filedBy: Id;
  filedOn: IsoDate;
  reference?: string | undefined;
  remittancePostingId?: Id | undefined;
}

/**
 * File a return, or record that it was settled, in a posting's commit. A
 * return is settled by its remittance, by the authority's refund when it was
 * owed back, or with nothing to pay when it came to nil. Settling it settles
 * every return whose credit it carried, directly or through another: the
 * request names them all (`carriedReturnIds`) so they are locked with it,
 * and the engine checks the list against what was filed.
 */
export type TaxReturnEvent =
  | {
    action: "file"; taxReturn: TaxReturn;
    /**
     * How many tax entries in the return's scope (`TaxEntryScope`: dated on
     * or before its end, for its authorities or for none, not waiting for a
     * payment) there were when it was prepared. Tax entries are only ever
     * added, so the same count means the same entries. The engine checks it
     * under the lock and refuses a return prepared from fewer
     * (TAX_RETURN_STALE): what is filed, or approved later, is what the
     * ledger gives at that moment (LED-16, AI-4).
     */
    taxEntryCount?: number | undefined;
  }
  | { action: "remit"; returnId: Id; entityId?: Id | undefined; carriedReturnIds?: readonly Id[] | undefined };

// ---------------------------------------------------------------------------
// Period-end revaluation (LED-9; SPEC_REVALUATION "Revaluation")
// ---------------------------------------------------------------------------

/** The period-end revaluation jobs. Open items reverse on the next period's first day; balances don't. */
export type RevaluationJob = "revaluation.open_items" | "revaluation.balances";

/** One balance a revaluation run read, as of its period end. */
export interface RevaluationPosition {
  /** The open item it revalues. */
  itemId?: Id | undefined;
  accountId: Id;
  partyId?: Id | undefined;
  /** The values its lines carry: each balancing dimension's, and any other value every line shares. */
  dimensions: Readonly<Record<Id, Id>>;
  currency: string;
  /** What is open as of the period end, in its own currency and in the entity's. */
  tx: bigint;
  functional: bigint;
  /** The run's part that posts it, from 1; 0 when the closing rate leaves nothing to post. */
  part: number;
}

/** What a run read and computed when it started (RevaluationEvent.start). */
export interface RevaluationStart {
  /** The entity's last journal sequence number when the run read the ledger. */
  readThrough: number;
  /** The closing rate used for each currency, to the entity's currency. */
  rates: Readonly<Record<string, Rate>>;
  positions: readonly RevaluationPosition[];
  /** How many postings the run splits into. */
  parts: number;
}

/**
 * A run of a revaluation job for one entity and period, written once by the
 * posting that starts it. The engine gives it the job's next run number for
 * the entity and period, under the entity's lock.
 */
export interface RevaluationRun extends RevaluationStart {
  id: Id;
  job: RevaluationJob;
  entityId: Id;
  periodId: Id;
  runNumber: number;
  /** The posting that started it, under its caller's request key. */
  postingId: Id;
  principalId: Id;
  startedAt: string;
}

/**
 * What a posting does for a revaluation run: start it, with what it read,
 * or post one of its parts. The engine rechecks both under the locks.
 */
export interface RevaluationEvent {
  job: RevaluationJob;
  entityId: Id;
  periodId: Id;
  runId: Id;
  start?: RevaluationStart | undefined;
  part?: number | undefined;
}

/** What a revaluation run's posting is checked against under the locks: the snapshot's view of the run's scope. */
export interface RevaluationScope {
  job: RevaluationJob;
  entityId: Id;
  periodId: Id;
  /** The period's last day: what the run reads is as of it. */
  asOf: IsoDate;
  /** The accounts the run reads, in ID order. */
  accountIds: readonly Id[];
  /** The run the commit posts for, whose positions the store loads. */
  runId: Id;
}

export interface DraftJournal {
  entityId: Id;
  /** Defaults to the organization's base layer. */
  layerId?: Id | undefined;
  effectiveDate: IsoDate;
  /** Needed only to post into an adjustment period. */
  periodId?: Id | undefined;
  type?: JournalType | undefined;
  description?: string | undefined;
  reversesJournalId?: Id | undefined;
  lines: readonly DraftLine[];
}

export interface PostingRequest {
  mode: "validate" | "propose" | "post";
  key: string;
  /**
   * "caller" keys are scoped to the principal; "natural" keys to the organization (LED-12).
   * "natural" is service-only: see `intentHash`.
   */
  keyScope?: "caller" | "natural" | undefined;
  principalId: Id;
  /** Post exactly a validated snapshot; refused as stale if it no longer matches. */
  token?: string | undefined;
  source: { type: string; id?: string | undefined; version?: number | undefined };
  module?: string | undefined;
  /**
   * Other close modules this posting touches, whose periods must be open
   * too: a netting posts to receivables and payables at once (CLS-1).
   */
  otherModules?: readonly string[] | undefined;
  journals: readonly DraftJournal[];
  /** Set by the engine for corrections: the reversal and replacement share it. */
  correctionId?: Id | undefined;
  /** The document this posting belongs to, moved in the same commit (invariant 12). */
  documentEvent?: DocumentEvent | undefined;
  /** Open items this posting opens, apart from a document event's. */
  openItems?: readonly OpenItem[] | undefined;
  /** Settlements and releases written in the same commit. */
  settlements?: readonly SettlementDraft[] | undefined;
  /** Tax sub-ledger rows written in the same commit (LED-16). */
  taxEntries?: readonly TaxEntryDraft[] | undefined;
  /** A tax return filed, or paid, in the same commit. */
  taxReturn?: TaxReturnEvent | undefined;
  /** A revaluation run started, or one of its parts posted, in the same commit (LED-9). */
  revaluation?: RevaluationEvent | undefined;
  /**
   * A hash of what the caller asked for, set by a service that builds the
   * posting from the ledger's state (LED-12). When present it is the request
   * hash: a retry with the same intent replays even though the state it
   * would be built from has moved, and the same key with another intent is
   * IDEMPOTENCY_CONFLICT.
   *
   * Service-only, like `response` and `keyScope: "natural"`: the engine
   * trusts all three. A caller who could set them could replay someone
   * else's posting, store an answer of their choosing, or take a key in the
   * organization-wide scope. Any API boundary that accepts a PostingRequest
   * from outside must strip or reject them (docs/service-only-fields.md).
   */
  intentHash?: string | undefined;
  /**
   * What the service answered, kept with the posting so a replay answers
   * exactly the same. Service-only: see `intentHash`.
   */
  response?: PostingResponse | undefined;
  /**
   * A person's posting under a key that an AI agent's proposal is waiting on
   * for something else returns that proposal to the agent, in the same
   * commit, and goes ahead: the person wins, and the agent proposes again on
   * what the person left. Without it the key is taken (IDEMPOTENCY_CONFLICT).
   * Never applies to a person's proposal or to a posting by an agent. The
   * return is logged in the organization's audit chain (`proposal.return`).
   * The document service sets it on approve, unapprove, void and corrections.
   * Service-only: see `intentHash`.
   */
  returnAgentProposal?: boolean | undefined;
}

/** A service's answer to a posting, stored with it for replays. */
export interface PostingResponse {
  itemIds?: readonly Id[] | undefined;
  settlementIds?: readonly Id[] | undefined;
  /** The revaluation run a posting started. */
  runId?: Id | undefined;
}

// ---------------------------------------------------------------------------
// Snapshot: exactly what will post (steps 3 and 4), before IDs and hashes.
// ---------------------------------------------------------------------------

export interface SnapshotLine {
  lineNo: number;
  accountId: Id;
  dimensionSetId: string;
  dimensions: Readonly<Record<Id, Id>>;
  partyId?: Id | undefined;
  txCurrency: string;
  txScale: number;
  txAmount: bigint;
  functionalRate?: Rate | undefined;
  functionalScale: number;
  functionalAmount: bigint;
  reportingRate?: Rate | undefined;
  reportingScale: number;
  reportingAmount: bigint;
  taxCode: string;
  quantity?: bigint | undefined;
  quantityScale?: number | undefined;
  unit?: string | undefined;
  description?: string | undefined;
  engineLine?: "rounding" | "balancing" | undefined;
  subledgerKind?: string | undefined;
  subledgerRecordId?: Id | undefined;
}

export interface SnapshotJournal {
  entityId: Id;
  layerId: Id;
  effectiveDate: IsoDate;
  periodId: Id;
  type: JournalType;
  module: string;
  functionalCurrency: string;
  reportingCurrency: string;
  reversesJournalId?: Id | undefined;
  description?: string | undefined;
  lines: SnapshotLine[];
}

export interface Snapshot {
  source: PostingRequest["source"];
  module: string;
  /** Other modules whose periods the posting needs open (PostingRequest.otherModules). */
  otherModules?: readonly string[] | undefined;
  correctionId?: Id | undefined;
  journals: SnapshotJournal[];
  /** Versions of setup rows the snapshot relied on, rechecked at commit. */
  setupVersions: Record<string, number>;
  /** A revaluation run's scope, which the commit reads under its locks (PostingRequest.revaluation). */
  revaluation?: RevaluationScope | undefined;
}

// ---------------------------------------------------------------------------
// Posted rows
// ---------------------------------------------------------------------------

export interface PostedLine extends Omit<SnapshotLine, "description"> {
  id: Id;
  descriptionDigest?: string | undefined;
}

export interface PostedJournal {
  id: Id;
  postingId: Id;
  entityId: Id;
  layerId: Id;
  sequenceNo: number;
  effectiveDate: IsoDate;
  periodId: Id;
  recordedAt: string;
  type: JournalType;
  module: string;
  source: PostingRequest["source"];
  postingGroupId?: Id | undefined;
  reversesJournalId?: Id | undefined;
  correctionId?: Id | undefined;
  postedBy: Id;
  approvedBy: readonly Id[];
  functionalCurrency: string;
  reportingCurrency: string;
  descriptionDigest?: string | undefined;
  hashVersion: 1;
  prevHash: string;
  hash: string;
  lines: readonly PostedLine[];
}

export interface PostingRecord {
  id: Id;
  keyScope: string;
  key: string;
  requestHash: string;
  principalId: Id;
  journalIds: readonly Id[];
  committedAt: string;
  /** The service's answer, when the request carried one. */
  response?: PostingResponse | undefined;
}

export interface Proposal {
  id: Id;
  keyScope: string;
  key: string;
  requestHash: string;
  request: PostingRequest;
  snapshotHash: string;
  proposedBy: Id;
  status: "waiting" | "posted" | "returned" | "rejected";
  approvedBy: Id[];
}

// ---------------------------------------------------------------------------
// Results and errors
// ---------------------------------------------------------------------------

export type ErrorCode =
  | "PRINCIPAL_UNKNOWN" | "IDEMPOTENCY_CONFLICT" | "SNAPSHOT_STALE"
  | "ENTITY_UNKNOWN" | "LAYER_UNKNOWN" | "JOURNAL_EMPTY"
  | "PERIOD_NOT_FOUND" | "PERIOD_CLOSED" | "PERIOD_NOT_OPEN" | "PERIOD_SOFT_CLOSED"
  | "ACCOUNT_UNKNOWN" | "ACCOUNT_INACTIVE" | "ACCOUNT_IS_PARENT" | "ACCOUNT_LOCKED"
  | "ACCOUNT_NOT_ALLOWED_FOR_ENTITY" | "CONTROL_ACCOUNT"
  | "CURRENCY_UNKNOWN" | "CURRENCY_NOT_ALLOWED" | "RATE_MISSING" | "RATE_INVALID"
  | "DIMENSION_UNKNOWN" | "DIMENSION_VALUE_UNKNOWN" | "DIMENSION_VALUE_INACTIVE"
  | "DIMENSION_REQUIRED" | "DIMENSION_NOT_ALLOWED" | "BALANCING_ACCOUNTS_MISSING"
  | "TAX_CODE_UNKNOWN" | "STATISTICAL_NEEDS_QUANTITY" | "STATISTICAL_HAS_AMOUNT"
  | "AMOUNT_TOO_LARGE" | "BALANCE_TOO_LARGE" | "QUANTITY_INVALID" | "SOURCE_INVALID" | "DATE_INVALID"
  | "STATED_AMOUNT_NOT_ALLOWED" | "UNBALANCED_FUNCTIONAL" | "UNBALANCED_REPORTING"
  | "UNBALANCED_TRANSACTION" | "UNBALANCED_DIMENSION" | "ROUNDING_WITH_BALANCING_DIMENSION"
  | "JOURNAL_UNKNOWN" | "JOURNAL_ALREADY_REVERSED" | "REVERSAL_MISMATCH" | "JOURNAL_TYPE_NOT_ALLOWED" | "STATED_AMOUNT_MISMATCH"
  | "NOT_AUTHORIZED" | "APPROVER_NOT_PERSON" | "AI_PROPOSE_ONLY" | "SELF_APPROVAL" | "PROPOSAL_NOT_WAITING"
  | "SUBLEDGER_RECORD_MISSING" | "SUBLEDGER_RECORD_UNEXPECTED" | "SUBLEDGER_MISMATCH" | "DOCUMENT_STALE"
  | "SETTLEMENT_INVALID" | "SETTLEMENT_EXCEEDS_OPEN" | "SETTLEMENT_UNBALANCED" | "SETTLEMENT_RELEASE_INVALID" | "TAX_ENTRY_MISMATCH" | "SETTLEMENT_VALUE_MISMATCH" | "SETTLEMENT_DIFFERENCE_INVALID"
  | "TAX_ENTRY_FILED" | "TAX_ENTRY_REPORTED" | "TAX_ENTRY_UNKNOWN" | "TAX_RETURN_INVALID" | "TAX_RETURN_STALE" | "OPEN_ITEM_PAST_ZERO" | "DUPLICATE_RECORD"
  | "JOURNAL_OWNED_BY_SETTLEMENT" | "REALIZED_FX_ACCOUNT_MISSING" | "EMPLOYEE_SIGN_IN_UNKNOWN" | "TAX_NOT_REGISTERED"
  | "REVALUATION_ACCOUNT_MISSING" | "REVALUATION_ACCOUNT_INVALID" | "REVALUATION_INVALID" | "REVALUATION_STALE"
  | "REVALUATION_SUPERSEDED" | "REVALUATION_OVERLAP" | "REVALUATION_POSITION_SPLIT" | "REVALUATION_OUT_OF_ORDER";

export interface LedgerError {
  code: ErrorCode;
  message: string;
  journal?: number | undefined;
  line?: number | undefined;
  field?: string | undefined;
}

export type PostingResult =
  | { status: "valid"; snapshot: Snapshot; token: string }
  | { status: "proposed"; proposalId: Id; token: string; replay: boolean }
  | { status: "posted"; postingId: Id; journalIds: readonly Id[]; token: string; replay: boolean; number?: string | undefined; response?: PostingResponse | undefined }
  | { status: "refused"; errors: LedgerError[] };

// ---------------------------------------------------------------------------
// Setup commands (CTL-6): every write that isn't a journal takes steps 1, 6,
// 7 and 8 of the same path and leaves a hash-chained audit entry.
// ---------------------------------------------------------------------------

export type AccountChanges = Partial<Pick<Account,
  "name" | "parentId" | "lockedFrom" | "activeTo" | "fixedCurrency" | "entityIds" | "dimensionRules" | "detailType" | "monetary" | "defaultTaxCode">>;

export type SetupCommand =
  | { type: "account.create"; account: Omit<Account, "version"> }
  | { type: "account.update"; accountId: Id; changes: AccountChanges }
  /** A dated code change. The old code stays reserved as an alias for good (LED-13). */
  | { type: "account.changeCode"; accountId: Id; code: string; effectiveDate: IsoDate }
  | { type: "dimension.create"; dimension: Dimension }
  | { type: "dimensionValue.create"; value: Omit<DimensionValue, "version"> }
  | { type: "dimensionValue.update"; valueId: Id; changes: Partial<Pick<DimensionValue, "name" | "activeTo" | "acceptsPostings">> }
  /**
   * Closing records a lock holder: the closer, or the person named (such as
   * the client's accountant). Only the lock holder can reopen a closed period.
   */
  | { type: "period.setStatus"; entityId: Id; periodId: Id; module: string; layerId?: Id | undefined; status: PeriodStatus; lockHolderId?: Id | undefined }
  /** Anyone else asks the lock holder to reopen (CLS-2). */
  | { type: "period.requestReopen"; requestId: Id; entityId: Id; periodId: Id; module: string; layerId?: Id | undefined; status: "open" | "soft_closed"; reason: string }
  | { type: "period.decideReopen"; requestId: Id; decision: "approve" | "reject" }
  /**
   * An admin gives a closed period's lock to someone else, for when its
   * holder has left or can't act (CLS-2). It changes the holder only: the
   * period stays closed. It starts a new lock epoch, so reopen requests made
   * against the old holder go stale. The reason is kept in the audit entry.
   */
  | { type: "period.reassignLock"; entityId: Id; periodId: Id; module: string; layerId?: Id | undefined; lockHolderId: Id; reason: string }
  | { type: "rate.add"; rate: Rate }
  | {
    type: "taxCode.create"; code: string; name: string;
    /** Defaults to out of scope, with no components. */
    kind?: TaxCodeKind | undefined;
    components?: readonly TaxComponent[] | undefined;
  }
  /** Rates are dated and never edited: a change adds a rate from a later date (LED-15). */
  | { type: "taxCode.addRate"; code: string; componentId: Id; from: IsoDate; rate: string }
  /** A government that taxes (LED-15). Its level and currency are required here. */
  | { type: "taxAuthority.create"; authority: Omit<TaxAuthority, "version"> }
  /**
   * Its name, level or parent; and its currency, only while it has none (an
   * authority carried over from before authorities were records). A parent
   * left undefined or null is removed.
   */
  | {
    type: "taxAuthority.update"; code: string;
    changes: { name?: string | undefined; level?: TaxAuthorityLevel | undefined; parent?: string | null | undefined; currency?: string | undefined };
  }
  /** A party's exemption from an authority's tax, with its certificate (DOC-22). */
  | { type: "taxExemption.create"; exemption: Omit<TaxExemption, "version"> }
  /**
   * Its certificate number or dates, as when a certificate is renewed or found
   * not to hold. Its party and authority are fixed. A `validTo` left undefined
   * or null means it lasts. Posted documents keep the treatment they used.
   */
  | { type: "taxExemption.update"; exemptionId: Id; changes: { certificateNumber?: string | undefined; validFrom?: IsoDate | undefined; validTo?: IsoDate | null | undefined } }
  /** An entity's registration with an authority (LED-15). Its filing frequency is required here. */
  | { type: "taxRegistration.create"; registration: Omit<TaxRegistration, "version"> }
  /**
   * Its number, dates, filing frequency or not-yet-due account. Its entity,
   * authority and basis (due on the invoice or on payment) are fixed: end it
   * and register again from the day the basis changes. A `validTo` left
   * undefined or null means it lasts.
   */
  | {
    type: "taxRegistration.update"; registrationId: Id;
    changes: {
      number?: string | null | undefined; validFrom?: IsoDate | undefined; validTo?: IsoDate | null | undefined;
      filingFrequency?: FilingFrequency | undefined; notYetDueAccountId?: Id | null | undefined;
    };
  }
  /**
   * An entity's mileage rate from a date (DOC-15). It is dated after every rate
   * of its unit and currency in force on the day it is added. On the date of
   * one not yet in force, it replaces that rate, and says why.
   */
  | { type: "mileageRate.add"; rate: { entityId: Id; unit: MileageUnit; currency: string; rate: string; from: IsoDate }; reason?: string | undefined }
  /** Withdraws a mileage rate not yet in force, such as one with a mistyped date, and says why. */
  | { type: "mileageRate.withdraw"; entityId: Id; unit: MileageUnit; currency: string; from: IsoDate; reason: string }
  /** Monthly calendars in M1; 4-4-5 and 13-period calendars come later. */
  /** Monthly calendars take fiscalYears; week-based calendars take weekYears. */
  | { type: "calendar.create"; calendar: FiscalCalendar; fiscalYears?: readonly number[] | undefined; weekYears?: readonly WeekYear[] | undefined }
  /** Week-based years default to starting the day after the last year ends, with 52 weeks. */
  | { type: "calendar.addYear"; calendarId: Id; fiscalYear: number; start?: IsoDate | undefined; weeks?: 52 | 53 | undefined }
  | { type: "entity.create"; entity: Entity }
  | { type: "entity.update"; entityId: Id; changes: Partial<Pick<Entity, "name" | "roundingAccountId" | "realizedFxAccountId" | "unrealizedFxAccountId">> }
  | { type: "layer.create"; layer: BookLayer }
  | { type: "book.create"; book: Book }
  | { type: "principal.create"; principal: Principal }
  | { type: "principal.setRoles"; principalId: Id; roles: readonly string[] }
  | { type: "party.create"; party: Omit<Party, "version" | "archived"> }
  /**
   * `expectedVersion` is the party version the editor started from. It is
   * required when contacts, addresses or default recipients change, because
   * each is replaced as a whole list: a stale change is refused
   * (VERSION_STALE) instead of dropping someone else's edit.
   */
  | { type: "party.update"; partyId: Id; expectedVersion?: number | undefined; changes: Partial<Pick<Party, "name" | "roles" | "taxId" | "email" | "parentId" | "archived" | "contacts" | "addresses" | "defaultRecipients">> }
  /**
   * Records whether an employee signs in (CTL-4, DOC-15): as a person of this
   * organization (`principalId`), not at all (`noSignIn: true`), or neither,
   * which clears it and holds back the employee's claims until it is recorded
   * again. Needs manage_access alone, so party setup and sign-in recording
   * can sit with different people; never done by the person named before or
   * after, nor by a login they own.
   */
  | { type: "party.setSignIn"; partyId: Id; principalId?: Id | undefined; noSignIn?: true | undefined; expectedVersion?: number | undefined }
  | { type: "item.create"; item: Omit<Item, "version" | "archived"> }
  | { type: "item.update"; itemId: Id; changes: Partial<Omit<Item, "id" | "version">> };

export interface CommandRequest {
  key: string;
  keyScope?: "caller" | "natural" | undefined;
  principalId: Id;
  command: SetupCommand;
}

/** The rows a command writes, applied by the store inside the commit. */
export type SetupChange =
  | { kind: "account"; account: Account }
  | { kind: "accountCode"; code: string; accountId: Id; validFrom: IsoDate; validTo?: IsoDate | undefined }
  | { kind: "dimension"; dimension: Dimension }
  | { kind: "dimensionValue"; value: DimensionValue }
  | { kind: "periodStatus"; entityId: Id; periodId: Id; module: string; layerId: Id; status: PeriodStatus; lockHolderId?: Id | undefined; lockEpoch: number }
  | { kind: "reopenRequest"; request: ReopenRequest }
  | { kind: "rate"; rate: Rate }
  | { kind: "mileageRate"; rate: MileageRate }
  | { kind: "taxCode"; code: string; name: string; taxCode?: TaxCode | undefined }
  | { kind: "taxAuthority"; authority: TaxAuthority }
  | { kind: "taxRegistration"; registration: TaxRegistration }
  | { kind: "taxExemption"; exemption: TaxExemption }
  | { kind: "calendar"; calendar: FiscalCalendar }
  | { kind: "period"; period: FiscalPeriod }
  | { kind: "entity"; entity: Entity }
  /** entity.update: an existing entity's name and engine accounts, nothing else. */
  | { kind: "entitySettings"; entityId: Id; name: string; roundingAccountId: Id; realizedFxAccountId?: Id | undefined; unrealizedFxAccountId?: Id | undefined }
  | { kind: "layer"; layer: BookLayer }
  | { kind: "book"; book: Book }
  | { kind: "principal"; principal: Principal }
  | { kind: "party"; party: Party }
  | { kind: "item"; item: Item };

export interface AuditEntry {
  id: Id;
  /** The entity's chain for entity settings and period status; undefined = the organization's chain. */
  scopeEntityId?: Id | undefined;
  sequenceNo: number;
  principalId: Id;
  /** The setup command, or "proposal.return": a person's posting returned an AI agent's proposal (see `returnAgentProposal`). */
  command: SetupCommand["type"] | "proposal.return";
  targetType: string;
  targetId: string;
  oldValue?: unknown;
  newValue?: unknown;
  recordedAt: string;
  keyScope: string;
  key: string;
  requestHash: string;
  hashVersion: 1;
  prevHash: string;
  hash: string;
}

export type CommandErrorCode =
  | "PRINCIPAL_UNKNOWN" | "IDEMPOTENCY_CONFLICT" | "NOT_AUTHORIZED" | "AI_PROPOSE_ONLY"
  | "CODE_IN_USE" | "ACCOUNT_UNKNOWN" | "ACCOUNT_EXISTS" | "ACCOUNT_INVALID" | "PARENT_UNKNOWN" | "PARENT_CYCLE"
  | "CURRENCY_UNKNOWN" | "DIMENSION_UNKNOWN" | "DIMENSION_EXISTS" | "DIMENSION_VALUE_UNKNOWN"
  | "DIMENSION_VALUE_EXISTS" | "BALANCING_ACCOUNTS_MISSING" | "ENTITY_UNKNOWN" | "LAYER_UNKNOWN"
  | "PERIOD_NOT_FOUND" | "GL_CLOSES_LAST" | "MODULE_UNDER_CLOSED_GL" | "RATE_EXISTS" | "RATE_INVALID" | "TAX_CODE_UNKNOWN" | "TAX_COMPONENT_UNKNOWN" | "TAX_RATE_DATE" | "TAX_RATE_INVALID" | "TAX_CODE_INVALID"
  | "TAX_CODE_EXISTS" | "CALENDAR_EXISTS" | "CALENDAR_UNKNOWN" | "PERIODS_EXIST" | "ENTITY_EXISTS"
  | "TAX_AUTHORITY_UNKNOWN" | "TAX_AUTHORITY_EXISTS" | "TAX_AUTHORITY_INVALID"
  | "TAX_REGISTRATION_UNKNOWN" | "TAX_REGISTRATION_EXISTS" | "TAX_REGISTRATION_INVALID" | "TAX_REGISTRATION_OVERLAP"
  | "TAX_EXEMPTION_UNKNOWN" | "TAX_EXEMPTION_EXISTS" | "TAX_EXEMPTION_INVALID" | "TAX_EXEMPTION_OVERLAP"
  | "LAYER_EXISTS" | "LAYER_KIND_UNSUPPORTED" | "BOOK_EXISTS" | "PRINCIPAL_EXISTS" | "PRINCIPAL_UNKNOWN_OWNER" | "LAST_ADMIN"
  | "LOCK_HOLDER_APPROVAL_REQUIRED" | "NOT_LOCK_HOLDER" | "REOPEN_REQUEST_STALE" | "PERIOD_NOT_CLOSED" | "REOPEN_REQUEST_EXISTS"
  | "REOPEN_REQUEST_UNKNOWN" | "REOPEN_NOT_WAITING" | "SELF_APPROVAL" | "CALENDAR_INVALID"
  | "REASON_REQUIRED" | "REASON_INVALID" | "LOCK_HOLDER_UNCHANGED" | "LOCK_HOLDER_NOT_PERSON" | "MILEAGE_RATE_INVALID" | "MILEAGE_RATE_DATE" | "MILEAGE_RATE_UNKNOWN" | "MILEAGE_RATE_IN_FORCE"
  | "SIGN_IN_UNCHANGED"
  | "PARTY_EXISTS" | "PARTY_UNKNOWN" | "PARTY_INVALID" | "ITEM_EXISTS" | "ITEM_UNKNOWN" | "ITEM_INVALID"
  | "ID_IN_USE" | "VERSION_STALE" | "VERSION_REQUIRED" | "ENTITY_FIELD_FIXED" | "ENTITY_INVALID" | PartyDetailErrorCode;

export interface CommandError {
  code: CommandErrorCode;
  message: string;
  field?: string | undefined;
}

export type CommandResult =
  | { status: "done"; auditId: Id; replay: boolean }
  | { status: "refused"; errors: CommandError[] };
