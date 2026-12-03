// Money in and out, and settling what is owed (M2 slice 3, DOC-2, DOC-13,
// DOC-14, BNK-8). A receipt or payment opens its own item at its own rate;
// a settlement pairs it with an invoice's or bill's item. A plain settlement
// posts nothing. A discount, write-off or currency difference posts with it,
// in the same commit. Releasing a settlement writes a second record and
// reverses what the first one posted.

import {
  abs, convert, normalizeDecimal, parseDecimal, pow10, reversalDraft, roundDiv,
  type DraftJournal, type DraftLine, type Id, type IsoDate, type LedgerError, type LedgerSetup, type OpenItem,
  type PostingEngine, type PostingRequest, type PostingResult, type SettlementDraft, type SettlementType,
} from "@flexy/ledger";
import type { DocumentError } from "./model";
import { derivedUuid } from "./service";
import type { DocumentStore, OpenItemBalance } from "./store";

export interface PaymentServiceOptions {
  /** Where realized currency differences post, unless a request names another account. */
  realizedFxAccountId?: Id | undefined;
}

export interface Application {
  /** The invoice's or bill's open item. */
  itemId: Id;
  /** What this money settles on it, in the item's currency. */
  amount: string;
  /** An early-payment discount settled alongside, such as 2% under 2/10 net 30. */
  discount?: string | undefined;
}

export interface MoneyRequest {
  key: string;
  principalId: Id;
  entityId: Id;
  partyId: Id;
  /** The party's role decides the control account: receivables, payables or employee claims. */
  role: "customer" | "supplier" | "employee";
  /** In: a receipt, or a refund from a supplier. Out: a payment, or a refund to a customer. */
  direction: "in" | "out";
  date: IsoDate;
  currency: string;
  amount: string;
  /**
   * The bank account, for money that moves at once, or an in-transit control
   * account for money a provider, rail or the mail still holds (BNK-4, BNK-8).
   * `amount` is the same money in the account's currency when that differs,
   * as when a sterling account pays a euro bill; the ratio is the rate.
   */
  via: { accountId: Id; amount?: string | undefined };
  applications?: Application[] | undefined;
  discountAccountId?: Id | undefined;
  reference?: string | undefined;
}

export interface ApplyRequest {
  key: string;
  principalId: Id;
  /** The item being paid or credited: an invoice's or bill's. A currency difference posts to it. */
  targetItemId: Id;
  /** The item doing the paying: a receipt, payment, credit note or refund. */
  sourceItemId: Id;
  amount: string;
  date: IsoDate;
  type?: SettlementType | undefined;
}

export interface AdjustRequest {
  key: string;
  principalId: Id;
  itemId: Id;
  amount: string;
  /** Discounts allowed or taken, or the bad-debt or write-off account. */
  accountId: Id;
  type: "discount" | "write_off";
  date: IsoDate;
  /** A write-off needs a reason (DOC-14, CLS-5). */
  reason?: string | undefined;
}

export interface ReleaseRequest {
  key: string;
  principalId: Id;
  settlementId: Id;
  /** A release is dated the day it is made. */
  date: IsoDate;
}

export interface ClearRequest {
  key: string;
  principalId: Id;
  /** The in-transit item the bank line clears. */
  itemId: Id;
  bankAccountId: Id;
  /** What the bank actually moved, in the bank's currency. */
  bankAmount: string;
  date: IsoDate;
  /** Where a gap between the in-transit amount and the bank's posts. Defaults to realized currency differences. */
  differenceAccountId?: Id | undefined;
}

export type MoneyResult =
  | { status: "posted"; itemIds: Id[]; settlementIds: Id[]; journalIds: Id[] }
  | { status: "proposed"; proposalId: Id }
  | { status: "refused"; errors: DocumentError[] };

export interface Working {
  item: OpenItem;
  tx: bigint;
  functional: bigint;
}

export class PaymentService {
  constructor(
    private readonly store: DocumentStore,
    private readonly engine: PostingEngine,
    private readonly options: PaymentServiceOptions = {},
  ) {}

