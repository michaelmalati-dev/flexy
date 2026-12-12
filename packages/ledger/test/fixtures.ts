import {
  buildMonthlyCalendar, InMemoryLedgerStore, PostingEngine,
  type Account, type DraftJournal, type DraftLine, type PostingRequest,
} from "../src";

// IDs are readable strings so failures are easy to read.
export const ORG = "org";
export const US = "entity-us";
export const UK = "entity-uk";
export const CAL = "cal";
export const BASE = "layer-base";
export const TAXADJ = "layer-tax";

export const MICHAEL = "p-michael"; // owner, holds soft_close
export const CLERK = "p-clerk";
export const CONTROLLER = "p-controller"; // holds approve_journals
export const BOT = "p-bot"; // AI agent owned by Michael

export const DEPT = "dim-dept";
export const SALES_DEPT = "dept-sales";
export const OPS_DEPT = "dept-ops";
export const OLD_DEPT = "dept-old";
export const FUND = "dim-fund";
export const OPERATING = "fund-operating";
export const GRANT = "fund-grant";

export const A = {
  cash: "acct-1000",
  eurBank: "acct-1010",
  receivables: "acct-1100",
  dueFrom: "acct-1900",
  dueTo: "acct-2900",
  equity: "acct-3000",
  sales: "acct-4000",
  expenses: "acct-6000",
  rent: "acct-6100",
  supplies: "acct-6200",
  software: "acct-6300",
  realizedFx: "acct-7900",
  rounding: "acct-7999",
  retired: "acct-8000",
  locked: "acct-8100",
  usOnly: "acct-8200",
  barrels: "acct-9000",
} as const;

// FY2026 is the calendar year: period 11 = Nov, 12 = Dec, 13 = adjustment.
export const NOV = `${CAL}:2026:11`;
export const DEC = `${CAL}:2026:12`;
export const ADJ = `${CAL}:2026:13`;

function account(id: string, code: string, name: string, type: Account["type"], extra: Partial<Account> = {}): Account {
  return { id, code, name, type, statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1, ...extra };
}

