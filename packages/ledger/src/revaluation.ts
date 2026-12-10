// Period-end revaluation of foreign-currency balances (LED-9): the rules the
// engine and the revaluation service share. Spec: "Revaluation" in the
// engine design (SPEC_REVALUATION.md).
//
// The open-items job reads every foreign-currency open item on a monetary
// control account as of the period end (its positions), revalues each at the
// closing rate against the entity's unrealized currency account, and undoes
// that on the first day of the next period, so items keep their own rate and
// a later settlement's realized difference is the payment rate against it.
//
// The balances job reads every other monetary account's foreign-currency
// balance (bank accounts, loans) and moves it to its closing-rate value, with
// no reversal: receipts and payments at different rates leave a residue that
// only this clears. Tax accounts are left out (see revaluationAccounts).
//
// The engine assigns each run the job's next number for the entity and
// period. Each part is one posting under the natural key job, entity,
// period, run and part. Under the commit's locks the engine reads the
// positions again and refuses a run whose reading has changed, a run a later
// run has replaced, and a part that posts anything but what the run computed.
// A run's start reverses everything earlier runs of the period left
// standing when it commits, in the same commit; the engine works that out,
// and builds the start again if another run changes it first (#124).
// Nothing else reverses a revaluation journal.
//
// The run reads the base book layer only, and reports what it leaves alone:
// balances in other layers, on accounts nobody has classified, and items
// whose lines don't agree on a value the revaluation needs.
//
// Not built yet (review of #103):
// - A run made stale after it finished (a posting dated on or before its
//   period end lands later) isn't flagged. The spec's blocking close
//   exception, until the run is repeated, arrives with the close machinery.
// - The read sums the run's accounts' history up to the period end, under
//   the entity's lock at the start and at each part. Narrowing it to items
//   open now or touched since needs a stored item balance or closing date.

import { canonicalJson } from "./canonical";
import type {
  Account, DraftJournal, DraftLine, Entity, FiscalPeriod, Id, IsoDate, JournalType, LedgerError, PostingRequest, Principal, Rate,
  RevaluationEvent, RevaluationJob, RevaluationPosition, RevaluationRun, RevaluationScope, RevaluationStart, Snapshot, SnapshotJournal,
} from "./model";
import { convert } from "./money";
import type { CommitTx, LedgerSetup, RevaluationRead } from "./store";

/** Who may run revaluation and post or reverse its journals. Never an AI agent. */
export const REVALUATION_ROLES: readonly string[] = ["close_periods", "admin"];
export const REVALUATION_JOBS: readonly RevaluationJob[] = ["revaluation.open_items", "revaluation.balances"];
/** Control accounts that hold advances and non-refundable deposits: not monetary (LED-9). */
export const NON_MONETARY_SUBLEDGERS: readonly string[] = ["customer_deposits", "supplier_advances"];
/** Control accounts whose items are monetary: receivables, payables, claims, refundable deposits; and money in transit (any `*_in_transit`). */
export const MONETARY_SUBLEDGERS: readonly string[] = ["receivables", "payables", "employee_claims", "customer_deposits_refundable"];
/** Detail types of cash and bank accounts (in detailKind's form): monetary, and banking's own. */
export const BANK_DETAIL_TYPES: readonly string[] = [
  "bank", "bank_account", "checking", "chequing", "current_account", "savings", "money_market", "cash", "cash_on_hand", "petty_cash",
  "cash_equivalents", "credit_card", "line_of_credit", "overdraft", "trust_account",
];
/**
 * Other detail types whose balances are monetary: amounts to be received or
 * paid in a fixed number of currency units (IAS 21.8 and 21.16; ASC 830):
 * receivables, payables, loans and notes, accrued liabilities, money in
 * transit, refundable deposits.
 */
export const MONETARY_DETAIL_TYPES: readonly string[] = [
  ...BANK_DETAIL_TYPES,
  "accounts_receivable", "other_receivable", "other_receivables", "notes_receivable", "note_receivable", "loan_receivable", "loans_receivable", "interest_receivable",
  "accounts_payable", "other_payable", "other_payables", "notes_payable", "note_payable", "loan", "loans", "loan_payable", "loans_payable", "long_term_debt",
  "bonds_payable", "lease_liability", "accrued_liability", "accrued_liabilities", "accrued_expenses", "accrued_interest", "interest_payable", "payroll_liabilities",
  "dividends_payable", "in_transit", "payments_in_transit", "receipts_in_transit", "refundable_deposit", "refundable_deposits",
];
/**
 * Detail types whose balances are not monetary: carried at the historical
 * rate (IAS 21.23(b); ASC 830): fixed assets and their depreciation,
 * inventory, prepaid expenses, deferred revenue, intangibles, advances and
 * non-refundable deposits.
 */