  /**
   * Records a receipt or payment, and applies it in the same commit when the
   * person picked what it pays ("usually settled at once means one commit").
   */
  async record(req: MoneyRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    const entity = s.entity(req.entityId);
    const party = s.party(req.partyId);
    const role = party?.roles.find((r) => r.role === req.role);
    const control = role ? s.account(role.controlAccountId) : undefined;
    const via = s.account(req.via.accountId);
    const errors: DocumentError[] = [];
    if (!entity) errors.push({ code: "ENTITY_UNKNOWN", message: "No such entity", field: "entityId" });
    if (!party) errors.push({ code: "PARTY_REQUIRED", message: "Choose who the money is from or to", field: "partyId" });
    else if (!role || !control?.controlSubledger) errors.push({ code: "PARTY_ROLE_MISSING", message: `${party.name} isn't set up as a ${req.role}`, field: "partyId" });
    if (!via) errors.push({ code: "ACCOUNT_REQUIRED", message: "Choose the bank or in-transit account", field: "via.accountId" });
    const currency = s.currency(req.currency);
    if (!currency) errors.push({ code: "CURRENCY_UNKNOWN", message: `Unknown currency ${req.currency}`, field: "currency" });
    const amount = currency ? toMinor(req.amount, currency.minorScale) : undefined;
    if (amount === undefined || amount <= 0n) errors.push({ code: "AMOUNT_INVALID", message: "Enter a positive amount with no more decimals than the currency has", field: "amount" });
    if (errors.length || !entity || !party || !control || !via || !currency || amount === undefined) return { status: "refused", errors };

    const fc = entity.functionalCurrency;
    const viaCurrency = via.fixedCurrency ?? fc;
    const fScale = s.currency(fc)!.minorScale;
    const vScale = s.currency(viaCurrency)?.minorScale ?? fScale;

    // The money's own rate: both amounts recorded, their ratio is the rate (LED-9).
    let rate: string | undefined;
    let viaAmount = amount;
    if (viaCurrency !== req.currency) {
      const stated = req.via.amount === undefined ? undefined : toMinor(req.via.amount, vScale);
      if (viaCurrency !== fc) return refusedOne("CURRENCY_NOT_ALLOWED", "Money in a third currency isn't supported yet: the account must be in the payment's currency or the entity's", "via.accountId");
      if (stated === undefined || stated <= 0n) return refusedOne("AMOUNT_INVALID", `Enter what the ${viaCurrency} account moved`, "via.amount");
      viaAmount = stated;
      rate = ratio(stated, vScale, amount, currency.minorScale);
    }
    const functionalOf = (tx: bigint): bigint | undefined => {
      if (req.currency === fc) return tx;
      const r = rate ?? s.rate(req.currency, fc, req.date)?.rate;
      return r === undefined ? undefined : convert(tx, currency.minorScale, r, fScale);
    };

    const sign = req.direction === "in" ? -1n : 1n; // money in credits the control account
    const kind = req.direction === "in" ? (req.role === "customer" ? "receipt" : "refund") : (req.role === "customer" ? "refund" : "payment");
    const moneyItem: OpenItem = {
      id: derivedUuid(`money:${req.principalId}:${req.key}`), entityId: entity.id, partyId: party.id, controlAccountId: control.id,
      subledger: control.controlSubledger!, currency: req.currency, openedOn: req.date, kind, reference: req.reference,
    };
    const items: OpenItem[] = [moneyItem];
    const lines: DraftLine[] = [{
      accountId: control.id, amount: sign * amount, currency: req.currency, rate, partyId: party.id,
      subledgerRecordId: moneyItem.id, description: req.reference,
    }];
    const viaLine: DraftLine = { accountId: via.id, amount: -sign * viaAmount, currency: viaCurrency, partyId: party.id };
    if (via.controlSubledger) {
      const transit: OpenItem = {
        id: derivedUuid(`transit:${req.principalId}:${req.key}`), entityId: entity.id, partyId: party.id, controlAccountId: via.id,
        subledger: via.controlSubledger, currency: viaCurrency, openedOn: req.date, kind: "in_transit", reference: req.reference,
      };
      items.push(transit);
      viaLine.subledgerRecordId = transit.id;
    }
    lines.push(viaLine);
    const journals: DraftJournal[] = [{ entityId: entity.id, effectiveDate: req.date, description: req.reference, lines }];

    const functional = functionalOf(sign * amount);
    if (functional === undefined) return refusedOne("RATE_MISSING", `No ${req.currency}→${fc} rate on or before ${req.date}`, "currency");
    const money: Working = { item: moneyItem, tx: sign * amount, functional };

    // Applications: settle each picked item, with its discount, in this commit.
    const settlements: SettlementDraft[] = [];
    const apps = req.applications ?? [];
    const targets = await this.workingItems(apps.map((a) => a.itemId));
    for (const [i, app] of apps.entries()) {
      const target = targets.get(app.itemId);
      if (!target) return refusedOne("ITEM_UNKNOWN", "That invoice or bill has nothing open", `applications.${i}.itemId`);
      const a = toMinor(app.amount, currency.minorScale);
      if (a === undefined || a <= 0n) return refusedOne("AMOUNT_INVALID", "Enter a positive amount to apply", `applications.${i}.amount`);
      const r = pair(s, this.options, target, money, a, "cash", req.date, `${moneyItem.id}:${i}`, journals);
      if ("error" in r) return { status: "refused", errors: [{ ...r.error, field: `applications.${i}` }] };
      settlements.push(r.settlement);
      if (app.discount !== undefined) {
        const d = toMinor(app.discount, currency.minorScale);
        if (d === undefined || d <= 0n) return refusedOne("AMOUNT_INVALID", "Enter a positive discount", `applications.${i}.discount`);
        if (!req.discountAccountId || !s.account(req.discountAccountId)) return refusedOne("ACCOUNT_REQUIRED", "Choose the discounts account", "discountAccountId");
        const adj = adjustment(s, this.options, target, d, req.discountAccountId, "discount", req.date, `${moneyItem.id}:${i}:discount`, journals);
        if ("error" in adj) return { status: "refused", errors: [{ ...adj.error, field: `applications.${i}.discount` }] };
        items.push(adj.item);
        settlements.push(adj.settlement);
      }
    }

    return this.submit({
      mode: "post", key: req.key, principalId: req.principalId,
      source: { type: `money.${req.direction}`, id: moneyItem.id },
      module: control.controlSubledger === "receivables" ? "receivables" : "payables",
      journals, openItems: items, settlements,
    }, items.map((x) => x.id), settlements.map((x) => x.id));
  }

