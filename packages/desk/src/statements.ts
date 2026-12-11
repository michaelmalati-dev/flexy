// Statements and the Books overview: what the ledger says, read and summed on
// read, never stored (decision 24 in the status doc).
//
//   Profit and loss  revenue and expense accounts over a date range, against the
//                    period before it (the same days of the month before for a
//                    month, the year before for a year, else the same number of
//                    days just before).
//   Balance sheet    every asset, liability and equity account up to a date, with
//                    profit not yet closed shown as "Profit this year" and
//                    "Profit in earlier years", and a check that it balances.
//   Cash flow        what moved the operating account over the range, sorted by
//                    what the other side of each journal was (customers,
//                    suppliers, the card, people paid back, the owner), with the
//                    opening and closing cash.
//   Account lines    every journal line on one account over a range, with the
//                    balance before and a running balance: the drill-down behind
//                    each number.
//
// Everything reads posted journal lines in the base layer of Taper's entity in
// one read-only transaction. Nothing here writes, so it never goes near the
// posting engine; budgets are out of the books scope, so no budget column.

import { realDay } from "./clock";
import type { SqlClient, SqlPool } from "@flexy/db";
import type { DeskUser } from "./auth";
import type { DeskBills } from "./bills";
import { BooksCore, DAY, daysBetween, fail, uuidOf, type BooksSettings } from "./books";
import type { DeskCollections } from "./collections";
import type { DeskExpenses } from "./expenses";
import type { LedgerLink } from "./ledger-link";

export type AccountKind = "asset" | "liability" | "equity" | "revenue" | "expense";
export interface StatementLine {
  accountId: string; code: string; name: string; cents: number; priorCents: number;
  /** The account in each of the six months to the end of the range, oldest first (the last one only up to `to`): "Last 6 months". */
  months: number[];
}
export interface ProfitAndLoss {
  from: string; to: string; priorFrom: string; priorTo: string;
  /** The first day of each of those six months. */
  months: string[];
  revenue: StatementLine[]; expenses: StatementLine[];
  revenueCents: number; priorRevenueCents: number;
  expenseCents: number; priorExpenseCents: number;
  profitCents: number; priorProfitCents: number;
}
export interface BalanceLine { accountId: string; code: string; name: string; cents: number }
export interface BalanceSheet {
  asOf: string;
  assets: BalanceLine[]; liabilities: BalanceLine[]; equity: BalanceLine[];
  /** Revenue less expenses from the start of the year to the date, not yet closed into equity. */
  profitThisYearCents: number;
  /** Revenue less expenses before this year, not yet closed into equity. */
  profitEarlierCents: number;
  totalAssetsCents: number; totalLiabilitiesCents: number; totalEquityCents: number;
  balanced: boolean;
}
export type CashGroup = "customers" | "suppliers" | "card" | "people" | "owner" | "other";
export interface CashFlow {
  /** The operating account, for the drill-down. */
  accountId: string;
  from: string; to: string;
  openingCents: number; closingCents: number;
  groups: { id: CashGroup; label: string; inCents: number; outCents: number }[];
  inCents: number; outCents: number;
  /** Opening plus what came in less what went out equals closing. */
  ties: boolean;
}
export interface Statements { today: string; profitAndLoss: ProfitAndLoss; balanceSheet: BalanceSheet; cashFlow: CashFlow }

export interface AccountLine {
  date: string;
  journalId: string;
  journalNo: number;
  /** What posted it: an invoice or bill number, or "Money in" or "Money out". */
  what: string;
  reversal: boolean;
  partyName: string | null;
  description: string | null;
  debitCents: number; creditCents: number;
  /** The balance after this line, positive on the account's normal side. */
  balanceCents: number;
}
export interface AccountLines {
  accountId: string; code: string; name: string; kind: AccountKind;
  from: string; to: string;
  openingCents: number; closingCents: number;
  lines: AccountLine[];
  /** True when there were more lines than the limit and the oldest were left out. */
  cut: boolean;
}