export const NON_MONETARY_DETAIL_TYPES: readonly string[] = [
  "fixed_asset", "fixed_assets", "property_plant_equipment", "equipment", "machinery", "vehicles", "buildings", "land", "furniture_fixtures",
  "leasehold_improvements", "accumulated_depreciation", "inventory", "inventories", "stock", "prepaid", "prepaid_expense", "prepaid_expenses", "prepayment",
  "prepayments", "deferred_revenue", "unearned_revenue", "contract_liability", "intangible", "intangibles", "intangible_asset", "intangible_assets", "goodwill",
  "accumulated_amortization", "right_of_use_asset", "advance", "advances", "supplier_advance", "supplier_advances", "customer_deposit", "customer_deposits",
  "non_refundable_deposit", "non_refundable_deposits",
];
/** Rate types that are closing rates, in the order preferred when several share the latest day. */
export const CLOSING_RATE_TYPES: readonly Rate["type"][] = ["manual", "spot", "daily"];
/** The most positions one part posts: two lines each in its journal, and two in its day-one journal. */
export const MAX_PART_POSITIONS = 250;

type Kind = Pick<Account, "monetary" | "controlSubledger" | "detailType" | "type" | "statistical">;

/** A detail type in the form the lists use: lower case, words joined by underscores ("Fixed Asset" is "fixed_asset"). */
export function detailKind(detailType: string | undefined): string | undefined {
  const k = detailType?.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return k ? k : undefined;
}

/**
 * Whether an account's kind makes its balances monetary (LED-9): its control
 * subledger, or else its detail type. Income, expense, equity and statistical
 * accounts never are. Undefined when nothing about the account says.
 */
export function monetaryByKind(a: Kind): boolean | undefined {
  if (a.statistical || (a.type !== "asset" && a.type !== "liability")) return false;
  if (a.controlSubledger !== undefined) {
    if (NON_MONETARY_SUBLEDGERS.includes(a.controlSubledger)) return false;
    if (MONETARY_SUBLEDGERS.includes(a.controlSubledger) || a.controlSubledger.endsWith("_in_transit")) return true;
    return undefined;
  }
  const kind = detailKind(a.detailType);
  if (kind === undefined) return undefined;
  if (NON_MONETARY_DETAIL_TYPES.includes(kind)) return false;
  if (MONETARY_DETAIL_TYPES.includes(kind)) return true;
  return undefined;
}

/**
 * Whether an account's foreign-currency balances revalue: the flag, where
 * someone set it on purpose; else its kind; else not. An account its kind
 * doesn't decide is left alone, and a run reports its foreign balances so a
 * person can mark it (unclassified).
 */
export function isMonetary(a: Kind): boolean {
  return a.monetary ?? monetaryByKind(a) ?? false;
}

/** An account nobody has marked, whose kind doesn't say whether it is monetary. */
export function unclassified(a: Kind): boolean {
  return a.monetary === undefined && monetaryByKind(a) === undefined;
}

/** Whether a principal may run revaluation: a holder of close_periods or admin that isn't an AI agent. */
export function mayRevalue(p: Pick<Principal, "kind" | "roles">): boolean {
  return p.kind !== "ai_agent" && p.roles.some((r) => REVALUATION_ROLES.includes(r));
}

/** The module a subledger's revaluation belongs to (CLS-1): receivables, payables, or banking for money in transit. */
export function revaluationModule(subledger: string | undefined): string {
  if (!subledger) return "gl";
  if (subledger === "receivables" || subledger.startsWith("customer_")) return "receivables";
  if (subledger === "payables" || subledger.startsWith("supplier_") || subledger === "employee_claims") return "payables";
  if (subledger.endsWith("_in_transit")) return "bank";
  return subledger;
}

/** The natural request key of a run's part: job, entity, period, run and part, in the organization's scope (LED-12). */
export function revaluationPartKey(job: RevaluationJob, entityId: Id, periodId: Id, runNumber: number, part: number): string {
  return `${job}:${entityId}:${periodId}:run:${runNumber}:part:${part}`;
}

/** The accounts a job revalues for an entity, in ID order: the monetary ones in its domain. */
export function revaluationAccounts(s: LedgerSetup, entityId: Id, job: RevaluationJob): Id[] {
  return jobAccounts(s, entityId, job).filter((a) => isMonetary(a)).map((a) => a.id).sort();
}

/** The accounts in a job's domain that nobody has classified, in ID order: their foreign balances are reported, not revalued. */
export function unclassifiedAccounts(s: LedgerSetup, entityId: Id, job: RevaluationJob): Id[] {
  return jobAccounts(s, entityId, job).filter((a) => unclassified(a)).map((a) => a.id).sort();
}

/**
 * A job's domain: asset and liability accounts open to the entity. The
 * open-items job reads control accounts; the balances job every other one
 * but tax accounts. Tax is owed at the amount fixed on the tax date, in the
 * authority's currency. Authorities record their currency now, but tax
 * entries don't yet keep tax in it (#105), so a tax account isn't revalued.
 */
function jobAccounts(s: LedgerSetup, entityId: Id, job: RevaluationJob): Account[] {
  const tax = job === "revaluation.balances" ? taxAccounts(s) : new Set<Id>();
  return s.allAccounts().filter((a) => !a.statistical && (a.type === "asset" || a.type === "liability") && (!a.entityIds || a.entityIds.includes(entityId))
    && (job === "revaluation.open_items" ? a.controlSubledger !== undefined : a.controlSubledger === undefined && !tax.has(a.id)));
}

