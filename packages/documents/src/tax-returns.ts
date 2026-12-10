// Tax returns, filing and remittance (LED-16; documents design, "Return
// periods", "The return", "Filing and remittance").
//
// A return covers one entity's registration for one period: the authority it
// is registered with, and those under it that it files for (LED-16). It is
// prepared for the registration, or, as before registrations, for an entity
// and the authorities named; the same scope is the same return, with the same
// ID. It is built from tax entries, never from account balances:
//   - entries dated in the period, not yet filed, are the period's figures;
//   - earlier entries not yet filed join as adjustments, with their own date;
//   - an entry belongs to one return, once, and filing locks it.
// Filing is a command by a named person that stores the figures as filed.
// The remittance clears the tax accounts for exactly what was filed.
//
// Tax owed back (a return that comes to less than nil) is a receivable from
// the authority. Either its refund is received against it, or the next
// return filed for the same authorities carries the credit: that return's
// amount due is less by it, and settling that return settles both.

import {
  authoritiesFiledBy, hashOf, heldRegistration, inTaxEntryScope, withdrawn,
  type DraftLine, type Id, type IsoDate, type LedgerSetup, type OpenItem, type PostingEngine, type PostingResult, type TaxEntry, type TaxReturn,
} from "@flexy/ledger";
import type { DocumentError } from "./model";
import { formatMinor, toMinor } from "./payments";
import { derivedUuid } from "./ids";
import type { DocumentStore } from "./store";
import { functionalBaseOf } from "./tax";

/** How a problem starts when an old entry's rate can't be found (`file` refuses it as TAX_RATE_MISSING). */
const RATE_MISSING = "No rate: ";

/**
 * What to prepare: a registration's return for a period, or, without one, a
 * return for an entity and the authorities named. Named with a registration,
 * the entity and authorities must be the registration's.
 */
export interface PrepareRequest {
  /** The registration the return is for: its entity's, for the authorities it files for over the period. */
  registrationId?: Id | undefined;
  entityId?: Id | undefined;
  /** The authorities the return covers, such as a state and its cities. */
  authorities?: readonly string[] | undefined;
  from: IsoDate;
  to: IsoDate;
}

/** A return's scope as prepared: its entity, authorities and period, and the registration it is for, if any. */
export interface ReturnScope {
  registrationId?: Id | undefined;
  entityId: Id;
  authorities: readonly string[];
  from: IsoDate;
  to: IsoDate;
}

/**
 * One of a registration's return periods, and whether returns filed it: open
 * until filed returns of its entity for the registration's authority cover
 * each of its days, whatever way they were prepared. A prepared return isn't
 * kept, so "prepared" isn't a state here: prepare() runs its checks each time.
 */
export interface ReturnPeriod {
  from: IsoDate;
  to: IsoDate;
  status: "open" | TaxReturn["status"];
  /** The filed returns for the registration's authority that cover any of its days, earliest first. */
  returnIds?: readonly Id[] | undefined;
}

export interface ReturnLine {
  entry: TaxEntry;
  /** The tax as posted, in the entity's currency: negative is owed to the authority. */
  functional: bigint;
  /** The base in the entity's currency, signed as posted: what the entry stored, or worked out for an older row. */
  functionalBase: bigint;
  /** Set when the entry belongs to an earlier period: an adjustment. */
  adjustmentFor?: IsoDate | undefined;
  /** For a reported (zero-rated or exempt) entry: the return's authorities that haven't had it, which this return reports it to. */
  authorities?: readonly string[] | undefined;
}

export interface PreparedReturn {
  status: "prepared";
  id: Id;
  request: ReturnScope;
  /** The entries this return files and locks. */
  lines: ReturnLine[];
  /** Zero-rated and exempt entries it reports in its figures without locking them: they carry no tax. */
  reported: ReturnLine[];
  /**
   * Earlier returns for the same authorities that were owed back, with no refund received and not
   * carried yet: this return carries their credit, a positive amount each.
   */
  carried: { returnId: Id; credit: bigint }[];
  /**
   * Tax owed less tax recoverable, less any credit carried from earlier returns, in the entity's
   * currency. Negative means the authority owes the business.
   */
  amountDue: bigint;
  /** Sales and purchase bases and tax by kind and component, and by return box. */
  figures: Record<string, string>;
  /** Check 1: every tax account equals its unremitted entries (CLS-11). Empty when it holds. */
  problems: string[];
}

export interface FileRequest {
  prepared: PreparedReturn;
  principalId: Id;
  filedOn: IsoDate;
  /** The authority's reference for the filing. */
  reference?: string | undefined;
}