export interface CashWeek { weekOf: string; inCents: number; outCents: number; endCents: number }
/** Balances at the end of a past day, for the number cards' sparklines (B4 slice 6). */
export interface BooksSnapshot { on: string; cashCents: number; owedToUsCents: number; weOweCents: number }
/** What customers owe by how late it is, as Books draws it. */
export interface BooksAging { id: "not_due" | "d1_30" | "d31_60" | "over_60"; label: string; cents: number; invoices: number }
export interface BooksOverview {
  today: string;
  cashCents: number;
  /** Cash now less cash 7 days ago. */
  cashChangeCents: number;
  owedToUsCents: number;
  owedToUsLateCents: number;
  collectionStepsDue: number;
  weOweCents: number;
  billsToApprove: number;
  billsToApproveCents: number;
  possibleDuplicates: { billId: string; number: string | null; supplierName: string | null; totalCents: number; matches: string }[];
  expensesWaiting: number;
  expensesWaitingCents: number;
  cardWithoutReceipt: number;
  profitThisMonthCents: number;
  /** The same days of last month. */
  profitLastMonthCents: number;
  /** Thirteen weeks of known money: invoices due in, approved bills and people's expenses due out. Nothing guessed. */
  cashAhead: CashWeek[];
  cashLow: { weekOf: string; cents: number };
  /** Invoices already late, left out of cash ahead because nobody knows when they will be paid. */
  lateNotCountedCents: number;
  /** Cash, what customers owe and what we owe at the end of each of the last eight weeks, today last. */
  history: BooksSnapshot[];
  /** Profit in each of the last six months, this month so far last. */
  profitByMonth: number[];
  /** What customers owe, not due yet and by days late, and how many invoices that is. */
  aging: BooksAging[];
  owedInvoices: number;
  /** Expenses dated this month (not voided), and any older ones still waiting: the "M" of "N of M" on the Expenses card. */
  expensesThisMonth: number;
}

const LIMIT = 500;
const SIGN: Record<AccountKind, 1 | -1> = { asset: 1, expense: 1, liability: -1, equity: -1, revenue: -1 };
/** An amount on the account's normal side (never -0, which would show as "-$0.00"). */
const natural = (kind: AccountKind, v: number) => SIGN[kind] * v || 0;
const GROUP_LABEL: Record<CashGroup, string> = {
  customers: "Customers", suppliers: "Suppliers", card: "Company card", people: "People paid back", owner: "Owner", other: "Other",
};

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const at = (d: string) => Date.parse(`${d}T00:00:00Z`);
export const addDays = (d: string, n: number) => iso(at(d) + n * 86_400_000);
const lastOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
/** The same day in a month `n` months away, held to that month's last day. */
function shiftMonths(d: string, n: number): string {
  const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)) - 1 + n, day = Number(d.slice(8, 10));
  const ty = y + Math.floor(m / 12), tm = ((m % 12) + 12) % 12;
  return iso(Date.UTC(ty, tm, Math.min(day, lastOfMonth(ty, tm))));
}

/** Whether a day is the last of its month. */
const isMonthEnd = (d: string) => Number(d.slice(8, 10)) === lastOfMonth(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1);
/** The last day of the month `n` months away from a day's month. */
function monthEndAway(d: string, n: number): string {
  const m = Number(d.slice(5, 7)) - 1 + n;
  const ty = Number(d.slice(0, 4)) + Math.floor(m / 12), tm = ((m % 12) + 12) % 12;
  return iso(Date.UTC(ty, tm, lastOfMonth(ty, tm)));
}

/**
 * The period to compare a range with (see the top of the file). A range that
 * runs to a month's last day compares with periods that also run to their
 * month's last day, so November (1–30) compares with October 1–31, not 1–30,
 * and February with all of January (QA round 4, H-1).
 */