/** The accounts tax posts to: tax payable or recoverable, and tax not yet due, a component's own or its registration's (LED-15). */
export function taxAccounts(s: LedgerSetup): Set<Id> {
  return new Set([
    ...s.allTaxCodes().flatMap((c) => c.components.flatMap((x) => [x.accountId, ...(x.notYetDueAccountId ? [x.notYetDueAccountId] : [])])),
    ...s.taxRegistrations().flatMap((r) => (r.notYetDueAccountId ? [r.notYetDueAccountId] : [])),
  ]);
}

/**
 * The module a position's revaluation belongs to (CLS-1): its subledger's;
 * banking for a cash or bank account, by any of the bank detail types
 * (BANK_DETAIL_TYPES: checking, savings, credit card, petty cash and the
 * like); or the general ledger.
 */
export function positionModule(s: LedgerSetup, p: Pick<RevaluationPosition, "accountId" | "itemId">): string {
  const a = s.account(p.accountId);
  if (p.itemId !== undefined) return revaluationModule(a?.controlSubledger);
  return BANK_DETAIL_TYPES.includes(detailKind(a?.detailType) ?? "") ? "bank" : "gl";
}

/** The normal period of the same calendar that starts the day after `period` ends. */
export function nextPeriod(s: LedgerSetup, period: FiscalPeriod): FiscalPeriod | undefined {
  const day = addDays(period.end, 1);
  return s.periods(period.calendarId).find((p) => p.kind === "normal" && p.start === day);
}

/**
 * The closing rate on a date: the latest spot, daily or manual rate on or
 * before it, and on one day a manual rate before a spot rate before a daily
 * one. Monthly averages and contract rates aren't closing rates.
 */
export function closingRate(s: LedgerSetup, from: string, to: string, on: IsoDate): Rate | undefined {
  let best: Rate | undefined;
  for (const r of s.ratesBetween(from, to)) {
    if (r.date > on || !CLOSING_RATE_TYPES.includes(r.type)) continue;
    if (!best || r.date > best.date || (r.date === best.date && CLOSING_RATE_TYPES.indexOf(r.type) < CLOSING_RATE_TYPES.indexOf(best.type))) best = r;
  }
  return best;
}

/**
 * The closing rate for each currency the positions hold, or an error naming
 * the first one with none. A position with nothing left in its currency
 * needs none: its home-currency residue goes whatever the rate.
 */
export function closingRates(
  s: LedgerSetup, entity: Pick<Entity, "functionalCurrency">, positions: readonly Pick<RevaluationPosition, "currency" | "tx">[], on: IsoDate,
): { rates: Record<string, Rate> } | { error: LedgerError } {
  const rates: Record<string, Rate> = {};
  for (const c of [...new Set(positions.filter((p) => p.tx !== 0n).map((p) => p.currency))].sort()) {
    const r = closingRate(s, c, entity.functionalCurrency, on);
    if (!r) {
      return { error: { code: "RATE_MISSING", message: `No spot, daily or manual ${c}→${entity.functionalCurrency} rate on or before ${on} to revalue at`, field: "rates" } };
    }
    rates[c] = r;
  }
  return { rates };
}

/** What the closing rate makes of a position, less what it carries: the line a run posts for it. Nothing left in the currency is worth nothing. */
export function revaluationAmount(s: LedgerSetup, entity: Pick<Entity, "functionalCurrency">, p: RevaluationPosition, rates: Readonly<Record<string, Rate>>): bigint | undefined {
  if (p.tx === 0n) return -p.functional;
  const r = rates[p.currency];
  const scale = s.currency(p.currency)?.minorScale;
  const fScale = s.currency(entity.functionalCurrency)?.minorScale;
  if (!r || scale === undefined || fScale === undefined) return undefined;
  return convert(p.tx, scale, r.rate, fScale) - p.functional;
}

/** A foreign-currency balance a run left alone, and why, for a person to act on (LED-9). */
export interface LeftAlone {
  accountId: Id;
  itemId?: Id | undefined;
  layerId?: Id | undefined;
  currency: string;
  /** As of the period end, in its own currency and in the entity's. */
  tx: bigint;
  functional: bigint;
  /**
   * "unclassified": nobody has marked the account monetary or not, and its
   * kind doesn't say; "layer": it sits in a book layer other than the base,
   * which runs don't revalue; "dimensions": its lines don't agree on a value
   * its revaluation lines need.
   */
  reason: "unclassified" | "layer" | "dimensions";
  message: string;
}

/** The positions a run reads, by its job, and what it leaves alone. */
export function revaluationPositions(
  s: LedgerSetup, entity: Pick<Entity, "id" | "functionalCurrency">, asOf: IsoDate, read: RevaluationRead, job: RevaluationJob = "revaluation.open_items",
): { positions: RevaluationPosition[]; errors: LedgerError[]; skipped: LeftAlone[] } {
  return job === "revaluation.balances" ? balancePositions(s, entity, asOf, read) : itemPositions(s, entity, asOf, read);
}