export interface RemitRequest {
  key: string;
  principalId: Id;
  returnId: Id;
  date: IsoDate;
  /** The bank, or payments in transit with `partyId` for the authority. */
  viaAccountId: Id;
  partyId?: Id | undefined;
  /** A filing allowance the authority lets the filer keep, as a fraction such as "0.005". */
  allowanceRate?: string | undefined;
  allowanceAccountId?: Id | undefined;
}

/** The authority's refund of a return that was owed back, received into the bank or payments in transit. */
export interface RefundRequest {
  key: string;
  principalId: Id;
  returnId: Id;
  date: IsoDate;
  viaAccountId: Id;
  partyId?: Id | undefined;
}

/** A refusal names the waiting proposal when an AI agent's filing of the same return holds it (TAX_RETURN_PROPOSED). */
export type TaxResultOf<T> = T | { status: "refused"; errors: DocumentError[]; proposalId?: Id | undefined } | { status: "proposed"; proposalId: Id };

export class TaxReturnService {
  constructor(private readonly store: DocumentStore, private readonly engine: PostingEngine) {}

  /** Builds a return from the tax entries. Read-only: nothing is locked until it is filed. */
  async prepare(req: PrepareRequest): Promise<PreparedReturn | { status: "refused"; errors: DocumentError[] }> {
    const b = await this.build(req);
    return "prepared" in b ? b.prepared : b;
  }

  /** The return as the ledger gives it now, with how many tax entries it was built from and what stops it being filed. */
  private async build(asked: PrepareRequest): Promise<Built | { status: "refused"; errors: DocumentError[] }> {
    if (asked.from > asked.to) return { status: "refused", errors: [{ code: "TAX_RETURN_INVALID", message: "The period ends before it starts", field: "to" }] };
    const s = await this.store.setup();
    const req = scopeOf(s, asked);
    if ("code" in req) return { status: "refused", errors: [req] };
    const entries = await this.store.taxEntriesForEntity(req.entityId);
    const returns = await this.store.taxReturnsForEntity(req.entityId);
    const filedIn = new Map(returns.flatMap((r) => r.entryIds.map((id) => [id, r] as const)));
    const alreadyReported = await this.store.reportedTaxEntries(req.entityId);
    const groupOf = baseGroups(entries);
    // Documents whose code one of these authorities taxes on the invoice: those entries report
    // the base, so tax that falls due on payment doesn't report it again. An entry filed in a
    // return that didn't cover all of this return's authorities doesn't count: the others never
    // saw that base (#63).
    const covers = (r: TaxReturn) => req.authorities.every((a) => r.authorities.includes(a));
    // A component a certificate exempts charges nothing on the invoice, so it reports no base there (DOC-22).
    const onInvoice = new Set(entries.filter((e) => e.componentId && e.authority && req.authorities.includes(e.authority) && e.kind !== "exempt"
      && !e.notYetDue && !groupOf(e)?.startsWith("due:") && (!filedIn.has(e.id) || covers(filedIn.get(e.id)!))).map(docCodeOf));
    // The same for each authority on its own (#63): an authority's tax due on payment reports the base to
    // it unless that authority itself taxes the document's code on the invoice, in an entry it has had or
    // will have (not filed yet, or filed in a return it was on).
    const onInvoiceBy = new Map(req.authorities.map((a) => [a, new Set(entries.filter((e) => e.componentId && e.authority === a && e.kind !== "exempt"
      && !e.notYetDue && !groupOf(e)?.startsWith("due:") && (!filedIn.has(e.id) || filedIn.get(e.id)!.authorities.includes(a))).map(docCodeOf))] as const));
    // Zero-rated and exempt entries from before an authority's registration aren't adjustments (#63).
    // A registration's return takes them from the day it starts (LED-16). Named without one, the
    // authority is taken to start at its first return, or at its first entry if that is earlier: tax
    // charged then shows it was registered, so a zero-rated sale of the same day is reported like the
    // taxed one, which always joins.
    const registeredFrom = req.registrationId === undefined ? undefined : s.taxRegistration(req.registrationId)!.validFrom;
    const firstFrom = new Map(req.authorities.map((a) => [a, registeredFrom ?? [
      ...returns.filter((r) => r.authorities.includes(a)).map((r) => r.from),
      ...entries.filter((e) => e.authority === a && !e.notYetDue).map((e) => e.taxDate),
    ].reduce((d, x) => (x < d ? x : d), req.from)]));
    const lines: ReturnLine[] = [];
    const reported: ReturnLine[] = [];
    const issues: DocumentError[] = [];
    const baseProblems: string[] = [];
    for (const e of entries) {
      if (!e.authority) {
        // Zero-rated and exempt sales and purchases name no authority and carry no tax, so no
        // return locks them: each return reports those its authorities haven't reported yet,
        // earlier ones as adjustments, so returns filed separately per authority all show them.
        if (e.taxDate > req.to) continue;
        const by = alreadyReported.get(e.id);
        const want = req.authorities.filter((a) => !by?.has(a) && e.taxDate >= firstFrom.get(a)!);
        if (!want.length) continue;
        // Never twice to one authority (LED-16): on a combined return an entry goes only to the
        // authorities still missing it, and each authority's own figures carry exactly those.
        reported.push({ entry: e, functional: 0n, functionalBase: await this.functionalBase(s, e, baseProblems), adjustmentFor: e.taxDate < req.from ? e.taxDate : undefined, authorities: want });
        continue;
      }
      // Tax not yet due waits for its payment; the settlement's own entry joins the return.
      if (!req.authorities.includes(e.authority) || filedIn.has(e.id) || e.taxDate > req.to || e.notYetDue) continue;
      lines.push({ entry: e, functional: await this.functionalTax(e), functionalBase: await this.functionalBase(s, e, baseProblems), adjustmentFor: e.taxDate < req.from ? e.taxDate : undefined });
    }
    const id = returnIdOf(req);
    // "Less any credit carried from the last return": every return for these same authorities
    // that was owed back, has had no refund, and that no filed return has carried yet (#36 M3).
    const taken = new Set(returns.flatMap((r) => r.carriedReturnIds ?? []));
    const carried = returns
      .filter((r) => r.id !== id && r.status === "filed" && r.amountDue < 0n && !taken.has(r.id) && sameAuthorities(r.authorities, req.authorities))
      .map((r) => ({ returnId: r.id, credit: -r.amountDue }));
    const credit = carried.reduce((t, c) => t + c.credit, 0n);
    const amountDue = -lines.reduce((t, l) => t + l.functional, 0n) - credit;
    const figures = figuresOf([...lines, ...reported], onInvoice, groupOf, req.authorities.length > 1 ? onInvoiceBy : undefined);
    if (carried.length) figures["credit.carried"] = String(credit);
    issues.unshift(...(await this.tieOut(s, req.entityId)).map((message) => ({ code: "TAX_TIE_OUT", message })), ...baseProblems.map((message) => ({ code: "TAX_RATE_MISSING", message })));
    return {
      prepared: { status: "prepared", id, request: req, lines, reported, carried, amountDue, figures, problems: issues.map((i) => i.message) },
      entryCount: entries.filter((e) => inTaxEntryScope(e, { entityId: req.entityId, to: req.to, authorities: req.authorities })).length, issues,
    };
  }