export function priorRange(from: string, to: string): { from: string; to: string } {
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  const back = (months: number) => (isMonthEnd(to) ? monthEndAway(to, months) : shiftMonths(to, months));
  if (from.endsWith("-01") && sameMonth) return { from: shiftMonths(from, -1), to: back(-1) };
  if (from.slice(5) === "01-01" && from.slice(0, 4) === to.slice(0, 4)) return { from: shiftMonths(from, -12), to: back(-12) };
  const days = daysBetween(from, to) + 1;
  return { from: addDays(from, -days), to: addDays(from, -1) };
}

/** Which group a cash journal falls in, from the accounts on its other side. */
export function cashGroupOf(other: { role: string | null; kind: AccountKind; cents: number }[]): CashGroup {
  const biggest = [...other].sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents))[0];
  if (!biggest) return "other";
  if (biggest.role === "receivables") return "customers";
  if (biggest.role === "payables") return "suppliers";
  if (biggest.role === "card") return "card";
  if (biggest.role === "claims") return "people";
  if (biggest.kind === "equity") return "owner";
  return "other";
}

function dayArg(v: unknown, what: string, fallback: string): string {
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v !== "string" || !DAY.test(v) || !realDay(v)) fail("BAD_INPUT", `The ${what} must be a date (YYYY-MM-DD).`);
  return v as string;
}

interface Acct { id: string; code: string; name: string; kind: AccountKind; role: string | null }

export class DeskStatements {
  readonly core: BooksCore;

  constructor(pool: SqlPool, orgId: string, link: LedgerLink, now: () => Date = () => new Date(),
    private readonly others: { bills?: DeskBills; expenses?: DeskExpenses; collections?: DeskCollections } = {}) {
    this.core = new BooksCore(pool, orgId, link, now);
  }

  private async accounts(c: SqlClient, s: BooksSettings): Promise<Map<string, Acct>> {
    const role = new Map<string, string>([
      [s.bankAccountId, "bank"], [s.receivablesAccountId, "receivables"], [s.payablesAccountId, "payables"],
      [s.cardAccountId, "card"], [s.claimsAccountId, "claims"],
    ]);
    const { rows } = await c.query(
      "select id, code, name, account_type from account where org_id = $1 and not statistical order by code", [this.core.orgId]);
    return new Map(rows.map((r) => [String(r.id), {
      id: String(r.id), code: String(r.code), name: String(r.name), kind: String(r.account_type) as AccountKind, role: role.get(String(r.id)) ?? null,
    }]));
  }

  /** Net debit less credit per account for lines dated in [from, to] (from may be null for "since the start"). */
  private async sums(c: SqlClient, s: BooksSettings, from: string | null, to: string, opts: { skipClosing?: boolean } = {}): Promise<Map<string, number>> {
    const { rows } = await c.query(
      `select l.account_id, sum(l.functional_amount)::text as net from journal_line l
         join journal j on j.id = l.journal_id
         join book_layer b on b.id = l.book_layer_id and b.kind = 'base'
        where l.org_id = $1 and l.entity_id = $2 and l.effective_date <= $4::date
          and ($3::date is null or l.effective_date >= $3::date)
          and (not $5::boolean or j.journal_type <> 'closing')
        group by l.account_id`,
      [this.core.orgId, s.entityId, from, to, opts.skipClosing === true]);
    return new Map(rows.map((r) => [String(r.account_id), Number(r.net)]));
  }

  /** Net debit less credit per account in each of the six months up to `to` (the last only up to `to`), closing journals left out. */
  private async byMonth(c: SqlClient, s: BooksSettings, to: string): Promise<{ months: string[]; sums: Map<string, number[]> }> {
    const months = Array.from({ length: 6 }, (_, i) => `${shiftMonths(`${to.slice(0, 7)}-01`, i - 5).slice(0, 7)}-01`);
    const { rows } = await c.query(
      `select l.account_id, to_char(l.effective_date, 'YYYY-MM') as month, sum(l.functional_amount)::text as net from journal_line l
         join journal j on j.id = l.journal_id
         join book_layer b on b.id = l.book_layer_id and b.kind = 'base'
        where l.org_id = $1 and l.entity_id = $2 and l.effective_date between $3::date and $4::date and j.journal_type <> 'closing'
        group by 1, 2`,
      [this.core.orgId, s.entityId, months[0], to]);
    const sums = new Map<string, number[]>();
    for (const r of rows) {
      const i = months.findIndex((m) => m.startsWith(String(r.month)));
      if (i < 0) continue;
      const arr = sums.get(String(r.account_id)) ?? [0, 0, 0, 0, 0, 0];
      arr[i] = Number(r.net);
      sums.set(String(r.account_id), arr);
    }
    return { months, sums };
  }