/**
 * The positions of the balances job: each account's balance in each foreign
 * currency, per set of balancing values, as of the period end, in account
 * and currency order. A balance with nothing left in the currency but some
 * home-currency value is a position too: revaluing it clears the residue.
 * A position carries its balancing values and any value its account
 * requires, from the dimension sets still holding the currency; a balance
 * whose sets don't agree on one is left alone and reported.
 */
function balancePositions(
  s: LedgerSetup, entity: Pick<Entity, "id" | "functionalCurrency">, asOf: IsoDate, read: RevaluationRead,
): { positions: RevaluationPosition[]; errors: LedgerError[]; skipped: LeftAlone[] } {
  const balancing = s.dimensions().filter((d) => d.balancing && d.balancingFrom && asOf >= d.balancingFrom).sort((a, b) => cmp(a.id, b.id));
  const groups = new Map<string, { accountId: Id; currency: string; lines: RevaluationRead["balances"][number][] }>();
  for (const b of read.balances) {
    if (b.currency === entity.functionalCurrency) continue;
    const values = Object.fromEntries(balancing.flatMap((d) => (b.dimensions[d.id] !== undefined ? [[d.id, b.dimensions[d.id]!]] : [])));
    const key = canonicalJson([b.accountId, b.currency, values]);
    const g = groups.get(key) ?? { accountId: b.accountId, currency: b.currency, lines: [] };
    g.lines.push(b);
    groups.set(key, g);
  }
  const positions: RevaluationPosition[] = [];
  const skipped: LeftAlone[] = [];
  for (const [, g] of [...groups.entries()].sort(([a], [b]) => cmp(a, b))) {
    const tx = g.lines.reduce((t, l) => t + l.tx, 0n);
    const functional = g.lines.reduce((t, l) => t + l.functional, 0n);
    if (tx === 0n && functional === 0n) continue;
    const account = s.account(g.accountId);
    const rules = account?.dimensionRules ?? {};
    const dims = shared([...g.lines].sort((a, b) => cmp(canonicalJson(a.dimensions), canonicalJson(b.dimensions))));
    const dimensions = Object.fromEntries(Object.entries(dims).filter(([d]) => rules[d] === "required" || balancing.some((b) => b.id === d)));
    const lacking = balancing.find((d) => dimensions[d.id] === undefined)?.id
      ?? Object.entries(rules).find(([d, r]) => r === "required" && dimensions[d] === undefined)?.[0];
    if (lacking !== undefined) {
      skipped.push({
        accountId: g.accountId, currency: g.currency, tx, functional, reason: "dimensions",
        message: `${account?.code ?? g.accountId} holds ${g.currency} on lines with no single ${s.dimension(lacking)?.code ?? lacking} value, so it can't be revalued; recode it to one value`,
      });
      continue;
    }
    positions.push({ accountId: g.accountId, dimensions, currency: g.currency, tx, functional, part: 0 });
  }
  return { positions, errors: [], skipped };
}

/**
 * The positions a run of the open-items job reads (LED-9): each foreign item
 * with something open as of the period end, in the order the items opened.
 *
 * Revaluation lines are produced per value of each balancing dimension, so a
 * position is an item in one set of balancing values. An item whose lines
 * all carry one set (the usual case) is one position, settlements included.
 * An item split over several sets is one position per set while nothing has
 * been settled against it. Once something has, which set it paid isn't
 * known, and the run is refused (REVALUATION_POSITION_SPLIT).
 *
 * A position carries the values its revaluation lines need: its balancing
 * values, and the value of any dimension its control account requires, from
 * the dimension sets still holding part of the item in its own currency (a
 * set a recoding emptied doesn't count). Other values are left off, so a
 * value retired since the item opened can't stop a run. An item whose sets
 * don't agree on a needed value is left alone and reported, not revalued.
 */