  /**
   * Files a prepared return: stores the figures as filed and locks its
   * entries (LED-16). Refused if check 1 fails, or if any entry was filed
   * elsewhere since it was prepared.
   */
  async file(req: FileRequest): Promise<TaxResultOf<{ status: "filed"; taxReturn: TaxReturn }>> {
    // The intent is what the person asked to file: this return, with these figures, on this day
    // (LED-12). The rest of the prepared copy (its lines, its problems) is rebuilt from the ledger
    // below, so a retry sent with a freshly prepared copy of the same figures replays (#61).
    const intent = hashOf({
      event: "tax.return.file", id: req.prepared.id, amountDue: String(req.prepared.amountDue), figures: req.prepared.figures,
      principalId: req.principalId, filedOn: req.filedOn, reference: req.reference ?? null,
    });
    const key = `tax-return:${req.prepared.id}:file`;
    // A retry is answered from the key first (LED-12).
    const prior = await this.engine.replayOf("natural", key, intent);
    if (prior?.status === "posted") return { status: "filed", taxReturn: (await this.store.loadTaxReturn(req.prepared.id))! };
    const filed = await this.store.loadTaxReturn(req.prepared.id);
    if (prior && !filed) {
      // An AI agent's filing of this return is waiting: a person decides on it rather than filing over it.
      const waiting = prior.status === "refused" ? await this.store.waitingProposalId("natural", key) : undefined;
      if (waiting) {
        return { status: "refused", proposalId: waiting, errors: [{ code: "TAX_RETURN_PROPOSED", message: "An AI agent's filing of this return is waiting for approval; approve it before filing again", field: "prepared" }] };
      }
      return notPosted(prior); // the proposal's replay, or a conflict
    }
    if (filed) return prior ? refused("TAX_RETURN_FILED", "That return is already filed", "prepared") : this.filedAlready(req.prepared.id, key, intent);
    // What is filed is what the ledger gives now, never the caller's copy (#36 M4): prepare
    // again and refuse if anything the person saw has changed, or if check 1 fails now.
    const built = await this.build(req.prepared.request);
    if (!("prepared" in built)) return built;
    const p = built.prepared;
    // A twin of this very request may have filed it since the first look, and then this copy
    // no longer matches (#92). Look again after preparing, so a filing it saw is found, before
    // calling the copy stale. A twin that files after this is replayed by the engine, under its
    // lock, from the request key.
    if (await this.store.loadTaxReturn(p.id)) return this.filedAlready(p.id, key, intent);
    if (signature(p) !== signature(req.prepared)) {
      return refused("TAX_RETURN_STALE", "The return has changed since it was prepared; prepare it again and check the figures", "prepared");
    }
    if (built.issues.length) return { status: "refused", errors: built.issues };
    // Reported entries that go to fewer than all of the return's authorities.
    const partly = p.reported.filter((l) => l.authorities && l.authorities.length < p.request.authorities.length);
    const taxReturn: TaxReturn = {
      id: p.id, entityId: p.request.entityId, registrationId: p.request.registrationId, authorities: p.request.authorities, from: p.request.from, to: p.request.to, status: "filed",
      entryIds: p.lines.map((l) => l.entry.id), reportedEntryIds: p.reported.length ? p.reported.map((l) => l.entry.id).sort() : undefined,
      reportedAuthorities: partly.length ? Object.fromEntries(partly.map((l) => [l.entry.id, [...l.authorities!].sort()] as const).sort(([a], [b]) => (a < b ? -1 : 1))) : undefined,
      amountDue: p.amountDue, figures: p.figures, filedBy: req.principalId, filedOn: req.filedOn, reference: req.reference,
      carriedReturnIds: p.carried.length ? p.carried.map((c) => c.returnId) : undefined,
    };
    const r = await this.engine.submit({
      mode: "post", key, keyScope: "natural", principalId: req.principalId, intentHash: intent,
      source: { type: "tax.return.file", id: p.id }, module: "tax", journals: [],
      // The engine files it only if the entity's tax entries are still the ones it was built from:
      // under its lock for a person, and again when a person approves an AI agent's proposal (#63).
      taxReturn: { action: "file", taxReturn, taxEntryCount: built.entryCount },
    });
    if (r.status === "posted") return { status: "filed", taxReturn };
    return notPosted(r);
  }