  /** Applies a payment, receipt or credit to an invoice or bill, later than the money arrived. */
  async apply(req: ApplyRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    const w = await this.workingItems([req.targetItemId, req.sourceItemId]);
    const target = w.get(req.targetItemId);
    const source = w.get(req.sourceItemId);
    if (!target || !source) return refusedOne("ITEM_UNKNOWN", "One of those items has nothing open", "targetItemId");
    const scale = s.currency(target.item.currency)?.minorScale ?? 2;
    const a = toMinor(req.amount, scale);
    if (a === undefined || a <= 0n) return refusedOne("AMOUNT_INVALID", "Enter a positive amount to apply", "amount");
    const journals: DraftJournal[] = [];
    const date = laterOf(req.date, target.item.openedOn, source.item.openedOn);
    const r = pair(s, this.options, target, source, a, req.type ?? "cash", date, `apply:${req.principalId}:${req.key}`, journals);
    if ("error" in r) return { status: "refused", errors: [r.error] };
    return this.submit({
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "settlement", id: r.settlement.id },
      module: moduleOf(target.item), journals, settlements: [r.settlement],
    }, [], [r.settlement.id]);
  }

  /** Settles part of an item with a discount or a write-off, which posts against an income or expense account. */
  async adjust(req: AdjustRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    if (req.type === "write_off" && !req.reason?.trim()) return refusedOne("REASON_REQUIRED", "A write-off needs a reason", "reason");
    if (!s.account(req.accountId)) return refusedOne("ACCOUNT_REQUIRED", "Choose the account it posts to", "accountId");
    const target = (await this.workingItems([req.itemId])).get(req.itemId);
    if (!target) return refusedOne("ITEM_UNKNOWN", "That item has nothing open", "itemId");
    const a = toMinor(req.amount, s.currency(target.item.currency)?.minorScale ?? 2);
    if (a === undefined || a <= 0n) return refusedOne("AMOUNT_INVALID", "Enter a positive amount", "amount");
    const journals: DraftJournal[] = [];
    const adj = adjustment(s, this.options, target, a, req.accountId, req.type, laterOf(req.date, target.item.openedOn),
      `${req.type}:${req.principalId}:${req.key}`, journals, req.reason);
    if ("error" in adj) return { status: "refused", errors: [adj.error] };
    return this.submit({
      mode: "post", key: req.key, principalId: req.principalId, source: { type: `settlement.${req.type}`, id: adj.settlement.id },
      module: moduleOf(target.item), journals, openItems: [adj.item], settlements: [adj.settlement],
    }, [adj.item.id], [adj.settlement.id]);
  }

  /**
   * Undoes a settlement: a second record with the amounts negated, and a
   * reversal of what the settlement posted, both dated the day it is made.
   */
  async release(req: ReleaseRequest): Promise<MoneyResult> {
    const st = await this.store.loadSettlement(req.settlementId);
    if (!st || st.releasesSettlementId) return refusedOne("SETTLEMENT_UNKNOWN", "No such settlement", "settlementId");
    const journals: DraftJournal[] = [];
    if (st.differenceJournalId) {
      const j = await this.store.loadJournal(st.differenceJournalId);
      if (j) journals.push(reversalDraft(j, laterOf(req.date, j.effectiveDate)));
    }
    const release: SettlementDraft = {
      id: derivedUuid(`release:${st.id}`), entityId: st.entityId, type: st.type, debitItemId: st.debitItemId, creditItemId: st.creditItemId,
      amount: -st.amount, functionalAmount: -st.functionalAmount, date: laterOf(req.date, st.date), releasesSettlementId: st.id,
    };
    const [item] = await this.store.openItems({ ids: [st.debitItemId] });
    return this.submit({
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "settlement.release", id: st.id },
      module: item ? moduleOf(item.item) : "gl", journals, settlements: [release],
    }, [], [release.id]);
  }

  /**
   * The bank line arrives for money in transit: clears the in-transit item
   * against the bank, and posts any gap, such as the bank's own rate (example 3).
   */
  async clear(req: ClearRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    const w = (await this.workingItems([req.itemId])).get(req.itemId);
    if (!w || w.item.kind !== "in_transit") return refusedOne("ITEM_UNKNOWN", "That isn't money in transit", "itemId");
    const bank = s.account(req.bankAccountId);
    const entity = s.entity(w.item.entityId)!;
    if (!bank || bank.controlSubledger) return refusedOne("ACCOUNT_REQUIRED", "Choose the bank account", "bankAccountId");
    const bankCurrency = bank.fixedCurrency ?? entity.functionalCurrency;
    if (bankCurrency !== w.item.currency || bankCurrency !== entity.functionalCurrency) {
      return refusedOne("CURRENCY_NOT_ALLOWED", "Clearing is supported in the entity's own currency for now", "bankAccountId");
    }
    const bankAmount = toMinor(req.bankAmount, s.currency(bankCurrency)!.minorScale);
    if (bankAmount === undefined || bankAmount <= 0n) return refusedOne("AMOUNT_INVALID", "Enter what the bank moved", "bankAmount");
    // Money out sits as a credit in transit and leaves the bank; money in, the reverse.
    const out = w.tx < 0n;
    const bankLine = out ? -bankAmount : bankAmount;
    const gap = -(-w.tx + bankLine);
    const lines: DraftLine[] = [
      { accountId: w.item.controlAccountId, amount: -w.tx, currency: w.item.currency, partyId: w.item.partyId, subledgerRecordId: w.item.id },
      { accountId: bank.id, amount: bankLine, currency: bankCurrency, partyId: w.item.partyId },
    ];
    if (gap !== 0n) {
      const diff = req.differenceAccountId ?? this.options.realizedFxAccountId;
      if (!diff || !s.account(diff)) return refusedOne("ACCOUNT_REQUIRED", "Choose where the difference posts", "differenceAccountId");
      lines.splice(1, 0, { accountId: diff, amount: gap, currency: bankCurrency, partyId: w.item.partyId });
    }
    return this.submit({
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "bank.match", id: w.item.id },
      module: "bank", journals: [{ entityId: w.item.entityId, effectiveDate: laterOf(req.date, w.item.openedOn), lines }],
    }, [], []);
  }

  private async workingItems(ids: readonly Id[]): Promise<Map<Id, Working>> {
    if (!ids.length) return new Map();
    const rows: OpenItemBalance[] = await this.store.openItems({ ids });
    return new Map(rows.map((r) => [r.item.id, { item: r.item, tx: r.open, functional: r.openFunctional }]));
  }

  private async submit(request: PostingRequest, itemIds: Id[], settlementIds: Id[]): Promise<MoneyResult> {
    const r: PostingResult = await this.engine.submit(request);
    if (r.status === "posted") return { status: "posted", itemIds, settlementIds, journalIds: [...r.journalIds] };
    if (r.status === "proposed") return { status: "proposed", proposalId: r.proposalId };
    if (r.status === "refused") return { status: "refused", errors: r.errors.map((e: LedgerError) => ({ code: e.code, message: e.message, field: e.field })) };
    return refusedOne("POSTING_REFUSED", "Nothing was posted");
  }
}