function itemPositions(
  s: LedgerSetup, entity: Pick<Entity, "id" | "functionalCurrency">, asOf: IsoDate, read: RevaluationRead,
): { positions: RevaluationPosition[]; errors: LedgerError[]; skipped: LeftAlone[] } {
  const balancing = s.dimensions().filter((d) => d.balancing && d.balancingFrom && asOf >= d.balancingFrom).sort((a, b) => cmp(a.id, b.id));
  const linesOf = new Map<Id, RevaluationRead["lines"][number][]>();
  for (const l of read.lines) linesOf.set(l.itemId, [...(linesOf.get(l.itemId) ?? []), l]);
  const settled = new Map(read.settlements.map((x) => [x.itemId, x]));
  const items = read.items.filter((i) => i.entityId === entity.id && i.currency !== entity.functionalCurrency)
    .sort((a, b) => cmp(a.openedOn, b.openedOn) || cmp(a.id, b.id));
  const positions: RevaluationPosition[] = [];
  const errors: LedgerError[] = [];
  const skipped: LeftAlone[] = [];
  for (const item of items) {
    const lines = [...(linesOf.get(item.id) ?? [])].sort((a, b) => cmp(canonicalJson(a.dimensions), canonicalJson(b.dimensions)));
    const st = settled.get(item.id) ?? { tx: 0n, functional: 0n };
    const tx = lines.reduce((t, l) => t + l.tx, st.tx);
    const functional = lines.reduce((t, l) => t + l.functional, st.functional);
    if (tx === 0n) continue;
    const groups = new Map<string, typeof lines>();
    for (const l of lines) {
      const key = canonicalJson(Object.fromEntries(balancing.flatMap((d) => (l.dimensions[d.id] !== undefined ? [[d.id, l.dimensions[d.id]!]] : []))));
      groups.set(key, [...(groups.get(key) ?? []), l]);
    }
    const live = [...groups.entries()]
      .filter(([, g]) => g.reduce((t, l) => t + l.tx, 0n) !== 0n || g.reduce((t, l) => t + l.functional, 0n) !== 0n)
      .sort(([a], [b]) => cmp(a, b));
    const base = { itemId: item.id, accountId: item.controlAccountId, partyId: item.partyId, currency: item.currency, part: 0 };
    const account = s.account(item.controlAccountId);
    const rules = account?.dimensionRules ?? {};
    const needed = (dims: Readonly<Record<Id, Id>>): Record<Id, Id> =>
      Object.fromEntries(Object.entries(dims).filter(([d]) => rules[d] === "required" || balancing.some((b) => b.id === d)));
    // A value the lines must agree on and don't: the item is left alone and reported.
    const lacking = (dims: Readonly<Record<Id, Id>>): Id | undefined =>
      balancing.find((d) => dims[d.id] === undefined)?.id
      ?? Object.entries(rules).find(([d, r]) => r === "required" && dims[d] === undefined)?.[0];
    const leave = (dimension: string, gtx: bigint, gfn: bigint) => skipped.push({
      ...base, tx: gtx, functional: gfn, reason: "dimensions",
      message: `Item ${item.id} on ${account?.code ?? item.controlAccountId} has no single ${s.dimension(dimension)?.code ?? dimension} value on the lines that hold it, so it can't be revalued; recode it to one value`,
    });
    if (live.length <= 1) {
      const dimensions = needed(shared(live[0]?.[1] ?? lines));
      const missing = lacking(dimensions);
      if (missing !== undefined) { leave(missing, tx, functional); continue; }
      positions.push({ ...base, dimensions, tx, functional });
      continue;
    }
    if (st.tx !== 0n || st.functional !== 0n) {
      errors.push({
        code: "REVALUATION_POSITION_SPLIT", field: "positions",
        message: `Item ${item.id} is split over several ${balancing.map((d) => d.code).join(", ")} values and something is settled against it, so which value is still open isn't known; revaluing it isn't built yet`,
      });
      continue;
    }
    for (const [, g] of live) {
      const gtx = g.reduce((t, l) => t + l.tx, 0n);
      const gfn = g.reduce((t, l) => t + l.functional, 0n);
      if (gtx === 0n) continue;
      const dimensions = needed(shared(g));
      const missing = lacking(dimensions);
      if (missing !== undefined) { leave(missing, gtx, gfn); continue; }
      positions.push({ ...base, dimensions, tx: gtx, functional: gfn });
    }
  }
  return { positions, errors, skipped };
}

/**
 * The dimension values shared by every set that still holds part of the
 * item or balance in its own currency. A set that nets to nil there, such as
 * the one a recoding moved it out of, doesn't count. With no such set, the
 * sets any line moved; with none, every set.
 */
function shared(lines: readonly { dimensions: Readonly<Record<Id, Id>>; tx: bigint; moves: boolean }[]): Record<Id, Id> {
  const holding = lines.filter((l) => l.tx !== 0n);
  const moving = lines.filter((l) => l.moves);
  const from = holding.length ? holding : moving.length ? moving : lines;
  const [first, ...rest] = from;
  if (!first) return {};
  return Object.fromEntries(Object.entries(first.dimensions).filter(([d, v]) => rest.every((l) => l.dimensions[d] === v)).sort(([a], [b]) => cmp(a, b)));
}

/**
 * Splits a run into parts: positions with something to post, grouped by the
 * module their subledger belongs to, at most `size` positions a part, and an
 * item's positions together. A position with nothing to post is part 0.
 */
export function assignParts(
  s: LedgerSetup, entity: Pick<Entity, "functionalCurrency">, positions: readonly RevaluationPosition[], rates: Readonly<Record<string, Rate>>, size: number,
): { positions: RevaluationPosition[]; parts: number } {
  const limit = Math.max(1, Math.min(Math.floor(size), MAX_PART_POSITIONS));
  const out = positions.map((p) => ({ ...p, part: 0 }));
  const modules: string[] = [];
  const byModule = new Map<string, Map<string, number[]>>();
  out.forEach((p, i) => {
    if (revaluationAmount(s, entity, p, rates) === 0n) return;
    const module = positionModule(s, p);
    if (!byModule.has(module)) { byModule.set(module, new Map()); modules.push(module); }
    const items = byModule.get(module)!;
    const key = p.itemId ?? `${p.accountId}|${p.currency}|${canonicalJson(p.dimensions)}`;
    items.set(key, [...(items.get(key) ?? []), i]);
  });
  let parts = 0;
  for (const module of modules) {
    let count = limit;
    for (const indices of byModule.get(module)!.values()) {
      if (count + indices.length > limit) { parts += 1; count = 0; }
      for (const i of indices) out[i]!.part = parts;
      count += indices.length;
    }
  }
  return { positions: out, parts };
}