  /** A filed return: a twin of this very request replays it; anyone else is told it is filed, not that their copy is stale. */
  private async filedAlready(id: Id, key: string, intent: string): Promise<TaxResultOf<{ status: "filed"; taxReturn: TaxReturn }>> {
    const again = await this.engine.replayOf("natural", key, intent);
    if (again?.status === "posted") return { status: "filed", taxReturn: (await this.store.loadTaxReturn(id))! };
    return refused("TAX_RETURN_FILED", "That return is already filed", "prepared");
  }

  /**
   * A registration's return periods through the one holding `through` (LED-16;
   * documents design, "Return periods"): calendar months, quarters, half years
   * or years by its filing frequency, the first from the day it starts and the
   * last to the day it ends. Each is open, or filed or paid by the returns
   * that cover it (ReturnPeriod). A return can still be prepared for any
   * period the registration covers; this is the calendar a screen offers.
   */
  async periods(registrationId: Id, through: IsoDate): Promise<ReturnPeriod[] | { status: "refused"; errors: DocumentError[] }> {
    const s = await this.store.setup();
    const reg = s.taxRegistration(registrationId);
    if (!reg) return refused("TAX_RETURN_INVALID", "No such registration", "registrationId");
    const months = reg.filingFrequency === undefined ? undefined : PERIOD_MONTHS[reg.filingFrequency];
    if (months === undefined) return refused("TAX_RETURN_INVALID", "Record how often this registration files first", "registrationId");
    // Every filed return of the entity for the registration's authority counts, whatever way it was prepared.
    const filed = (await this.store.taxReturnsForEntity(reg.entityId)).filter((r) => r.authorities.includes(reg.authority))
      .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
    const last = reg.validTo !== undefined && reg.validTo < through ? reg.validTo : through;
    const out: ReturnPeriod[] = [];
    for (let from = reg.validFrom; from <= last && !withdrawn(reg);) {
      const end = periodEnd(from, months);
      const to = reg.validTo !== undefined && reg.validTo < end ? reg.validTo : end;
      const overlapping = filed.filter((r) => r.from <= to && r.to >= from);
      // Filed when the returns that overlap it leave none of its days out; paid when each of them is.
      let day = from;
      for (const r of overlapping) if (r.from <= day && r.to >= day) day = nextDay(r.to);
      const status = day <= to ? "open" : overlapping.every((r) => r.status === "paid") ? "paid" : "filed";
      out.push({ from, to, status, ...(overlapping.length ? { returnIds: overlapping.map((r) => r.id) } : {}) });
      from = nextDay(to);
    }
    return out;
  }