  private async profitAndLoss(c: SqlClient, s: BooksSettings, accts: Map<string, Acct>, from: string, to: string): Promise<ProfitAndLoss> {
    const prior = priorRange(from, to);
    const [now, before, monthly] = await Promise.all([
      this.sums(c, s, from, to, { skipClosing: true }), this.sums(c, s, prior.from, prior.to, { skipClosing: true }), this.byMonth(c, s, to)]);
    const lines = (kind: "revenue" | "expense") => [...accts.values()].filter((a) => a.kind === kind)
      .map((a) => ({
        accountId: a.id, code: a.code, name: a.name, cents: natural(kind, now.get(a.id) ?? 0), priorCents: natural(kind, before.get(a.id) ?? 0),
        months: (monthly.sums.get(a.id) ?? [0, 0, 0, 0, 0, 0]).map((v) => natural(kind, v)),
      }))
      .filter((l) => l.cents !== 0 || l.priorCents !== 0);
    const revenue = lines("revenue"), expenses = lines("expense");
    const sum = (ls: StatementLine[], k: "cents" | "priorCents") => ls.reduce((t, l) => t + l[k], 0);
    const r = sum(revenue, "cents"), pr = sum(revenue, "priorCents"), e = sum(expenses, "cents"), pe = sum(expenses, "priorCents");
    return {
      from, to, priorFrom: prior.from, priorTo: prior.to, months: monthly.months, revenue, expenses,
      revenueCents: r, priorRevenueCents: pr, expenseCents: e, priorExpenseCents: pe, profitCents: r - e, priorProfitCents: pr - pe,
    };
  }

  private async balanceSheet(c: SqlClient, s: BooksSettings, accts: Map<string, Acct>, asOf: string): Promise<BalanceSheet> {
    const yearStart = `${asOf.slice(0, 4)}-01-01`;
    const [all, earlier] = await Promise.all([this.sums(c, s, null, asOf), this.sums(c, s, null, addDays(yearStart, -1))]);
    const lines = (kind: AccountKind) => [...accts.values()].filter((a) => a.kind === kind)
      .map((a) => ({ accountId: a.id, code: a.code, name: a.name, cents: natural(kind, all.get(a.id) ?? 0) })).filter((l) => l.cents !== 0);
    const profit = (m: Map<string, number>) => [...accts.values()].filter((a) => a.kind === "revenue" || a.kind === "expense")
      .reduce((t, a) => t - (m.get(a.id) ?? 0), 0) || 0;
    const assets = lines("asset"), liabilities = lines("liability"), equity = lines("equity");
    const total = (ls: BalanceLine[]) => ls.reduce((t, l) => t + l.cents, 0);
    const profitEarlierCents = profit(earlier);
    const profitThisYearCents = profit(all) - profitEarlierCents;
    const totalAssetsCents = total(assets), totalLiabilitiesCents = total(liabilities);
    const totalEquityCents = total(equity) + profitThisYearCents + profitEarlierCents;
    return {
      asOf, assets, liabilities, equity, profitThisYearCents, profitEarlierCents, totalAssetsCents, totalLiabilitiesCents, totalEquityCents,
      balanced: totalAssetsCents === totalLiabilitiesCents + totalEquityCents,
    };
  }