/**
 * The journals one part posts: on the period's last day, a line on each
 * position's item with no transaction amount and the revaluation as its
 * home-currency amount, against the entity's unrealized currency account in
 * the position's balancing values; for open items, the same lines negated on
 * the next period's first day. Each pair sums to zero in every fund.
 *
 * The lines carry a reporting amount only where the reporting currency is
 * the entity's own, where it is the functional amount (the engine's rule for
 * revaluation lines): revaluation moves the functional amount, and
 * translation moves reporting amounts.
 */
export function revaluationJournals(
  s: LedgerSetup, run: Pick<RevaluationRun, "job" | "entityId" | "periodId" | "runNumber" | "rates" | "positions">, part: number,
): { journals: DraftJournal[]; module: string } | { error: LedgerError } {
  const bad = (message: string): { error: LedgerError } => ({ error: { code: "REVALUATION_INVALID", message } });
  const entity = s.entity(run.entityId);
  const period = s.period(run.periodId);
  if (!entity || !period) return bad("The run's entity or period doesn't exist");
  const undone = run.job === "revaluation.open_items";
  const next = nextPeriod(s, period);
  if (undone && !next) return { error: { code: "PERIOD_NOT_FOUND", message: `No period starts the day after ${period.end}, for the day-one journal` } };
  const account = entity.unrealizedFxAccountId;
  if (!account) return { error: missingAccount() };
  const positions = run.positions.filter((p) => p.part === part);
  if (part < 1 || positions.length === 0) return bad(`The run has no part ${part}`);
  const balancing = s.dimensions().filter((d) => d.balancing && d.balancingFrom && period.end >= d.balancingFrom);
  const lines: DraftLine[] = [];
  for (const p of positions) {
    const amount = revaluationAmount(s, entity, p, run.rates);
    if (amount === undefined) return bad(`No closing rate for ${p.currency} in the run`);
    const values = Object.fromEntries(balancing.flatMap((d) => (p.dimensions[d.id] !== undefined ? [[d.id, p.dimensions[d.id]!]] : [])));
    lines.push(
      { accountId: p.accountId, amount: 0n, currency: p.currency, functionalAmount: amount, partyId: p.partyId, dimensions: { ...p.dimensions }, subledgerRecordId: p.itemId },
      { accountId: account, amount: 0n, functionalAmount: -amount, partyId: p.partyId, dimensions: values },
    );
  }
  const type: JournalType = "revaluation";
  const journals: DraftJournal[] = [{
    entityId: run.entityId, effectiveDate: period.end, type, description: `Revaluation run ${run.runNumber}, part ${part}`, lines,
  }];
  if (undone && next) {
    journals.push({
      entityId: run.entityId, effectiveDate: next.start, type, description: `Revaluation run ${run.runNumber}, part ${part}, undone on the first day of the next period`,
      lines: lines.map((l) => ({ ...l, functionalAmount: -l.functionalAmount! })),
    });
  }
  return { journals, module: positionModule(s, positions[0]!) };
}

export function missingAccount(): LedgerError {
  return { code: "REVALUATION_ACCOUNT_MISSING", message: "This entity has no unrealized currency gain and loss account, so it can't revalue; set one on the entity", field: "unrealizedFxAccountId" };
}

// ---------------------------------------------------------------------------
// The engine's rules
// ---------------------------------------------------------------------------

/** Step 3: the run's scope, read again under the commit's locks. */
export function revaluationScope(s: LedgerSetup, event: RevaluationEvent): { scope?: RevaluationScope; errors: LedgerError[] } {
  const entity = s.entity(event.entityId);
  const period = s.period(event.periodId);
  if (!REVALUATION_JOBS.includes(event.job)) return { errors: [{ code: "REVALUATION_INVALID", message: `No revaluation job ${String(event.job)}`, field: "revaluation.job" }] };
  if (!entity) return { errors: [{ code: "ENTITY_UNKNOWN", message: "Unknown entity", field: "revaluation.entityId" }] };
  if (!period || period.calendarId !== entity.calendarId || period.kind !== "normal") {
    return { errors: [{ code: "REVALUATION_INVALID", message: "A revaluation run is for a normal period of its entity's calendar", field: "revaluation.periodId" }] };
  }
  return {
    scope: { job: event.job, entityId: entity.id, periodId: period.id, asOf: period.end, accountIds: revaluationAccounts(s, entity.id, event.job), runId: event.runId },
    errors: [],
  };
}