  /**
   * Releases the remittance for a filed return: every tax account is
   * cleared by exactly what the return filed on it, less any filing
   * allowance, which is other income (the design's example). A return that
   * carried earlier credits pays its amount due, which is already less by
   * them, and clears their entries too: they are settled with it. A return
   * that came to exactly nil is closed the same way, with nothing paid.
   */
  async remit(req: RemitRequest): Promise<TaxResultOf<{ status: "posted"; journalIds: Id[] }>> {
    return this.settle("tax.return.remit", req);
  }

  /**
   * Records the authority's refund of a return that was owed back ("a refund
   * is received against it"): the bank is debited and the tax accounts are
   * cleared by what the return filed. Refused once a later return has
   * carried the credit instead.
   */
  async refund(req: RefundRequest): Promise<TaxResultOf<{ status: "posted"; journalIds: Id[] }>> {
    return this.settle("tax.return.refund", req);
  }

  private async settle(event: "tax.return.remit" | "tax.return.refund", req: RemitRequest): Promise<TaxResultOf<{ status: "posted"; journalIds: Id[] }>> {
    // A retry is answered from its key before the checks below, which a twin that paid first would fail (LED-12).
    const intent = hashOf({ event, req });
    const prior = await this.engine.replayOf(req.principalId, req.key, intent);
    if (prior) return answerOf(prior);
    const r = await this.settleNow(event, req, intent);
    if (r.status !== "refused") return r;
    // A twin may have paid it between that look and the checks: ask again, exactly.
    const twin = await this.engine.replayOf(req.principalId, req.key, intent);
    return twin ? answerOf(twin) : r;
  }

  private async settleNow(event: "tax.return.remit" | "tax.return.refund", req: RemitRequest, intent: string): Promise<TaxResultOf<{ status: "posted"; journalIds: Id[] }>> {
    const refund = event === "tax.return.refund";
    const s = await this.store.setup();
    const ret = await this.store.loadTaxReturn(req.returnId);
    if (!ret) return refused("TAX_RETURN_INVALID", "No such return", "returnId");
    if (ret.status !== "filed") return refused("TAX_RETURN_INVALID", "That return is already paid", "returnId");
    const returns = new Map((await this.store.taxReturnsForEntity(ret.entityId)).map((r) => [r.id, r]));
    if ([...returns.values()].some((r) => r.carriedReturnIds?.includes(ret.id))) {
      return refused("TAX_RETURN_INVALID", "That return's credit was carried into a later return, which settles it", "returnId");
    }
    if (!refund && ret.amountDue < 0n) {
      return refused("TAX_RETURN_INVALID", "Nothing is due: the authority owes this. Record its refund when it arrives, or the credit carries into the next return", "returnId");
    }
    if (refund && ret.amountDue >= 0n) return refused("TAX_RETURN_INVALID", "The authority owes nothing on that return", "returnId");
    const via = s.account(req.viaAccountId);
    if (!via) return refused("ACCOUNT_REQUIRED", "Choose the bank or payments in transit", "viaAccountId");
    if (via.controlSubledger && !req.partyId) return refused("PARTY_REQUIRED", "Name the authority as a party to pay it through payments in transit", "partyId");
    const entity = s.entity(ret.entityId)!;

    // The returns whose credit this one carried, directly or through another: settled with it.
    const settled = [ret];
    for (let i = 0; i < settled.length; i++) {
      for (const id of settled[i]!.carriedReturnIds ?? []) {
        const c = returns.get(id);
        if (c && !settled.includes(c)) settled.push(c);
      }
    }
    // What they filed, per tax account.
    const byAccount = new Map<Id, bigint>();
    const entries = new Map((await this.store.taxEntriesForEntity(ret.entityId)).map((e) => [e.id, e]));
    for (const id of settled.flatMap((r) => r.entryIds)) {
      const e = entries.get(id)!;
      if (!e.journalId) continue;
      const line = (await this.store.loadJournal(e.journalId))!.lines.find((l) => l.lineNo === e.lineNo)!;
      byAccount.set(line.accountId, (byAccount.get(line.accountId) ?? 0n) + line.functionalAmount);
    }
    let allowance = 0n;
    if (req.allowanceRate !== undefined) {
      const rate = toMinor(req.allowanceRate, 12);
      if (rate === undefined || rate < 0n || !req.allowanceAccountId || !s.account(req.allowanceAccountId)) {
        return refused("TAX_RETURN_INVALID", "Give the allowance as a fraction, such as 0.005, and the account it posts to", "allowanceRate");
      }
      allowance = roundHalfAway(ret.amountDue * rate, 10n ** 12n);
    }
    const lines: DraftLine[] = [...byAccount].filter(([, v]) => v !== 0n)
      .map(([accountId, v]) => ({ accountId, amount: -v, currency: entity.functionalCurrency, description: refund ? "Tax refunded" : "Tax remitted" }));
    if (allowance) lines.push({ accountId: req.allowanceAccountId!, amount: -allowance, currency: entity.functionalCurrency, description: "Filing allowance" });
    // Positive is paid to the authority; negative is its refund coming in.
    const pay = ret.amountDue - allowance;
    const items: OpenItem[] = [];
    if (pay !== 0n) {
      const viaLine: DraftLine = { accountId: via.id, amount: -pay, currency: entity.functionalCurrency, partyId: req.partyId };
      if (via.controlSubledger) {
        const item: OpenItem = {
          id: derivedUuid(`tax-remit:${ret.id}`), entityId: ret.entityId, partyId: req.partyId!, controlAccountId: via.id,
          subledger: via.controlSubledger, currency: entity.functionalCurrency, openedOn: req.date, kind: "in_transit", reference: ret.reference,
        };
        items.push(item);
        viaLine.subledgerRecordId = item.id;
      }
      lines.push(viaLine);
    }
    const carriedReturnIds = settled.slice(1).map((r) => r.id).sort();
    const r = await this.engine.submit({
      mode: "post", key: req.key, principalId: req.principalId, intentHash: intent, source: { type: event, id: ret.id }, module: "tax",
      // A return that came to nil with nothing left on any tax account has nothing to post: it is only closed.
      journals: lines.length ? [{ entityId: ret.entityId, effectiveDate: req.date, description: `Tax ${refund ? "refund" : "remittance"} ${ret.from} to ${ret.to}`, lines }] : [],
      openItems: items,
      taxReturn: { action: "remit", returnId: ret.id, entityId: ret.entityId, carriedReturnIds: carriedReturnIds.length ? carriedReturnIds : undefined },
    });
    return answerOf(r);
  }