  private async cashFlow(c: SqlClient, s: BooksSettings, accts: Map<string, Acct>, from: string, to: string): Promise<CashFlow> {
    const [opening, closing] = await Promise.all([this.sums(c, s, null, addDays(from, -1)), this.sums(c, s, null, to)]);
    const { rows } = await c.query(
      `select l.journal_id, l.account_id, l.functional_amount::text as amount from journal_line l
         join book_layer b on b.id = l.book_layer_id and b.kind = 'base'
        where l.org_id = $1 and l.entity_id = $2 and l.journal_id in (
          select x.journal_id from journal_line x where x.org_id = $1 and x.entity_id = $2 and x.account_id = $3
             and x.effective_date between $4::date and $5::date)`,
      [this.core.orgId, s.entityId, s.bankAccountId, from, to]);
    const byJournal = new Map<string, { account: string; cents: number }[]>();
    for (const r of rows) {
      const j = String(r.journal_id);
      byJournal.set(j, [...(byJournal.get(j) ?? []), { account: String(r.account_id), cents: Number(r.amount) }]);
    }
    const groups = new Map<CashGroup, { inCents: number; outCents: number }>();
    for (const lines of byJournal.values()) {
      const cash = lines.filter((l) => l.account === s.bankAccountId).reduce((t, l) => t + l.cents, 0);
      if (cash === 0) continue;
      const other = lines.filter((l) => l.account !== s.bankAccountId).map((l) => {
        const a = accts.get(l.account);
        return { role: a?.role ?? null, kind: a?.kind ?? "asset", cents: l.cents };
      });
      const g = cashGroupOf(other);
      const cur = groups.get(g) ?? { inCents: 0, outCents: 0 };
      if (cash > 0) cur.inCents += cash; else cur.outCents += -cash;
      groups.set(g, cur);
    }
    const openingCents = opening.get(s.bankAccountId) ?? 0, closingCents = closing.get(s.bankAccountId) ?? 0;
    const list = (Object.keys(GROUP_LABEL) as CashGroup[]).filter((g) => groups.has(g)).map((g) => ({ id: g, label: GROUP_LABEL[g], ...groups.get(g)! }));
    const inCents = list.reduce((t, g) => t + g.inCents, 0), outCents = list.reduce((t, g) => t + g.outCents, 0);
    return { accountId: s.bankAccountId, from, to, openingCents, closingCents, groups: list, inCents, outCents, ties: openingCents + inCents - outCents === closingCents };
  }