export function setup(options: { withFunds?: boolean } = {}) {
  // Strict: a commit reads only what its plan lists, as on Postgres (#28 M6).
  const store = new InMemoryLedgerStore({ id: ORG, name: "Test Org", reportingCurrency: "USD" }, { strict: true });
  store
    .addCurrency({ code: "USD", minorScale: 2 })
    .addCurrency({ code: "GBP", minorScale: 2 })
    .addCurrency({ code: "EUR", minorScale: 2 })
    .addCurrency({ code: "JPY", minorScale: 0 })
    .addLayer({ id: BASE, code: "BASE", kind: "base" })
    .addLayer({ id: TAXADJ, code: "TAX", kind: "adjustment" })
    .addBook({ id: "book-gaap", code: "GAAP", layerIds: [BASE] })
    .addBook({ id: "book-tax", code: "TAX", layerIds: [BASE, TAXADJ] })
    .addEntity({ id: US, code: "US", name: "US Co", kind: "legal", functionalCurrency: "USD", calendarId: CAL, roundingAccountId: A.rounding, realizedFxAccountId: A.realizedFx })
    .addEntity({ id: UK, code: "UK", name: "UK Ltd", kind: "legal", functionalCurrency: "GBP", calendarId: CAL, roundingAccountId: A.rounding, realizedFxAccountId: A.realizedFx })
    .addPrincipal({ id: MICHAEL, kind: "person", name: "Michael", roles: ["soft_close", "admin"] })
    .addPrincipal({ id: CLERK, kind: "person", name: "Clerk", roles: [] })
    .addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: ["approve_journals"] })
    .addPrincipal({ id: BOT, kind: "ai_agent", name: "Categorizer", ownerPrincipalId: MICHAEL, roles: [] })
    .addPeriods(buildMonthlyCalendar(CAL, 2026))
    .addPeriods(buildMonthlyCalendar(CAL, 2027))
    .addTaxCode("OUT_OF_SCOPE")
    .addTaxCode("EXEMPT")
    // The authorities the tests' tax codes name (LED-15). Registrations are each test's own.
    .addTaxAuthority({ code: "State", name: "State", level: "state", currency: "USD", version: 1 })
    .addTaxAuthority({ code: "City", name: "City", level: "city", currency: "USD", version: 1 })
    .addTaxAuthority({ code: "County", name: "County", level: "county", currency: "USD", version: 1 })
    .addTaxAuthority({ code: "District", name: "District", level: "district", currency: "USD", version: 1 })
    .addTaxAuthority({ code: "HMRC", name: "HMRC", level: "country", currency: "GBP", version: 1 })
    .addRate({ from: "EUR", to: "GBP", date: "2026-12-01", type: "daily", rate: "0.8350", source: "test" })
    .addRate({ from: "EUR", to: "GBP", date: "2026-12-15", type: "daily", rate: "0.8333", source: "test" })
    .addRate({ from: "EUR", to: "USD", date: "2026-12-01", type: "daily", rate: "1.0599", source: "test" })
    .addRate({ from: "GBP", to: "USD", date: "2026-12-01", type: "daily", rate: "1.2700", source: "test" })
    .addRate({ from: "JPY", to: "USD", date: "2026-12-01", type: "daily", rate: "0.0066", source: "test" });

  store
    .addDimension({ id: DEPT, code: "DEPT", name: "Department", balancing: false })
    .addDimensionValue({ id: SALES_DEPT, dimensionId: DEPT, code: "SALES", name: "Sales", activeFrom: "2020-01-01", acceptsPostings: true, version: 1 })
    .addDimensionValue({ id: OPS_DEPT, dimensionId: DEPT, code: "OPS", name: "Operations", activeFrom: "2020-01-01", acceptsPostings: true, version: 1 })
    .addDimensionValue({ id: OLD_DEPT, dimensionId: DEPT, code: "OLD", name: "Old", activeFrom: "2020-01-01", activeTo: "2025-12-31", acceptsPostings: true, version: 1 });

  if (options.withFunds) {
    store
      .addDimension({ id: FUND, code: "FUND", name: "Fund", balancing: true, balancingFrom: "2026-01-01", dueFromAccountId: A.dueFrom, dueToAccountId: A.dueTo })
      .addDimensionValue({ id: OPERATING, dimensionId: FUND, code: "OPERATING", name: "Operating", activeFrom: "2020-01-01", acceptsPostings: true, version: 1 })
      .addDimensionValue({ id: GRANT, dimensionId: FUND, code: "GRANT", name: "Grant", activeFrom: "2020-01-01", acceptsPostings: true, version: 1 });
  }

  store
    .addAccount(account(A.cash, "1000", "Cash", "asset"))
    .addAccount(account(A.eurBank, "1010", "Euro bank", "asset", { fixedCurrency: "EUR" }))
    .addAccount(account(A.receivables, "1100", "Accounts receivable", "asset", { controlSubledger: "receivables" }))
    .addAccount(account(A.dueFrom, "1900", "Due from other funds", "asset"))
    .addAccount(account(A.dueTo, "2900", "Due to other funds", "liability"))
    .addAccount(account(A.equity, "3000", "Owner's equity", "equity"))
    .addAccount(account(A.sales, "4000", "Sales", "revenue"))
    .addAccount(account(A.expenses, "6000", "Operating expenses", "expense"))
    .addAccount(account(A.rent, "6100", "Rent", "expense", { parentId: A.expenses, dimensionRules: { [DEPT]: "required" } }))
    .addAccount(account(A.supplies, "6200", "Office supplies", "expense", { parentId: A.expenses }))
    .addAccount(account(A.software, "6300", "Software", "expense", { parentId: A.expenses }))
    .addAccount(account(A.realizedFx, "7900", "Realized currency gains and losses", "expense"))
    .addAccount(account(A.rounding, "7999", "Currency rounding", "expense"))
    .addAccount(account(A.retired, "8000", "Retired account", "expense", { activeTo: "2025-12-31" }))
    .addAccount(account(A.locked, "8100", "Locked account", "expense", { lockedFrom: "2026-12-01" }))
    .addAccount(account(A.usOnly, "8200", "US-only account", "expense", { entityIds: [US], dimensionRules: { [DEPT]: "not_allowed" } }))
    .addAccount(account(A.barrels, "9000", "Barrels produced", "asset", { statistical: true }));

  // November is closed, December open, January 2027 not yet open.
  for (const e of [US, UK]) {
    store.setPeriodStatus(e, NOV, "closed").setPeriodStatus(e, DEC, "open").setPeriodStatus(e, ADJ, "open");
    store.setPeriodStatus(e, DEC, "open", "gl", TAXADJ);
  }

  let tick = 0;
  const engine = new PostingEngine(store, {
    now: () => new Date(Date.UTC(2026, 11, 3, 19, 0, 0) + tick++ * 1000).toISOString(),
  });
  return { store, engine };
}

export function line(accountId: string, amount: bigint, extra: Partial<DraftLine> = {}): DraftLine {
  return { accountId, amount, ...extra };
}

export function journal(lines: DraftLine[], extra: Partial<DraftJournal> = {}): DraftJournal {
  return { entityId: US, effectiveDate: "2026-12-03", lines, ...extra };
}

export function post(key: string, journals: DraftJournal[], extra: Partial<PostingRequest> = {}): PostingRequest {
  return {
    mode: "post", key, principalId: MICHAEL, source: { type: "manual_journal" }, journals, ...extra,
  };
}

/** A simple balanced journal: debit supplies, credit cash. */
export function simple(amount = 10000n, extra: Partial<DraftJournal> = {}): DraftJournal {
  return journal([line(A.supplies, amount), line(A.cash, -amount)], extra);
}