  private async functionalTax(e: TaxEntry): Promise<bigint> {
    if (!e.journalId) return 0n;
    return (await this.store.loadJournal(e.journalId))?.lines.find((l) => l.lineNo === e.lineNo)?.functionalAmount ?? 0n;
  }

  /**
   * An entry's base in the entity's currency (#36 M5): what the engine stored
   * with it, or, for a row from before that was stored, what its own posting's
   * rate gives (`functionalBaseOf`). With no rate to be found the base can't
   * be stated, and the return says so instead of filing.
   */
  private async functionalBase(s: LedgerSetup, e: TaxEntry, problems: string[]): Promise<bigint> {
    const base = await functionalBaseOf(this.store, s, e);
    if (base !== undefined) return base;
    const home = s.entity(e.entityId)?.functionalCurrency ?? "";
    problems.push(`${RATE_MISSING}A ${e.taxCode} entry dated ${e.taxDate} is in ${e.currency}, and the rate it posted at can't be found to state its base in ${home}`);
    return 0n;
  }

  /** Check 1: every tax account equals its unremitted tax entries. */
  private async tieOut(s: LedgerSetup, entityId: Id): Promise<string[]> {
    const entries = await this.store.taxEntriesForEntity(entityId);
    const paid = await this.store.paidTaxEntryIds(entityId);
    const unremitted = new Map<Id, bigint>();
    for (const e of entries) {
      if (!e.journalId) continue;
      const line = (await this.store.loadJournal(e.journalId))!.lines.find((l) => l.lineNo === e.lineNo)!;
      if (!paid.has(e.id)) unremitted.set(line.accountId, (unremitted.get(line.accountId) ?? 0n) + line.functionalAmount);
      else unremitted.set(line.accountId, unremitted.get(line.accountId) ?? 0n);
    }
    const problems: string[] = [];
    const fc = s.entity(entityId)?.functionalCurrency ?? "";
    const money = (v: bigint) => `${formatMinor(v, s.currency(fc)?.minorScale ?? 2)} ${fc}`;
    for (const [accountId, v] of unremitted) {
      const balance = await this.store.accountBalance(entityId, accountId);
      if (balance !== v) problems.push(`${s.account(accountId)?.name ?? accountId} holds ${money(balance)}, but its unremitted tax entries come to ${money(v)}`);
    }
    return problems;
  }
}

interface Built {
  prepared: PreparedReturn;
  /** How many tax entries in its scope (`TaxEntryScope`) there were when this was built. */
  entryCount: number;
  /** What stops it being filed, with a code each; `prepared.problems` holds the messages. */
  issues: DocumentError[];
}

/**
 * Each entry's base group. Entries written since groups were stored
 * (migration 0017) carry theirs. Older component entries are grouped here
 * the way they would have been: the components of one code on one document
 * in one posting share a base, told apart by direction and by the base
 * itself; tax that fell due on payment (its posting also clears the same
 * component from not-yet-due) is marked "due:". Older entries with no
 * component (zero-rated, exempt) count one by one, as they always did.
 */
