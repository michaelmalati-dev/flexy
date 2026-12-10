// Money in and out, and settling what is owed (M2 slice 3, DOC-2, DOC-13,
// DOC-14, BNK-8). A receipt or payment opens its own item at its own rate;
// a settlement pairs it with an invoice's or bill's item. A plain settlement
// posts nothing. A discount, write-off or currency difference posts with it,
// in the same commit. Releasing a settlement writes a second record and
// reverses what the first one posted.

import {
  DEPOSIT_SUBLEDGERS, abs, convert, engineAccountProblem, hashOf, normalizeDecimal, parseDecimal, pow10, roundDiv,
  type DraftJournal, type DraftLine, type Id, type IsoDate, type LedgerError, type LedgerSetup, type OpenItem,
  type PostingEngine, type PostingRequest, type PostingResult, type SettlementDraft, type SettlementType, type TaxEntryDraft,
} from "@flexy/ledger";
import type { DocumentError } from "./model";
import { derivedUuid } from "./ids";
import { activeSettlements, releaseAll, withLinkedDiscounts } from "./release";
import { cancelTaxDue, moveTaxDue } from "./tax-due";
import type { DocumentStore, OpenItemBalance } from "./store";
import { heldBillProblems } from "./capture-checks";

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
  /**
   * A deposit or advance: post to this control account instead of the
   * party's receivables or payables (DOC-14). Customer deposits, refundable
   * customer deposits and supplier advances each have their own.
   */
  depositAccountId?: Id | undefined;
}

/** Control accounts that hold deposits and advances, by the subledger that owns them: the engine's own list. */
export { DEPOSIT_SUBLEDGERS } from "@flexy/ledger";

export interface ApplyDepositRequest {
  key: string;
  principalId: Id;
  /** The deposit's or advance's own item. */
  depositItemId: Id;
  /** The invoice's or bill's item. */
  targetItemId: Id;
  amount: string;
  date: IsoDate;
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
  /** Where a gap between the in-transit amount and the bank's posts. Defaults to the entity's realized currency differences account. */
  differenceAccountId?: Id | undefined;
}

export interface PayoutRequest {
  key: string;
  principalId: Id;
  entityId: Id;
  /** The in-transit items the payout settles: receipts it pays out, and chargebacks and fees it deducts. */
  itemIds: Id[];
  bankAccountId: Id;
  /** What reached the bank. */
  bankAmount: string;
  /** The processor's fees deducted from this payout. */
  fees?: string | undefined;
  feeAccountId?: Id | undefined;
  date: IsoDate;
}

export interface ChargebackRequest {
  key: string;
  principalId: Id;
  /** The receipt's own item, which a card receipt opened. */
  receiptItemId: Id;
  /** The in-transit account the processor holds money in. */
  transitAccountId: Id;
  date: IsoDate;
  /**
   * What the processor took back, in the in-transit account's currency, when
   * that isn't the receipt's (a euro receipt the processor settles in
   * sterling). Defaults to the receipt's own home-currency value. Any gap to
   * that value is a realized currency difference.
   */
  transitAmount?: string | undefined;
  /** The processor's chargeback fee, if any, in the in-transit account's currency. */
  fee?: string | undefined;
  feeAccountId?: Id | undefined;
}