// ---------------------------------------------------------------------------
// Pairing two items
// ---------------------------------------------------------------------------

/** The share of an item's home-currency value that `a` of its own currency carries. Signed like the item. */
function share(w: Working, a: bigint): bigint {
  const t = abs(w.tx);
  return a === t ? w.functional : roundDiv(w.functional * a, t);
}

/**
 * Pairs a target item (an invoice or bill) with a source item (the money or
 * credit) for `a` of their currency. The settlement moves the source's
 * home-currency value off both; any gap against the target's own value is
 * the realized currency difference, which posts to the target's item.
 * Updates both working balances, and appends the difference journal.
 */
export function pair(
  s: LedgerSetup, options: PaymentServiceOptions, target: Working, source: Working, a: bigint, type: SettlementType,
  date: IsoDate, seed: string, journals: DraftJournal[],
): { settlement: SettlementDraft } | { error: DocumentError } {
  const t = target.item;
  const src = source.item;
  if (t.partyId !== src.partyId || t.controlAccountId !== src.controlAccountId || t.currency !== src.currency || t.entityId !== src.entityId) {
    return { error: { code: "SETTLEMENT_INVALID", message: "Those two items belong to different parties, accounts or currencies" } };
  }
  if (!((target.tx > 0n && source.tx < 0n) || (target.tx < 0n && source.tx > 0n))) {
    return { error: { code: "SETTLEMENT_INVALID", message: "Those items don't offset each other" } };
  }
  if (a > abs(target.tx) || a > abs(source.tx)) {
    return { error: { code: "SETTLEMENT_EXCEEDS_OPEN", message: "That is more than is open" } };
  }
  const targetIsDebit = target.tx > 0n;
  const moved = targetIsDebit ? -share(source, a) : share(source, a);
  const diff = targetIsDebit ? moved - share(target, a) : -share(target, a) - moved;
  let differenceJournal: number | undefined;
  if (diff !== 0n) {
    const fx = options.realizedFxAccountId;
    if (!fx || !s.account(fx)) return { error: { code: "ACCOUNT_REQUIRED", message: "Set the realized currency gain and loss account" } };
    differenceJournal = journals.length;
    journals.push({
      entityId: t.entityId, effectiveDate: date, type: "settlement", description: "Realized currency difference",
      lines: [
        { accountId: fx, amount: 0n, functionalAmount: -diff, partyId: t.partyId },
        { accountId: t.controlAccountId, amount: 0n, currency: t.currency, functionalAmount: diff, partyId: t.partyId, subledgerRecordId: t.id },
      ],
    });
    target.functional += diff;
  }
  const [debit, credit] = targetIsDebit ? [target, source] : [source, target];
  debit.tx -= a; debit.functional -= moved;
  credit.tx += a; credit.functional += moved;
  return {
    settlement: {
      id: derivedUuid(`settlement:${seed}`), entityId: t.entityId, type, debitItemId: debit.item.id, creditItemId: credit.item.id,
      amount: a, functionalAmount: moved, date, differenceJournal,
    },
  };
}