  /** The three statements over [from, to] (the balance sheet as of `to`). Defaults: this month so far. */
  async get(by: DeskUser, q: { from?: unknown; to?: unknown } = {}): Promise<Statements> {
    this.core.need(by, "books:view", "see the books");
    const today = this.core.today();
    const to = dayArg(q.to, "end date", today);
    const from = dayArg(q.from, "start date", `${to.slice(0, 7)}-01`);
    if (from > to) fail("BAD_INPUT", "The start date must be on or before the end date.");
    if (daysBetween(from, to) > 3 * 366) fail("BAD_INPUT", "Pick a range of three years or less.");
    return this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const accts = await this.accounts(c, s);
      return {
        today,
        profitAndLoss: await this.profitAndLoss(c, s, accts, from, to),
        balanceSheet: await this.balanceSheet(c, s, accts, to),
        cashFlow: await this.cashFlow(c, s, accts, from, to),
      };
    }, true);
  }

  /** Every journal line on one account over [from, to], with the balance before and after each: the drill-down. */
  async accountLines(by: DeskUser, accountId: string, q: { from?: unknown; to?: unknown } = {}): Promise<AccountLines> {
    this.core.need(by, "books:view", "see the books");
    const id = uuidOf(accountId, "account");
    const today = this.core.today();
    const to = dayArg(q.to, "end date", today);
    const from = dayArg(q.from, "start date", `${to.slice(0, 7)}-01`);
    if (from > to) fail("BAD_INPUT", "The start date must be on or before the end date.");
    return this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const a = (await this.accounts(c, s)).get(id) ?? fail("NOT_FOUND", "There's no such account.");
      const sign = SIGN[a.kind];
      // For revenue and expenses the "balance" is what built up within the range; for the balance sheet, since the start.
      const pl = a.kind === "revenue" || a.kind === "expense";
      const openingCents = pl ? 0 : natural(a.kind, (await this.sums(c, s, null, addDays(from, -1))).get(id) ?? 0);
      const { rows } = await c.query(
        `select l.effective_date::text as date, j.id as journal_id, j.sequence_no, j.source_type, j.source_id, j.reverses_journal_id,
                l.functional_amount::text as amount, p.name as party_name, t.body as description, d.number as doc_number
           from journal_line l
           join journal j on j.id = l.journal_id
           join book_layer b on b.id = l.book_layer_id and b.kind = 'base'
           left join party p on p.org_id = l.org_id and p.id = l.party_id
           left join journal_text t on t.digest = l.description_digest
           left join document d on d.org_id = j.org_id and j.source_type like 'document.%' and d.id::text = j.source_id
          where l.org_id = $1 and l.entity_id = $2 and l.account_id = $3 and l.effective_date between $4::date and $5::date
            and (not $6::boolean or j.journal_type <> 'closing')
          order by l.effective_date, j.sequence_no, l.line_no`,
        [this.core.orgId, s.entityId, id, from, to, pl]);
      const cut = rows.length > LIMIT;
      let running = openingCents;
      const all = rows.map((r) => {
        const amount = Number(r.amount);
        running += sign * amount;
        const source = String(r.source_type);
        const what = r.doc_number ? String(r.doc_number)
          : source === "money.in" ? "Money in" : source === "money.out" ? "Money out" : source.startsWith("document.") ? "Draft document" : source;
        return {
          date: String(r.date), journalId: String(r.journal_id), journalNo: Number(r.sequence_no), what, reversal: r.reverses_journal_id !== null,
          partyName: (r.party_name as string | null) ?? null, description: (r.description as string | null) ?? null,
          debitCents: amount > 0 ? amount : 0, creditCents: amount < 0 ? -amount : 0, balanceCents: running,
        };
      });
      return {
        accountId: a.id, code: a.code, name: a.name, kind: a.kind, from, to, openingCents, closingCents: running,
        lines: cut ? all.slice(-LIMIT) : all, cut,
      };
    }, true);
  }

  /** The Books overview: where the money stands today and what needs someone. */
  async overview(by: DeskUser): Promise<BooksOverview> {
    this.core.need(by, "books:view", "see the books");
    const { bills, expenses, collections } = this.others;
    if (!bills || !expenses || !collections) fail("NOT_CONFIGURED", "The books overview needs bills, expenses and collections.");
    const today = this.core.today();
    const monthStart = `${today.slice(0, 7)}-01`;
    const ledger = await this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const accts = await this.accounts(c, s);
      const [now, weekAgo] = await Promise.all([this.sums(c, s, null, today), this.sums(c, s, null, addDays(today, -7))]);
      const pl = await this.profitAndLoss(c, s, accts, monthStart, today);
      const bal = (m: Map<string, number>, id: string) => m.get(id) ?? 0;
      const owe = (m: Map<string, number>) => -(bal(m, s.payablesAccountId) + bal(m, s.cardAccountId) + bal(m, s.claimsAccountId)) || 0;
      // Eight weekly snapshots, today last: the number cards' sparklines.
      const days = Array.from({ length: 8 }, (_, i) => addDays(today, (i - 7) * 7));
      const snaps = await Promise.all(days.map((d) => (d === today ? Promise.resolve(now) : d === addDays(today, -7) ? Promise.resolve(weekAgo) : this.sums(c, s, null, d))));
      const history = days.map((on, i) => ({ on, cashCents: bal(snaps[i]!, s.bankAccountId), owedToUsCents: bal(snaps[i]!, s.receivablesAccountId), weOweCents: owe(snaps[i]!) }));
      const monthly = await this.byMonth(c, s, today);
      const profitByMonth = monthly.months.map((_, i) => [...accts.values()].filter((a) => a.kind === "revenue" || a.kind === "expense")
        .reduce((t, a) => t - (monthly.sums.get(a.id)?.[i] ?? 0), 0) || 0);
      return {
        history, profitByMonth,
        cashCents: bal(now, s.bankAccountId), cashChangeCents: bal(now, s.bankAccountId) - bal(weekAgo, s.bankAccountId),
        weOweCents: owe(now),
        profitThisMonthCents: pl.profitCents, profitLastMonthCents: pl.priorProfitCents,
      };
    }, true);
    const [b, e, coll] = await Promise.all([bills!.list(by), expenses!.list(by), collections!.get(by)]);

    // Thirteen weeks from this week's Monday. Anything already due lands in this week.
    const dow = (new Date(at(today)).getUTCDay() + 6) % 7;
    const monday = addDays(today, -dow);
    const weekIndex = (due: string) => Math.max(0, Math.floor(daysBetween(monday, due) / 7));
    const weeks = Array.from({ length: 13 }, (_, i) => ({ weekOf: addDays(monday, i * 7), inCents: 0, outCents: 0, endCents: 0 }));
    // Money already late is not counted coming in: nobody knows when it will arrive. It is shown apart.
    let lateNotCountedCents = 0;
    for (const r of coll.rows) {
      if (r.daysLate > 0) { lateNotCountedCents += r.owedCents; continue; }
      const i = weekIndex(r.dueOn); if (i < 13) weeks[i]!.inCents += r.owedCents;
    }
    for (const r of b.bills) {
      if (r.status === "voided" || r.status === "draft" || r.openCents <= 0 || r.status === "needs_approval" || r.status === "sent_back") continue;
      const i = weekIndex(r.dueOn ?? r.billDate); if (i < 13) weeks[i]!.outCents += r.openCents;
    }
    weeks[0]!.outCents += e.toPayBackCents;
    let running = ledger.cashCents;
    for (const w of weeks) { running += w.inCents - w.outCents; w.endCents = running; }
    const low = weeks.reduce((m, w) => (w.endCents < m.endCents ? w : m), weeks[0]!);

    const waiting = b.bills.filter((x) => x.status === "needs_approval");
    const aging: BooksAging[] = [
      { id: "not_due", label: "Not due", cents: 0, invoices: 0 }, { id: "d1_30", label: "1 to 30", cents: 0, invoices: 0 },
      { id: "d31_60", label: "31 to 60", cents: 0, invoices: 0 }, { id: "over_60", label: "Over 60", cents: 0, invoices: 0 },
    ];
    for (const r of coll.rows) {
      if (r.owedCents <= 0) continue;
      const a = aging[r.daysLate <= 0 ? 0 : r.daysLate <= 30 ? 1 : r.daysLate <= 60 ? 2 : 3]!;
      a.cents += r.owedCents; a.invoices += 1;
    }
    return {
      today, cashCents: ledger.cashCents, cashChangeCents: ledger.cashChangeCents,
      owedToUsCents: coll.receivablesCents, owedToUsLateCents: coll.lateCents, collectionStepsDue: coll.dueNow,
      weOweCents: ledger.weOweCents, billsToApprove: b.needsApprovalCount, billsToApproveCents: b.needsApprovalCents,
      possibleDuplicates: waiting.filter((x) => x.duplicates.length > 0).map((x) => ({
        billId: x.id, number: x.number, supplierName: x.supplierName, totalCents: x.totalCents,
        matches: x.duplicates.map((d) => d.number ?? d.reference ?? "a draft bill").join(", "),
      })),
      expensesWaiting: e.waitingCount, expensesWaitingCents: e.waitingCents, cardWithoutReceipt: e.cardWithoutReceiptCount,
      profitThisMonthCents: ledger.profitThisMonthCents, profitLastMonthCents: ledger.profitLastMonthCents,
      cashAhead: weeks, cashLow: { weekOf: low.weekOf, cents: low.endCents }, lateNotCountedCents,
      history: ledger.history, profitByMonth: ledger.profitByMonth, aging, owedInvoices: aging.reduce((t, a) => t + a.invoices, 0),
      expensesThisMonth: e.expenses.filter((x) => x.status === "needs_approval" || (x.status !== "voided" && x.date.slice(0, 7) === today.slice(0, 7))).length,
    };
  }
}