/** Step 5: a posting that starts a run or posts its part, as a request. */
export function revaluationRequestProblems(
  principal: Principal, snapshot: Snapshot, event: RevaluationEvent | undefined, carries: readonly string[] = [],
): LedgerError[] {
  if (!event) return [];
  const errors: LedgerError[] = [];
  const bad = (message: string) => errors.push({ code: "REVALUATION_INVALID", message, field: "revaluation" });
  if (!mayRevalue(principal)) {
    errors.push({ code: "NOT_AUTHORIZED", message: `Revaluation needs the ${REVALUATION_ROLES.join(" or ")} role, and an AI agent never runs it` });
  }
  if ((event.start === undefined) === (event.part === undefined)) bad("A revaluation posting either starts a run or posts one of its parts");
  if (snapshot.source.type !== event.job || snapshot.source.id !== event.runId) bad("A revaluation posting's source is its run");
  // Nothing rides along: what else it carried would change what the run read (review of #103, N1).
  if (carries.length) bad(`A revaluation posting carries only its run's journals, not ${carries.join(", ")}`);
  // A run's start posts nothing of its own; it reverses what earlier runs left standing (checked under the locks).
  if (event.start && snapshot.journals.some((j) => j.type !== "reversal" || !j.reversesJournalId)) {
    bad("A run starts with no journals of its own, only the reversals of earlier runs' journals");
  }
  if (event.part !== undefined) {
    if (!Number.isInteger(event.part) || event.part < 1) bad("A part is numbered from 1");
    if (snapshot.journals.length === 0 || snapshot.journals.some((j) => j.type !== "revaluation" || j.entityId !== event.entityId)) {
      bad("A part posts revaluation journals of its run's entity");
    }
  }
  return errors;
}

/** Step 5: what a revaluation journal earns from its flow (LED-2, LED-9). */
export function revaluationJournalProblems(principal: Principal, snapshot: Snapshot, j: SnapshotJournal, event: RevaluationEvent | undefined): string[] {
  const problems: string[] = [];
  if (!event || event.part === undefined) problems.push("A revaluation journal posts only as a part of a revaluation run");
  else if (snapshot.source.type !== event.job) problems.push("A revaluation journal comes only from its run's own flow");
  if (!mayRevalue(principal)) problems.push(`Only ${REVALUATION_ROLES.join(" or ")} can post revaluation journals, and never an AI agent`);
  if (j.lines.some((l) => l.engineLine === undefined && l.txAmount !== 0n)) problems.push("A revaluation line moves home-currency value only, with no transaction amount");
  return problems;
}

/**
 * Step 8, under the locks: what the run read is still what the ledger holds
 * (the rule for computed jobs: a new journal dated on or before the period
 * end on an account or item the run read makes it refuse; its own journals,
 * and later-dated postings, don't). The run is the job's latest for the
 * entity and period, and no other run's journals still stand. A part posts
 * exactly what its run computed. Returns the errors, or the run a start adds.
 */
export function checkRevaluation(
  tx: CommitTx, snapshot: Snapshot, request: Pick<PostingRequest, "revaluation" | "journals" | "key" | "keyScope">,
): LedgerError[] {
  const event = request.revaluation;
  const scope = snapshot.revaluation;
  if (!event || !scope) return [];
  const stale = (message: string): LedgerError[] => [{ code: "REVALUATION_STALE", message: `${message}; run the revaluation again with a new request key`, field: "revaluation" }];
  const invalid = (message: string): LedgerError[] => [{ code: "REVALUATION_INVALID", message, field: "revaluation" }];
  const entity = tx.entity(event.entityId);
  if (!entity) return invalid("The run's entity doesn't exist");
  const order = balancesOrder(tx, event);
  if (order) return [order];
  if (canonicalJson(revaluationAccounts(tx, entity.id, event.job)) !== canonicalJson(scope.accountIds)) {
    return stale("The accounts it revalues changed while it ran");
  }
  const now = revaluationPositions(tx, entity, scope.asOf, tx.revaluationRead(), event.job);
  if (now.errors.length) return now.errors;
  const rates = closingRates(tx, entity, now.positions, scope.asOf);
  if ("error" in rates) return [rates.error];
  const same = (read: RevaluationStart) => canonicalJson(read.positions.map(({ part: _p, ...p }) => p)) === canonicalJson(now.positions.map(({ part: _p, ...p }) => p))
    && canonicalJson(read.rates) === canonicalJson(rates.rates);

  if (event.start) {
    if (!same(event.start)) return stale("Something it read changed since it read it: a posting dated on or before the period end on an item or account it read");
    if (!Number.isInteger(event.start.readThrough) || event.start.readThrough < 0 || event.start.readThrough > tx.chainHead(entity.id).sequenceNo) {
      return invalid("A run reads through a journal the entity has");
    }
    // It reverses exactly what earlier runs left standing, in this commit: a rerun replaces the
    // earlier run whole or not at all, and nothing else reverses a revaluation (review of #103, S1, S4).
    // The engine built the reversals from what stood then; if another run has changed that since,
    // the engine builds them again (#124).
    const standing = tx.standingRevaluationJournals().map((x) => x.journalId).sort();
    const reversing = snapshot.journals.flatMap((j) => (j.reversesJournalId ? [j.reversesJournalId] : [])).sort();
    if (canonicalJson(standing) !== canonicalJson(reversing)) {
      return [{ code: "REVALUATION_OVERLAP", message: "A run starts by reversing every journal earlier runs of the period left standing, and another run changed those while it started", field: "revaluation" }];
    }
    return partProblems(tx, entity, event.start).map((message) => invalid(message)[0]!);
  }

  const run = tx.revaluationRun(event.runId);
  if (!run || run.job !== event.job || run.entityId !== event.entityId || run.periodId !== event.periodId) {
    return invalid("No such run of this job for this entity and period");
  }
  const later = tx.revaluationRuns().filter((r) => r.runNumber > run.runNumber).map((r) => r.runNumber);
  if (later.length) {
    const n = Math.max(...later);
    return [{
      code: "REVALUATION_SUPERSEDED", field: "revaluation",
      message: `Run ${n} of this entity and period started after this one and replaces it; nothing this run posted still stands. If run ${n} didn't finish, run the revaluation again with a new request key`,
    }];
  }
  const standing = tx.standingRevaluationJournals().filter((x) => x.runId !== run.id);
  if (standing.length) {
    return [{ code: "REVALUATION_OVERLAP", message: "An earlier run's journals still stand; a new run reverses them before it posts", field: "revaluation" }];
  }
  if (!same(run)) return stale("Something it read changed since it read it: a posting dated on or before the period end on an item or account it read");
  const part = event.part ?? 0;
  if (part < 1 || part > run.parts) return invalid(`The run has no part ${part}`);
  // Under its natural key, so a part posts once however it is sent (LED-12).
  if (request.keyScope !== "natural" || request.key !== revaluationPartKey(run.job, run.entityId, run.periodId, run.runNumber, part)) {
    return invalid("A run's part posts under its natural key: job, entity, period, run and part");
  }
  const expected = revaluationJournals(tx, run, part);
  if ("error" in expected) return [expected.error];
  if (canonicalJson(expected.journals) !== canonicalJson(request.journals) || expected.module !== snapshot.module) {
    return invalid("This part doesn't post what its run computed");
  }
  return [];
}