/** A discount or write-off: a journal that opens an offsetting item, and the settlement that pairs it with the target. */
function adjustment(
  s: LedgerSetup, options: PaymentServiceOptions, target: Working, a: bigint, accountId: Id, type: "discount" | "write_off",
  date: IsoDate, seed: string, journals: DraftJournal[], reason?: string,
): { item: OpenItem; settlement: SettlementDraft } | { error: DocumentError } {
  const t = target.item;
  const sign = target.tx > 0n ? -1n : 1n; // offsets the target
  const item: OpenItem = {
    id: derivedUuid(`adjust:${seed}`), entityId: t.entityId, partyId: t.partyId, controlAccountId: t.controlAccountId,
    subledger: t.subledger, currency: t.currency, openedOn: date, kind: type, documentId: undefined,
  };
  const entity = s.entity(t.entityId)!;
  const scale = s.currency(t.currency)?.minorScale ?? 2;
  const fScale = s.currency(entity.functionalCurrency)?.minorScale ?? 2;
  let functional = sign * a;
  if (t.currency !== entity.functionalCurrency) {
    const r = s.rate(t.currency, entity.functionalCurrency, date);
    if (!r) return { error: { code: "RATE_MISSING", message: `No ${t.currency}→${entity.functionalCurrency} rate on or before ${date}` } };
    functional = convert(sign * a, scale, r.rate, fScale);
  }
  journals.push({
    entityId: t.entityId, effectiveDate: date, description: reason ?? (type === "discount" ? "Early-payment discount" : "Write-off"),
    lines: [
      { accountId, amount: -sign * a, currency: t.currency, partyId: t.partyId },
      { accountId: t.controlAccountId, amount: sign * a, currency: t.currency, partyId: t.partyId, subledgerRecordId: item.id },
    ],
  });
  const w: Working = { item, tx: sign * a, functional };
  const r = pair(s, options, target, w, a, type, date, seed, journals);
  if ("error" in r) return r;
  return { item, settlement: r.settlement };
}