function baseGroups(entries: readonly TaxEntry[]): (e: TaxEntry) => string | undefined {
  const pendingKey = (e: TaxEntry) => `${e.postingId}|${e.documentId ?? ""}|${e.taxCode}|${e.componentId ?? ""}`;
  const pending = new Set(entries.filter((e) => e.notYetDue).map(pendingKey));
  return (e) => {
    if (e.baseGroup !== undefined || !e.componentId) return e.baseGroup;
    const due = !e.notYetDue && pending.has(pendingKey(e));
    return `${due ? "due:" : ""}legacy:${e.postingId}|${e.documentId ?? ""}|${e.taxCode}|${e.direction}|${e.base}`;
  };
}

/**
 * Bases and tax by direction and kind, by component, and by the authority's own boxes. On a
 * combined return (`onInvoiceBy` given) also each authority's own bases.
 */
function figuresOf(
  lines: readonly ReturnLine[], onInvoice: ReadonlySet<string>, groupOf: (e: TaxEntry) => string | undefined,
  onInvoiceBy: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): Record<string, string> {
  const f = new Map<string, bigint>();
  const add = (k: string, v: bigint) => f.set(k, (f.get(k) ?? 0n) + v);
  // Every component of a tax code carries the same base (State and City both
  // tax the same 1,000.00 of sales). The entries that share a base are given one
  // group when they are written, and each group's base counts once, in each
  // base box once too. Tax that fell due on payment is a group per payment,
  // unless one of the return's authorities taxes the document's code on the
  // invoice (`onInvoice`: an entry not yet filed, or filed in a return that
  // covered all of this one's authorities): that entry reports the base. Entries written before groups
  // were stored get the group they would have had (`baseGroups`).
  const counted = new Set<string>();
  const boxed = new Set<string>();
  // A base a certificate exempts from one authority's tax, which another of the return's authorities taxes, counts
  // once in the totals, as taxable; the exempt authority's own line still shows it as exempt (DOC-22).
  const charged = new Set(lines.filter(({ entry: e }) => e.componentId && e.kind === "taxable").map(({ entry: e }) => docCodeOf(e)));
  const reportsBase = (e: TaxEntry) => {
    if (e.direction === "self_assessed_input") return false;
    if (e.componentId && e.kind === "exempt" && charged.has(docCodeOf(e))) return false;
    const group = groupOf(e);
    if (group === undefined) return true;
    if (group.startsWith("due:") && onInvoice.has(docCodeOf(e))) return false;
    if (counted.has(group)) return false;
    counted.add(group);
    return true;
  };
  // Per authority on a combined return (#63): each authority is shown the base its own tax is charged
  // on, each group once, and its tax due on payment only where it doesn't take the base from the invoice.
  // So a base reaches an authority with its tax: State's with the invoice, City's with the payment.
  const countedFor = new Map<string, Set<string>>();
  const reportsBaseTo = (a: string, e: TaxEntry) => {
    if (e.direction === "self_assessed_input") return false;
    const group = groupOf(e);
    if (group === undefined) return true;
    if (group.startsWith("due:") && onInvoiceBy?.get(a)?.has(docCodeOf(e))) return false;
    const seen = countedFor.get(a) ?? new Set<string>();
    countedFor.set(a, seen);
    if (seen.has(group)) return false;
    seen.add(group);
    return true;
  };
  for (const { entry: e, functional, functionalBase, adjustmentFor, authorities } of lines) {
    const side = e.direction === "sales" ? "sales" : "purchases";
    // In the entity's currency, like the tax (#36 M5). Sales bases are credits; show them as positive sales.
    const base = e.direction === "sales" ? -functionalBase : functionalBase;
    if (reportsBase(e)) {
      add(`${side}.base.${e.kind}`, base);
      // A zero-rated or exempt base, per authority it is reported to: on a combined return each
      // authority's own line carries exactly the bases it hasn't had. The line above counts the entry once.
      if (authorities && onInvoiceBy) for (const a of authorities) add(`${side}.base.${e.kind}.${a}`, base);
    }
    if (onInvoiceBy && e.authority && reportsBaseTo(e.authority, e)) add(`${side}.base.${e.kind}.${e.authority}`, base);
    if (e.componentId) add(`${side}.tax.${e.authority}.${e.componentId}`, -functional);
    if (adjustmentFor) add("adjustments", -functional);
    if (e.boxes?.base && e.direction !== "self_assessed_input") {
      const k = `${e.boxes.base}|${groupOf(e) ?? e.id}`;
      if (!boxed.has(k)) { boxed.add(k); add(`box.${e.boxes.base}`, base); }
    }
    if (e.boxes?.tax) add(`box.${e.boxes.tax}`, -functional);
  }
  return Object.fromEntries([...f].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, String(v)]));
}