/**
 * Balances carry forward: a later period's run read this period's closing
 * values, so a run here would leave it off, and a run on top of an earlier
 * period's unfinished run would read values that are still to change. So
 * balances runs go in period order: none while a later period has a run,
 * and none starts while an earlier period's latest run has parts to post
 * (LED-9; review of #104, S1). To change a period once a later one has run
 * needs the later runs undone first, which nothing does yet.
 */
function balancesOrder(tx: CommitTx, event: RevaluationEvent): LedgerError | undefined {
  if (event.job !== "revaluation.balances") return undefined;
  const end = tx.period(event.periodId)?.end;
  if (!end) return undefined;
  const others = tx.revaluationRunsElsewhere();
  const later = others.filter((r) => r.periodEnd > end).sort((a, b) => cmp(a.periodEnd, b.periodEnd));
  if (later.length) {
    return {
      code: "REVALUATION_OUT_OF_ORDER", field: "periodId",
      message: `A balances run for the period ending ${later.at(-1)!.periodEnd} carries this period's closing values forward; a run here would leave it off. Balances runs go in period order`,
    };
  }
  const unfinished = others.filter((r) => r.periodEnd < end && r.postedParts < r.parts).sort((a, b) => cmp(a.periodEnd, b.periodEnd));
  if (event.start && unfinished.length) {
    return {
      code: "REVALUATION_OUT_OF_ORDER", field: "periodId",
      message: `The balances run for the period ending ${unfinished[0]!.periodEnd} hasn't posted all its parts; finish it (retry it with its key) or run that period again first`,
    };
  }
  return undefined;
}

/** How a run splits into parts: each part one module, at most MAX_PART_POSITIONS positions, and only positions with something to post. */
function partProblems(s: LedgerSetup, entity: Entity, start: RevaluationStart): string[] {
  if (!Number.isInteger(start.parts) || start.parts < 0) return ["A run has a whole number of parts"];
  const modules = new Map<number, Set<string>>();
  const counts = new Map<number, number>();
  for (const p of start.positions) {
    if (!Number.isInteger(p.part) || p.part < 0 || p.part > start.parts) return ["Each position belongs to one of the run's parts, or to none"];
    const zero = revaluationAmount(s, entity, p, start.rates) === 0n;
    if (zero !== (p.part === 0)) return ["A part posts exactly the positions the closing rate moves"];
    if (p.part === 0) continue;
    modules.set(p.part, (modules.get(p.part) ?? new Set()).add(positionModule(s, p)));
    counts.set(p.part, (counts.get(p.part) ?? 0) + 1);
  }
  for (let k = 1; k <= start.parts; k++) {
    if (!counts.has(k)) return [`Part ${k} posts nothing`];
    if (counts.get(k)! > MAX_PART_POSITIONS) return [`A part posts at most ${MAX_PART_POSITIONS} positions`];
    if (modules.get(k)!.size > 1) return ["A part belongs to one module"];
  }
  return [];
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function addDays(date: IsoDate, days: number): IsoDate {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