// ---------------------------------------------------------------------------

function refusedOne(code: string, message: string, field?: string): MoneyResult {
  return { status: "refused", errors: [{ code, message, field }] };
}

function moduleOf(item: OpenItem): string {
  return item.subledger === "receivables" ? "receivables" : "payables";
}

export function laterOf(...dates: IsoDate[]): IsoDate {
  return dates.reduce((a, b) => (b > a ? b : a));
}

/** An exact decimal as minor units, or undefined if it has more decimals than the currency. */
export function toMinor(text: string, scale: number): bigint | undefined {
  let d;
  try { d = parseDecimal(text); } catch { return undefined; }
  if (d.scale > scale) {
    const extra = pow10(d.scale - scale);
    if (d.digits % extra !== 0n) return undefined;
    return d.digits / extra;
  }
  return d.digits * pow10(scale - d.scale);
}

/** The rate (to-currency per from-currency) from two amounts, to 12 decimals. */
function ratio(toMinorUnits: bigint, toScale: number, fromMinorUnits: bigint, fromScale: number): string {
  const digits = roundDiv(toMinorUnits * pow10(fromScale) * pow10(12), fromMinorUnits * pow10(toScale));
  const str = digits.toString().padStart(13, "0");
  return normalizeDecimal(`${str.slice(0, -12)}.${str.slice(-12)}`);
}