/** A document's tax code and direction, the scope in which a component due on the invoice reports the base. */
function docCodeOf(e: TaxEntry): string {
  return `${e.documentId ?? ""}|${e.taxCode}|${e.direction}`;
}

/**
 * The scope a request names (LED-16). A registration gives its entity and the
 * authorities it files for over the period; a return for it starts no earlier
 * than the registration. Without one, the entity and authorities named, each
 * authority once: a repeated one would file and report twice under one return.
 */
function scopeOf(s: LedgerSetup, req: PrepareRequest): ReturnScope | DocumentError {
  const invalid = (message: string, field: string): DocumentError => ({ code: "TAX_RETURN_INVALID", message, field });
  if (req.registrationId !== undefined) {
    const reg = s.taxRegistration(req.registrationId);
    if (!reg) return invalid("No such registration", "registrationId");
    if (withdrawn(reg)) return invalid("That registration was withdrawn: it was never in force", "registrationId");
    if (req.from < reg.validFrom) return invalid(`The registration starts on ${reg.validFrom}; its returns start on or after that day`, "from");
    if (reg.validTo !== undefined && req.to > reg.validTo) return invalid(`The registration ended on ${reg.validTo}; its returns end on or before that day`, "to");
    const authorities = authoritiesFiledBy(s, reg, req.from, req.to);
    if (req.entityId !== undefined && req.entityId !== reg.entityId) return invalid("That registration belongs to another entity", "entityId");
    if (req.authorities !== undefined && !sameAuthorities([...new Set(req.authorities)], authorities)) {
      return invalid(`That registration files for ${authorities.join(", ")} over this period`, "authorities");
    }
    return { registrationId: reg.id, entityId: reg.entityId, authorities, from: req.from, to: req.to };
  }
  if (req.entityId === undefined) return invalid("Name the registration this return is for", "registrationId");
  if (!req.authorities?.length) return invalid("Name the authorities this return covers", "authorities");
  // Named this way while screens move to registrations: only for authorities the entity holds or held a registration covering.
  const unheld = req.authorities.filter((a) => !heldRegistration(s, req.entityId!, a));
  if (unheld.length) return invalid(`${s.entity(req.entityId)?.name ?? "The entity"} holds no registration covering ${unheld.join(", ")}`, "authorities");
  return { entityId: req.entityId, authorities: [...new Set(req.authorities)], from: req.from, to: req.to };
}

/** A return's ID: the same entity, authorities and period are the same return, whichever way it was prepared. */
function returnIdOf(scope: Pick<ReturnScope, "entityId" | "authorities" | "from" | "to">): Id {
  return derivedUuid(`tax-return:${scope.entityId}:${[...scope.authorities].sort().join(",")}:${scope.from}:${scope.to}`);
}

/** How many months each filing frequency's periods last; they start in January. */
const PERIOD_MONTHS: Readonly<Record<string, number>> = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };

/** The last day of the calendar month, quarter, half year or year that holds a date. */
function periodEnd(date: IsoDate, months: number): IsoDate {
  const d = new Date(`${date}T00:00:00Z`);
  const endMonth = d.getUTCMonth() - (d.getUTCMonth() % months) + months;
  return new Date(Date.UTC(d.getUTCFullYear(), endMonth, 0)).toISOString().slice(0, 10);
}

function nextDay(date: IsoDate): IsoDate {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** What a person checks on a prepared return: its entries, what it reports, the credit it carries, the amount due and the figures. */
function signature(p: PreparedReturn): string {
  const line = (l: ReturnLine) => [l.entry.id, String(l.functional), l.adjustmentFor ?? "", (l.authorities ?? []).join(",")];
  return JSON.stringify([p.id, p.lines.map(line), (p.reported ?? []).map(line), (p.carried ?? []).map((c) => [c.returnId, String(c.credit)]), String(p.amountDue), p.figures]);
}

function sameAuthorities(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/** The engine's result as the service's answer. */
function answerOf(r: PostingResult): { status: "posted"; journalIds: Id[] } | NotPosted {
  return r.status === "posted" ? { status: "posted", journalIds: [...r.journalIds] } : notPosted(r);
}

type NotPosted = { status: "proposed"; proposalId: Id } | { status: "refused"; errors: DocumentError[] };

function notPosted(r: PostingResult): NotPosted {
  if (r.status === "proposed") return { status: "proposed", proposalId: r.proposalId };
  return { status: "refused", errors: r.status === "refused" ? r.errors.map((e) => ({ code: e.code, message: e.message })) : [] };
}

function roundHalfAway(n: bigint, d: bigint): bigint {
  const q = n / d, r = n % d;
  return (r < 0n ? -r : r) * 2n >= d ? (n < 0n ? q - 1n : q + 1n) : q;
}

function refused(code: string, message: string, field?: string) {
  return { status: "refused" as const, errors: [{ code, message, field }] };
}