export interface NettingRequest {
  key: string;
  principalId: Id;
  entityId: Id;
  partyId: Id;
  /** The party's invoices this netting settles, and how much of each. */
  receivables: { itemId: Id; amount: string }[];
  /** The party's bills this netting settles. Equal in total to the receivables, in one currency. */
  payables: { itemId: Id; amount: string }[];
  date: IsoDate;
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
  ) {}

  // Every keyed request is answered first from its key (LED-12): the checks
  // below read balances a twin with the same key may already have moved, so
  // the engine is asked for the key's posting before anything else. The same
  // intent replays the original answer; another intent is IDEMPOTENCY_CONFLICT.

  /** Records a receipt or payment, and applies it in the same commit when the person picked what it pays. */
  record(req: MoneyRequest): Promise<MoneyResult> {
    return this.keyed(intentOf("record", req), req, () => this.recordNow(req));
  }

  /** Applies a deposit or advance to an invoice or bill (DOC-14). */
  applyDeposit(req: ApplyDepositRequest): Promise<MoneyResult> {
    return this.keyed(intentOf("applyDeposit", req), req, () => this.applyDepositNow(req));
  }

  /** Applies a payment, receipt or credit to an invoice or bill, later than the money arrived. */
  apply(req: ApplyRequest): Promise<MoneyResult> {
    return this.keyed(intentOf("apply", req), req, () => this.applyNow(req));
  }

  /** Settles part of an item with a discount or a write-off. */
  adjust(req: AdjustRequest): Promise<MoneyResult> {
    return this.keyed(intentOf("adjust", req), req, () => this.adjustNow(req));
  }

  /** Undoes a settlement. */
  release(req: ReleaseRequest): Promise<MoneyResult> {
    return this.keyed(intentOf("release", req), req, () => this.releaseNow(req));
  }

  /** Clears an in-transit item against the bank line. */
  clear(req: ClearRequest): Promise<MoneyResult> {
    return this.keyed(intentOf("clear", req), req, () => this.clearNow(req));
  }

  /** A processor's payout matched to its bank line. */
  payout(req: PayoutRequest): Promise<MoneyResult> {
    return this.keyed(intentOf("payout", req), req, () => this.payoutNow(req));
  }

  /** A card receipt reversed by the customer's bank. */
  chargeback(req: ChargebackRequest): Promise<MoneyResult> {
    return this.keyed(intentOf("chargeback", req), req, () => this.chargebackNow(req));
  }

  /** Nets one party's receivables against its payables (DOC-2). */
  netting(req: NettingRequest): Promise<MoneyResult> {
    return this.keyed(intentOf("netting", req), req, () => this.nettingNow(req));
  }

  private async keyed(intent: string, req: { key: string; principalId: Id }, run: () => Promise<MoneyResult>): Promise<MoneyResult> {
    // Money requests take the principal's key scope.
    const prior = await this.engine.replayOf(req.principalId, req.key, intent);
    if (prior) return this.answer(prior, [], []);
    const r = await run();
    if (r.status !== "refused") return r;
    // A twin may have committed between that look and the reads its checks made. Asking
    // again is exact: only the same intent replays, and any other is a conflict.
    const twin = await this.engine.replayOf(req.principalId, req.key, intent);
    return twin ? this.answer(twin, [], []) : r;
  }


  /**
   * Records a receipt or payment, and applies it in the same commit when the
   * person picked what it pays ("usually settled at once means one commit").
   */
  private async recordNow(req: MoneyRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    const entity = s.entity(req.entityId);
    const party = s.party(req.partyId);
    const role = party?.roles.find((r) => r.role === req.role);
    const deposit = req.depositAccountId ? s.account(req.depositAccountId) : undefined;
    const control = deposit ?? (role ? s.account(role.controlAccountId) : undefined);
    const via = s.account(req.via.accountId);
    const errors: DocumentError[] = [];
    if (req.depositAccountId && req.role === "employee") {
      // What an employee is advanced is set against their claims, so it stays on their claims account (DOC-15).
      errors.push({ code: "ACCOUNT_NOT_ALLOWED", message: "An advance to an employee is a payment on their claims account, applied to a claim later; leave the deposit account out", field: "depositAccountId" });
    } else if (req.depositAccountId && !DEPOSIT_SUBLEDGERS.includes(deposit?.controlSubledger as never)) {
      errors.push({ code: "ACCOUNT_REQUIRED", message: "Choose a deposit or advance account", field: "depositAccountId" });
    }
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
    const kind = deposit
      ? (req.direction === "in" ? (req.role === "customer" ? "deposit" : "advance_refund") : (req.role === "customer" ? "deposit_refund" : "advance"))
      : req.direction === "in" ? (req.role === "customer" ? "receipt" : "refund") : (req.role === "customer" ? "refund" : "payment");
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
    const taxEntries: TaxEntryDraft[] = [];
    const apps = req.applications ?? [];
    const targets = await this.workingItems(apps.map((a) => a.itemId));
    for (const [i, app] of apps.entries()) {
      const target = targets.get(app.itemId);
      if (!target) return refusedOne("ITEM_UNKNOWN", "That invoice or bill has nothing open", `applications.${i}.itemId`);
      const a = toMinor(app.amount, currency.minorScale);
      if (a === undefined || a <= 0n) return refusedOne("AMOUNT_INVALID", "Enter a positive amount to apply", `applications.${i}.amount`);
      const openBefore = target.tx;
      // The later of the two items' dates, as in apply(): money can't settle an invoice before the invoice exists (DOC-13).
      const settledOn = laterOf(req.date, target.item.openedOn);
      const r = pair(s, target, money, a, "cash", settledOn, `${moneyItem.id}:${i}`, journals);
      if ("error" in r) return { status: "refused", errors: [{ ...r.error, field: `applications.${i}` }] };
      r.settlement.taxJournal = await moveTaxDue(this.store, s, target, a, openBefore, "cash", r.settlement.date, r.settlement.id, journals, taxEntries);
      settlements.push(r.settlement);
      if (app.discount !== undefined) {
        const d = toMinor(app.discount, currency.minorScale);
        if (d === undefined || d <= 0n) return refusedOne("AMOUNT_INVALID", "Enter a positive discount", `applications.${i}.discount`);
        if (!req.discountAccountId || !s.account(req.discountAccountId)) return refusedOne("ACCOUNT_REQUIRED", "Choose the discounts account", "discountAccountId");
        const adj = adjustment(s, target, d, req.discountAccountId, "discount", settledOn, `${moneyItem.id}:${i}:discount`, journals);
        if ("error" in adj) return { status: "refused", errors: [{ ...adj.error, field: `applications.${i}.discount` }] };
        items.push(adj.item);
        settlements.push(adj.settlement);
      }
    }

    return this.submit(intentOf("record", req), {
      mode: "post", key: req.key, principalId: req.principalId,
      source: { type: `money.${req.direction}`, id: moneyItem.id },
      module: control.controlSubledger === "receivables" || control.controlSubledger?.startsWith("customer_") ? "receivables" : "payables",
      journals, openItems: items, settlements, taxEntries,
      // Money out pays the party: refused while it is on payment hold (CTL-7).
      paysParties: req.direction === "out" ? [party.id] : undefined,
    }, items.map((x) => x.id), settlements.map((x) => x.id));
  }

  /**
   * Applies a deposit or advance to an invoice or bill (DOC-14). They sit on
   * different control accounts, so the application posts the move: the
   * deposit's item closes, and an item it opens on receivables or payables
   * settles the invoice. The deposit keeps the rate of the day it was paid.
   * Dated on or before the document, that rate applies to the covered share
   * and the gap adjusts the document's own income or expense line (IFRIC 22,
   * decision 5, review finding 16); dated after, the gap is a currency
   * difference, as with any payment.
   */
  private async applyDepositNow(req: ApplyDepositRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    const w = await this.workingItems([req.depositItemId, req.targetItemId]);
    const dep = w.get(req.depositItemId);
    const target = w.get(req.targetItemId);
    if (!dep || !DEPOSIT_SUBLEDGERS.includes(dep.item.subledger as never)) return refusedOne("ITEM_UNKNOWN", "That isn't a deposit or advance with anything left", "depositItemId");
    if (!target || target.tx === 0n) return refusedOne("ITEM_UNKNOWN", "That invoice or bill has nothing open", "targetItemId");
    if (dep.item.partyId !== target.item.partyId || dep.item.entityId !== target.item.entityId || dep.item.currency !== target.item.currency) {
      return refusedOne("SETTLEMENT_INVALID", "A deposit applies to the same party's documents, in its own entity and currency", "targetItemId");
    }
    // A customer deposit (a credit) pays an invoice (a debit); a supplier advance (a debit) pays a bill (a credit).
    if (!((dep.tx < 0n && target.tx > 0n) || (dep.tx > 0n && target.tx < 0n))) return refusedOne("SETTLEMENT_INVALID", "That deposit doesn't offset that document", "targetItemId");
    const a = toMinor(req.amount, s.currency(dep.item.currency)?.minorScale ?? 2);
    if (a === undefined || a <= 0n) return refusedOne("AMOUNT_INVALID", "Enter a positive amount", "amount");
    if (a > abs(dep.tx) || a > abs(target.tx)) return refusedOne("SETTLEMENT_EXCEEDS_OPEN", "That is more than is open", "amount");

    const entity = s.entity(dep.item.entityId)!;
    const foreign = dep.item.currency !== entity.functionalCurrency;
    const depShare = share(dep, a);
    const sign = dep.tx < 0n ? 1n : -1n; // the line that closes the deposit
    const control = s.account(target.item.controlAccountId)!;
    const moved: OpenItem = {
      id: derivedUuid(`deposit-applied:${req.principalId}:${req.key}`), entityId: entity.id, partyId: dep.item.partyId,
      controlAccountId: control.id, subledger: control.controlSubledger!, currency: dep.item.currency, openedOn: req.date, kind: "deposit_applied",
    };
    // Both lines carry the deposit's own rate, so the deposit closes at exactly its value.
    const rate = foreign ? ratio(abs(depShare), s.currency(entity.functionalCurrency)!.minorScale, a, s.currency(dep.item.currency)!.minorScale) : undefined;
    const date = laterOf(req.date, dep.item.openedOn, target.item.openedOn);
    const journals: DraftJournal[] = [{
      entityId: entity.id, effectiveDate: date, description: "Deposit applied",
      lines: [
        { accountId: dep.item.controlAccountId, amount: sign * a, currency: dep.item.currency, rate, partyId: dep.item.partyId, subledgerRecordId: dep.item.id },
        { accountId: control.id, amount: -sign * a, currency: dep.item.currency, rate, partyId: dep.item.partyId, subledgerRecordId: moved.id },
      ],
    }];
    // The moved item carries the deposit's share, with the deposit's sign.
    const source: Working = { item: moved, tx: -sign * a, functional: depShare };
    // Where a rate gap goes: the document's own line when the deposit came first, otherwise currency differences.
    let differenceAccountId: Id | undefined;
    if (foreign && dep.item.openedOn <= target.item.openedOn) {
      differenceAccountId = await this.documentLineAccount(target.item);
      if (!differenceAccountId) return refusedOne("ACCOUNT_REQUIRED", "The document has no income or expense line to adjust", "targetItemId");
    }
    const openBefore = target.tx;
    const p = pair(s, target, source, a, "deposit", date, `${moved.id}:apply`, journals, differenceAccountId);
    if ("error" in p) return { status: "refused", errors: [p.error] };
    const taxEntries: TaxEntryDraft[] = [];
    p.settlement.taxJournal = await moveTaxDue(this.store, s, target, a, openBefore, "deposit", date, p.settlement.id, journals, taxEntries);
    return this.submit(intentOf("applyDeposit", req), {
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "settlement.deposit", id: dep.item.id },
      module: moduleOf(target.item), journals, openItems: [moved], settlements: [p.settlement], taxEntries,
    }, [moved.id], [p.settlement.id]);
  }

  /** The largest income or expense line on the document's current journal. */
  private async documentLineAccount(item: OpenItem): Promise<Id | undefined> {
    if (!item.documentId) return undefined;
    const doc = await this.store.loadDocument(item.documentId);
    const s = await this.store.setup();
    let best: { accountId: Id; size: bigint } | undefined;
    for (const id of doc?.journalIds ?? []) {
      for (const l of (await this.store.loadJournal(id))?.lines ?? []) {
        if (l.subledgerRecordId || s.account(l.accountId)?.controlSubledger) continue;
        const size = abs(l.txAmount);
        if (!best || size > best.size) best = { accountId: l.accountId, size };
      }
    }
    return best?.accountId;
  }

  /** Applies a payment, receipt or credit to an invoice or bill, later than the money arrived. */
  private async applyNow(req: ApplyRequest): Promise<MoneyResult> {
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
    const openBefore = target.tx;
    const r = pair(s, target, source, a, req.type ?? "cash", date, `apply:${req.principalId}:${req.key}`, journals);
    if ("error" in r) return { status: "refused", errors: [r.error] };
    const taxEntries: TaxEntryDraft[] = [];
    r.settlement.taxJournal = await moveTaxDue(this.store, s, target, a, openBefore, req.type ?? "cash", date, r.settlement.id, journals, taxEntries);
    return this.submit(intentOf("apply", req), {
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "settlement", id: r.settlement.id },
      module: moduleOf(target.item), journals, settlements: [r.settlement], taxEntries,
    }, [], [r.settlement.id]);
  }

  /** Settles part of an item with a discount or a write-off, which posts against an income or expense account. */
  private async adjustNow(req: AdjustRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    if (req.type === "write_off" && !req.reason?.trim()) return refusedOne("REASON_REQUIRED", "A write-off needs a reason", "reason");
    if (!s.account(req.accountId)) return refusedOne("ACCOUNT_REQUIRED", "Choose the account it posts to", "accountId");
    const target = (await this.workingItems([req.itemId])).get(req.itemId);
    if (!target) return refusedOne("ITEM_UNKNOWN", "That item has nothing open", "itemId");
    const a = toMinor(req.amount, s.currency(target.item.currency)?.minorScale ?? 2);
    if (a === undefined || a <= 0n) return refusedOne("AMOUNT_INVALID", "Enter a positive amount", "amount");
    const journals: DraftJournal[] = [];
    const taxEntries: TaxEntryDraft[] = [];
    const date = laterOf(req.date, target.item.openedOn);
    const openBefore = target.tx;
    const adj = adjustment(s, target, a, req.accountId, req.type, date, `${req.type}:${req.principalId}:${req.key}`, journals, req.reason);
    if ("error" in adj) return { status: "refused", errors: [adj.error] };
    // A write-off reverses the written-off share of tax not yet due: it never falls due (review finding 12).
    if (req.type === "write_off") {
      await cancelTaxDue(this.store, s, target, a, openBefore, date, `${adj.settlement.id}:cancel`, journals, taxEntries, req.accountId);
    }
    return this.submit(intentOf("adjust", req), {
      mode: "post", key: req.key, principalId: req.principalId, source: { type: `settlement.${req.type}`, id: adj.settlement.id },
      module: moduleOf(target.item), journals, openItems: [adj.item], settlements: [adj.settlement], taxEntries,
    }, [adj.item.id], [adj.settlement.id]);
  }

  /**
   * Undoes a settlement: a second record with the amounts negated, and a
   * reversal of what the settlement posted, both dated the day it is made.
   * That covers its currency difference, the tax it made due and, for a
   * discount, write-off or deposit application, the journal that opened the
   * item it settled with. A payment takes its early-payment discount with it:
   * the discount was conditional on that payment (#36 M2).
   */
  private async releaseNow(req: ReleaseRequest): Promise<MoneyResult> {
    const st = await this.store.loadSettlement(req.settlementId);
    if (!st || st.releasesSettlementId) return refusedOne("SETTLEMENT_UNKNOWN", "No such settlement", "settlementId");
    const journals: DraftJournal[] = [];
    const taxEntries: TaxEntryDraft[] = [];
    const releases = await releaseAll(this.store, await withLinkedDiscounts(this.store, [st]), req.date, journals, taxEntries);
    const [item] = await this.store.openItems({ ids: [st.debitItemId] });
    return this.submit(intentOf("release", req), {
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "settlement.release", id: st.id },
      module: item ? moduleOf(item.item) : "gl", journals, settlements: releases, taxEntries,
    }, [], releases.map((x) => x.id));
  }

  /**
   * The bank line arrives for money in transit: clears the in-transit item
   * against the bank, and posts any gap, such as the bank's own rate (example 3).
   */
  private async clearNow(req: ClearRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    const w = (await this.workingItems([req.itemId])).get(req.itemId);
    if (!w || w.item.kind !== "in_transit") return refusedOne("ITEM_UNKNOWN", "That isn't money in transit", "itemId");
    // A bank line clears what is still in transit, once: matched again, it would post money that doesn't exist (BNK-8).
    if (w.tx === 0n) return refusedOne("ITEM_SETTLED", "Nothing is left in transit on that item; it has already cleared", "itemId");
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
      let diff = req.differenceAccountId;
      if (diff === undefined && entity.realizedFxAccountId !== undefined) {
        const fx = realizedFxAccount(s, entity.id, laterOf(req.date, w.item.openedOn));
        if ("error" in fx) return { status: "refused", errors: [{ ...fx.error, field: "differenceAccountId" }] };
        diff = fx.accountId;
      }
      if (!diff || !s.account(diff)) return refusedOne("ACCOUNT_REQUIRED", "Choose where the difference posts", "differenceAccountId");
      lines.splice(1, 0, { accountId: diff, amount: gap, currency: bankCurrency, partyId: w.item.partyId });
    }
    return this.submit(intentOf("clear", req), {
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "bank.match", id: w.item.id },
      module: "bank", journals: [{ entityId: w.item.entityId, effectiveDate: laterOf(req.date, w.item.openedOn), lines }],
    }, [], []);
  }

  /**
   * A processor's payout matched to its bank line (worked example 4): every
   * receipt it pays out and every chargeback or fee it deducts clears, the
   * fees post, and the bank takes the rest. It must add up exactly.
   */
  private async payoutNow(req: PayoutRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    const entity = s.entity(req.entityId);
    const bank = s.account(req.bankAccountId);
    if (!entity || !bank || bank.controlSubledger) return refusedOne("ACCOUNT_REQUIRED", "Choose the bank account", "bankAccountId");
    const fc = entity.functionalCurrency;
    const scale = s.currency(fc)!.minorScale;
    const w = await this.workingItems(req.itemIds);
    if (!req.itemIds.length || req.itemIds.some((id) => !w.has(id))) return refusedOne("ITEM_UNKNOWN", "Choose the receipts and deductions this payout covers", "itemIds");
    for (const x of w.values()) {
      if (x.item.kind !== "in_transit" && x.item.kind !== "chargeback" && x.item.kind !== "chargeback_fee") return refusedOne("ITEM_UNKNOWN", "Only money in transit is paid out", "itemIds");
      if (x.item.entityId !== entity.id || x.item.currency !== fc) return refusedOne("CURRENCY_NOT_ALLOWED", "A payout is in the entity's own currency, from one entity", "itemIds");
      if (x.tx === 0n) return refusedOne("ITEM_UNKNOWN", "One of those has already been paid out", "itemIds");
    }
    const bankAmount = toMinor(req.bankAmount, scale);
    const fees = req.fees === undefined ? 0n : toMinor(req.fees, scale);
    if (bankAmount === undefined || bankAmount < 0n || fees === undefined || fees < 0n) return refusedOne("AMOUNT_INVALID", "Enter what reached the bank, and the fees", "bankAmount");
    if (fees > 0n && (!req.feeAccountId || !s.account(req.feeAccountId))) return refusedOne("ACCOUNT_REQUIRED", "Choose the processing fees account", "feeAccountId");
    const held = [...w.values()].reduce((t, x) => t + x.tx, 0n);
    if (held !== bankAmount + fees) {
      const gap = held - bankAmount - fees;
      return refusedOne("PAYOUT_MISMATCH", `The items come to ${formatMinor(held, scale)}; the bank and fees come to ${formatMinor(bankAmount + fees, scale)}, ${formatMinor(gap < 0n ? -gap : gap, scale)} ${gap > 0n ? "short" : "over"}`, "bankAmount");
    }
    const lines: DraftLine[] = [];
    if (bankAmount > 0n) lines.push({ accountId: bank.id, amount: bankAmount });
    if (fees > 0n) lines.push({ accountId: req.feeAccountId!, amount: fees });
    for (const x of w.values()) lines.push({ accountId: x.item.controlAccountId, amount: -x.tx, partyId: x.item.partyId, subledgerRecordId: x.item.id });
    const date = laterOf(req.date, ...[...w.values()].map((x) => x.item.openedOn));
    return this.submit(intentOf("payout", req), {
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "bank.payout" }, module: "bank",
      journals: [{ entityId: entity.id, effectiveDate: date, description: "Processor payout", lines }],
    }, [], []);
  }

  /**
   * A card receipt reversed by the customer's bank (worked example 4). Its
   * settlements release, so what it paid reopens with its original due date;
   * the processor takes the money back out of transit, with any fee.
   *
   * A foreign-currency receipt closes at its own rate (#36 L5), as a deposit
   * does when applied: its line carries the receipt's rate, so the item ends
   * at nil in both currencies. The in-transit item is in the in-transit
   * account's currency, as the receipt's own was. Whatever the two lines
   * differ by in home currency is a realized currency difference, posted to
   * the entity's account.
   */
  private async chargebackNow(req: ChargebackRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    const receipt = (await this.workingItems([req.receiptItemId])).get(req.receiptItemId);
    if (!receipt || receipt.item.kind !== "receipt") return refusedOne("ITEM_UNKNOWN", "That isn't a receipt", "receiptItemId");
    const transit = s.account(req.transitAccountId);
    if (!transit?.controlSubledger) return refusedOne("ACCOUNT_REQUIRED", "Choose the processor's in-transit account", "transitAccountId");
    const entity = s.entity(receipt.item.entityId)!;
    const fc = entity.functionalCurrency;
    const scale = s.currency(receipt.item.currency)?.minorScale ?? 2;
    const fScale = s.currency(fc)?.minorScale ?? 2;
    // The processor's side is in the in-transit account's currency: the receipt's, or the entity's own.
    const transitCurrency = transit.fixedCurrency ?? fc;
    if (transitCurrency !== receipt.item.currency && transitCurrency !== fc) {
      return refusedOne("CURRENCY_NOT_ALLOWED", "The in-transit account must be in the receipt's currency or the entity's", "transitAccountId");
    }
    const tScale = s.currency(transitCurrency)?.minorScale ?? 2;
    const fee = req.fee === undefined ? 0n : toMinor(req.fee, tScale);
    if (fee === undefined || fee < 0n) return refusedOne("AMOUNT_INVALID", "Enter the chargeback fee", "fee");
    if (fee > 0n && (!req.feeAccountId || !s.account(req.feeAccountId))) return refusedOne("ACCOUNT_REQUIRED", "Choose the processing fees account", "feeAccountId");
    const active = activeSettlements(await this.store.settlementsFor(receipt.item.id));
    // What the receipt took off receivables goes back on, against the processor's in-transit account.
    const original = (await this.store.openItems({ ids: [receipt.item.id] }))[0]!.original;
    // Once its settlements are released, a receipt not yet charged back holds exactly what it received.
    // After a chargeback it holds nothing, and a second one would bill the customer twice (example 4).
    const reopened = active.reduce((t, st) => t + (st.debitItemId === receipt.item.id ? st.amount : -st.amount), receipt.tx);
    if (original === 0n || reopened !== original) return refusedOne("ITEM_SETTLED", "That receipt has already been charged back or refunded", "receiptItemId");
    const journals: DraftJournal[] = [];
    const taxEntries: TaxEntryDraft[] = [];
    // The receipt's settlements release, each with the early-payment discount it earned (#36 M2).
    const settlements = await releaseAll(this.store, await withLinkedDiscounts(this.store, active), req.date, journals, taxEntries);
    const amount = -original;
    const foreign = receipt.item.currency !== fc;
    // The receipt's own home-currency value, once its settlements are released: their amounts come
    // back, and so does any currency difference they posted to the receipt's own item (review of #83).
    let differences = 0n;
    for (const st of active) {
      for (const l of st.differenceJournalId ? (await this.store.loadJournal(st.differenceJournalId))?.lines ?? [] : []) {
        if (l.subledgerRecordId === receipt.item.id) differences += l.functionalAmount;
      }
    }
    const value = abs(active.reduce((t, st) => t + (st.debitItemId === receipt.item.id ? st.functionalAmount : -st.functionalAmount), receipt.functional) - differences);
    const rate = foreign ? ratio(value, fScale, abs(amount), scale) : undefined;
    // What the processor takes back, and its home-currency value.
    let transitAmount = abs(amount);
    let transitValue = value;
    let transitRate: string | undefined;
    if (transitCurrency !== receipt.item.currency) {
      const stated = req.transitAmount === undefined ? value : toMinor(req.transitAmount, tScale);
      if (stated === undefined || stated <= 0n) return refusedOne("AMOUNT_INVALID", `Enter what the processor took back, in ${transitCurrency}`, "transitAmount");
      transitAmount = stated;
      transitValue = stated;
    } else {
      if (req.transitAmount !== undefined) return refusedOne("AMOUNT_INVALID", "The in-transit account is in the receipt's currency, so the processor takes back the receipt's amount", "transitAmount");
      if (foreign) {
        const today = s.rate(receipt.item.currency, fc, req.date);
        if (!today) return refusedOne("RATE_MISSING", `No ${receipt.item.currency}→${fc} rate on or before ${req.date}`, "date");
        // Stated on the line, so every line's reporting amount follows its home-currency value and the journal balances there too.
        transitRate = today.rate;
        transitValue = convert(transitAmount, scale, today.rate, fScale);
      }
    }
    const side = amount > 0n ? 1n : -1n; // the line that closes the receipt
    const base = { entityId: receipt.item.entityId, partyId: receipt.item.partyId, currency: transitCurrency, openedOn: req.date };
    const back: OpenItem = { ...base, id: derivedUuid(`chargeback:${req.principalId}:${req.key}`), controlAccountId: transit.id, subledger: transit.controlSubledger, kind: "chargeback" };
    const items: OpenItem[] = [back];
    const lines: DraftLine[] = [
      { accountId: receipt.item.controlAccountId, amount, currency: receipt.item.currency, rate, partyId: base.partyId, subledgerRecordId: receipt.item.id },
      { accountId: transit.id, amount: -side * transitAmount, currency: transitCurrency, rate: transitRate, partyId: base.partyId, subledgerRecordId: back.id },
    ];
    const gap = side * (transitValue - value);
    if (gap !== 0n) {
      const fx = realizedFxAccount(s, entity.id, req.date);
      if ("error" in fx) return { status: "refused", errors: [{ ...fx.error, field: "receiptItemId" }] };
      lines.push({ accountId: fx.accountId, amount: gap, currency: fc, partyId: base.partyId, description: "Realized currency difference" });
    }
    journals.push({ entityId: base.entityId, effectiveDate: req.date, description: "Chargeback", lines });
    if (fee > 0n) {
      const feeItem: OpenItem = { ...base, id: derivedUuid(`chargeback-fee:${req.principalId}:${req.key}`), controlAccountId: transit.id, subledger: transit.controlSubledger, kind: "chargeback_fee" };
      items.push(feeItem);
      journals.push({
        entityId: base.entityId, effectiveDate: req.date, description: "Chargeback fee",
        lines: [
          { accountId: req.feeAccountId!, amount: fee, currency: base.currency, partyId: base.partyId },
          { accountId: transit.id, amount: -fee, currency: base.currency, partyId: base.partyId, subledgerRecordId: feeItem.id },
        ],
      });
    }
    return this.submit(intentOf("chargeback", req), {
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "money.chargeback", id: receipt.item.id },
      module: moduleOf(receipt.item), journals, openItems: items, settlements, taxEntries,
    }, items.map((x) => x.id), settlements.map((x) => x.id));
  }

  /**
   * Nets one party's receivables against its payables (DOC-2). Equal totals
   * in one currency; posts a debit to payables and a credit to receivables,
   * and settles every item listed. Routes for approval like a payment.
   * Needs both receivables and payables open for the date.
   */
  private async nettingNow(req: NettingRequest): Promise<MoneyResult> {
    const s = await this.store.setup();
    const party = s.party(req.partyId);
    const customer = party?.roles.find((r) => r.role === "customer");
    const supplier = party?.roles.find((r) => r.role === "supplier");
    if (!party || !customer || !supplier) return refusedOne("PARTY_ROLE_MISSING", "Netting needs a party that is both a customer and a supplier", "partyId");
    const w = await this.workingItems([...req.receivables, ...req.payables].map((x) => x.itemId));
    const pick = (list: { itemId: Id; amount: string }[], control: Id, sign: 1n | -1n) => list.map((x) => ({ w: w.get(x.itemId), amount: x.amount, control, sign }));
    const rows = [...pick(req.receivables, customer.controlAccountId, 1n), ...pick(req.payables, supplier.controlAccountId, -1n)];
    if (!req.receivables.length || !req.payables.length) return refusedOne("NETTING_ONE_SIDED", "List items on both sides", "receivables");
    const currency = rows[0]?.w?.item.currency;
    let ar = 0n, ap = 0n;
    for (const [i, r] of rows.entries()) {
      if (!r.w) return refusedOne("ITEM_UNKNOWN", "That item has nothing open", `items.${i}`);
      if (r.w.item.partyId !== party.id || r.w.item.entityId !== req.entityId || r.w.item.controlAccountId !== r.control || r.w.item.currency !== currency) {
        return refusedOne("SETTLEMENT_INVALID", "Every item must be this party's, in this entity, on its own control account, in one currency", `items.${i}`);
      }
      const a = toMinor(r.amount, s.currency(currency!)?.minorScale ?? 2);
      if (a === undefined || a <= 0n) return refusedOne("AMOUNT_INVALID", "Enter a positive amount", `items.${i}`);
      if (r.sign === 1n) ar += a; else ap += a;
    }
    if (ar !== ap) return refusedOne("NETTING_UNEQUAL", `The two sides must be equal: receivables ${formatMinor(ar, s.currency(currency!)?.minorScale ?? 2)}, payables ${formatMinor(ap, s.currency(currency!)?.minorScale ?? 2)}`, "payables");
    const base = { entityId: req.entityId, partyId: party.id, currency: currency!, openedOn: req.date, kind: "netting" };
    const arAccount = s.account(customer.controlAccountId)!, apAccount = s.account(supplier.controlAccountId)!;
    const arItem: OpenItem = { ...base, id: derivedUuid(`netting:${req.principalId}:${req.key}:ar`), controlAccountId: arAccount.id, subledger: arAccount.controlSubledger! };
    const apItem: OpenItem = { ...base, id: derivedUuid(`netting:${req.principalId}:${req.key}:ap`), controlAccountId: apAccount.id, subledger: apAccount.controlSubledger! };
    const journals: DraftJournal[] = [{
      entityId: req.entityId, effectiveDate: req.date, description: `Netting · ${party.name}`,
      lines: [
        { accountId: apAccount.id, amount: ar, currency: base.currency, partyId: party.id, subledgerRecordId: apItem.id },
        { accountId: arAccount.id, amount: -ar, currency: base.currency, partyId: party.id, subledgerRecordId: arItem.id },
      ],
    }];
    const entity = s.entity(req.entityId)!;
    const fScale = s.currency(entity.functionalCurrency)?.minorScale ?? 2;
    let functional = ar;
    if (base.currency !== entity.functionalCurrency) {
      const r = s.rate(base.currency, entity.functionalCurrency, req.date);
      if (!r) return refusedOne("RATE_MISSING", `No ${base.currency}→${entity.functionalCurrency} rate on or before ${req.date}`);
      functional = convert(ar, s.currency(base.currency)?.minorScale ?? 2, r.rate, fScale);
    }
    const sources = new Map<Id, Working>([[arItem.id, { item: arItem, tx: -ar, functional: -functional }], [apItem.id, { item: apItem, tx: ar, functional }]]);
    const settlements: SettlementDraft[] = [];
    const taxEntries: TaxEntryDraft[] = [];
    for (const [i, r] of rows.entries()) {
      const a = toMinor(r.amount, s.currency(base.currency)?.minorScale ?? 2)!;
      const source = sources.get(r.sign === 1n ? arItem.id : apItem.id)!;
      const openBefore = r.w!.tx;
      const p = pair(s, r.w!, source, a, "netting", laterOf(req.date, r.w!.item.openedOn), `${arItem.id}:${i}`, journals);
      if ("error" in p) return { status: "refused", errors: [{ ...p.error, field: `items.${i}` }] };
      p.settlement.taxJournal = await moveTaxDue(this.store, s, r.w!, a, openBefore, "netting", p.settlement.date, p.settlement.id, journals, taxEntries);
      settlements.push(p.settlement);
    }
    return this.submit(intentOf("netting", req), {
      mode: "post", key: req.key, principalId: req.principalId, source: { type: "netting", id: arItem.id },
      // It posts to both control accounts, so both modules' periods must be open (CLS-1).
      module: "receivables", otherModules: ["payables"],
      journals, openItems: [arItem, apItem], settlements, taxEntries,
    }, [arItem.id, apItem.id], settlements.map((x) => x.id));
  }

  private async workingItems(ids: readonly Id[]): Promise<Map<Id, Working>> {
    if (!ids.length) return new Map();
    const rows: OpenItemBalance[] = await this.store.openItems({ ids });
    return new Map(rows.map((r) => [r.item.id, { item: r.item, tx: r.open, functional: r.openFunctional }]));
  }

  private async submit(intent: string, request: PostingRequest, itemIds: Id[], settlementIds: Id[]): Promise<MoneyResult> {
    // A captured bill whose bank details differ from its supplier's record isn't paid or settled until that is resolved (BNK-5).
    const held = await heldBillProblems(this.store, request);
    if (held.length) return { status: "refused", errors: held };
    const r: PostingResult = await this.engine.submit({ ...request, intentHash: intent, response: { itemIds, settlementIds } });
    return this.answer(r, itemIds, settlementIds);
  }

  /** The engine's result as the service's answer; a replay answers exactly what the original did. */
  private answer(r: PostingResult, itemIds: Id[], settlementIds: Id[]): MoneyResult {
    if (r.status === "posted") {
      return { status: "posted", itemIds: [...(r.response?.itemIds ?? itemIds)], settlementIds: [...(r.response?.settlementIds ?? settlementIds)], journalIds: [...r.journalIds] };
    }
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
  s: LedgerSetup, target: Working, source: Working, a: bigint, type: SettlementType,
  date: IsoDate, seed: string, journals: DraftJournal[], differenceAccountId?: Id,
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
    // The entity's own account (LED-9); the engine refuses any other, except a deposit's document line.
    const own = differenceAccountId === undefined ? realizedFxAccount(s, t.entityId, date) : { accountId: differenceAccountId };
    if ("error" in own) return own;
    const fx = own.accountId;
    if (!s.account(fx)) return { error: { code: "ACCOUNT_REQUIRED", message: "The account for the deposit's rate gap doesn't exist" } };
    differenceJournal = journals.length;
    journals.push({
      entityId: t.entityId, effectiveDate: date, type: "settlement",
      description: differenceAccountId ? "Deposit rate applied to the covered share" : "Realized currency difference",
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

/**
 * The entity's realized currency account, checked when a difference needs it
 * (review of #83). Setup checked it, but the account can change after: made a
 * parent, locked or retired. The posting would then be refused for a reason
 * that names something else, so say what is wrong with the entity's setting.
 */
function realizedFxAccount(s: LedgerSetup, entityId: Id, on: IsoDate): { accountId: Id } | { error: DocumentError } {
  const entity = s.entity(entityId);
  const a = entity?.realizedFxAccountId ? s.account(entity.realizedFxAccountId) : undefined;
  if (!entity || !a) {
    return { error: { code: "REALIZED_FX_ACCOUNT_MISSING", message: "This has a currency difference, and the entity has no realized currency gain and loss account; set one on the entity" } };
  }
  const problem = engineAccountProblem(s, entity, a, on);
  if (problem) {
    return { error: { code: "REALIZED_FX_ACCOUNT_INVALID", message: `The entity's realized currency gain and loss account, ${a.code}, ${problem}; set another on the entity` } };
  }
  return { accountId: a.id };
}

/** A discount or write-off: a journal that opens an offsetting item, and the settlement that pairs it with the target. */
function adjustment(
  s: LedgerSetup, target: Working, a: bigint, accountId: Id, type: "discount" | "write_off",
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
  const r = pair(s, target, w, a, type, date, seed, journals);
  if ("error" in r) return r;
  return { item, settlement: r.settlement };
}

// ---------------------------------------------------------------------------

/**
 * What the caller asked for, as a hash: the method and its request, nothing
 * read from the ledger. The request is hashed in one canonical form, so a
 * retry that means the same thing is the same intent (LED-12): "500.00" and
 * "500" are one amount, and a default left out is the default spelled out.
 */
export function intentOf(method: string, req: unknown): string {
  const canonical = canonicalMoney(req) as Record<string, unknown>;
  for (const [field, value] of Object.entries(INTENT_DEFAULTS[method] ?? {})) canonical[field] ??= value;
  return hashOf({ method: `payments.${method}`, req: canonical });
}

/** Request fields that hold an amount of money, at any depth (`via.amount`, `applications[].discount`). */
const MONEY_FIELDS: ReadonlySet<string> = new Set(["amount", "discount", "bankAmount", "fees", "fee"]);

/** What each method does when a field is left out. Only defaults that read nothing from the ledger or setup. */
const INTENT_DEFAULTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  record: { applications: [] },
  apply: { type: "cash" },
  payout: { fees: "0" },
  chargeback: { fee: "0" },
};

/** An exact decimal in its shortest form; anything else as sent, so a malformed amount never matches a good one. */
export function canonicalDecimal(text: string): string {
  try { return normalizeDecimal(text); } catch { return text; }
}

function canonicalMoney(value: unknown, field?: string): unknown {
  if (typeof value === "string") return field !== undefined && MONEY_FIELDS.has(field) ? canonicalDecimal(value) : value;
  if (Array.isArray(value)) return value.map((v) => canonicalMoney(v, field));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, canonicalMoney(v, k)]));
}

function refusedOne(code: string, message: string, field?: string): MoneyResult {
  return { status: "refused", errors: [{ code, message, field }] };
}

/** Minor units as text with the currency's own decimals, such as 1,000.00 USD, 100,000 JPY or 1.500 BHD. */
export function formatMinor(v: bigint, scale: number): string {
  const neg = v < 0n, a = neg ? -v : v;
  const d = 10n ** BigInt(scale);
  const whole = (a / d).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${whole}${scale > 0 ? `.${(a % d).toString().padStart(scale, "0")}` : ""}`;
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
