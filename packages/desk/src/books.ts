// Taper's own books, as Desk keeps them. Desk holds no money of its own: an
// invoice is a ledger sales invoice (packages/documents), creating it posts its
// journal through the posting engine, and a payment is a ledger payment
// applied to the invoice's open item. Desk adds the screens, who may do what,
// and the Taper chart of accounts it points them at.
//
// Who may do what (decision 20 in the status doc):
//   - every team login reads the books (`books:view`);
//   - members and above draft invoices (`books:draft`);
//   - partners and owners create (post) invoices, record payments and void
//     invoices (`books:post`).
// Every posting runs as the person who asked, so the ledger's audit trail and
// its "never post on your own records" rule name them.
//
// Statuses are worked out on read from the document and its open item:
// draft, owed, late (past due with something still open), part paid, paid,
// voided. Nothing about being paid is typed in.

import { deskTimeZone, localDay, realDay } from "./clock";
import { whileBusy } from "./busy";

/** How long a payment or a void waits for the other to finish on the same invoice before it is refused as busy. */
const INVOICE_WAIT_MS = 10_000;
import { createHash, randomUUID } from "node:crypto";
import { appTransaction, PgDocumentStore, type SqlClient, type SqlPool } from "@flexy/db";
import { PostingEngine, parseDecimal, pow10, roundDiv, type Account, type Id, type SetupCommand } from "@flexy/ledger";
import { DocumentService, PaymentService, type DocumentError, type DocumentResult, type MoneyResult } from "@flexy/documents";
import { DeskAuthError, type AuthErrorCode, type DeskUser } from "./auth";
import { ensurePerson, type LedgerLink } from "./ledger-link";
import { can, type Action } from "./permissions";

// ---------------------------------------------------------------------------
// Setup: the Taper chart and the accounts Desk points its documents at
// ---------------------------------------------------------------------------

export interface BooksSettings {
  entityId: Id;
  bankAccountId: Id;
  receivablesAccountId: Id;
  payablesAccountId: Id;
  cardAccountId: Id;
  claimsAccountId: Id;
}

type ChartRole = "bank" | "receivables" | "payables" | "card" | "claims" | "rounding" | null;
/** Taper's chart. An account already in the ledger with the same code is used as it is, if its type agrees. */
export const TAPER_CHART: readonly { code: string; name: string; type: Account["type"]; control?: string; role: ChartRole }[] = [
  { code: "1020", name: "Operating account", type: "asset", role: "bank" },
  { code: "1100", name: "Accounts receivable", type: "asset", control: "receivables", role: "receivables" },
  { code: "2000", name: "Accounts payable", type: "liability", control: "payables", role: "payables" },
  { code: "2050", name: "Company card", type: "liability", control: "payables", role: "card" },
  { code: "2150", name: "Owed to people", type: "liability", control: "employee_claims", role: "claims" },
  { code: "3000", name: "Owner's equity", type: "equity", role: null },
  { code: "4000", name: "Subscriptions", type: "revenue", role: null },
  { code: "4100", name: "Setup fees", type: "revenue", role: null },
  { code: "4200", name: "Support hours", type: "revenue", role: null },
  { code: "6010", name: "Contract developers", type: "expense", role: null },
  { code: "6020", name: "AI usage", type: "expense", role: null },
  { code: "6030", name: "Hosting and database", type: "expense", role: null },
  { code: "6040", name: "Software and other", type: "expense", role: null },
  { code: "6050", name: "Travel and meals", type: "expense", role: null },
  { code: "6060", name: "Mileage", type: "expense", role: null },
  { code: "7990", name: "Rounding", type: "expense", role: "rounding" },
];
export const TAPER_ENTITY_CODE = "TAPER";

export async function readSettings(c: SqlClient): Promise<BooksSettings | null> {
  const { rows } = await c.query(
    `select entity_id, bank_account_id, receivables_account_id, payables_account_id, card_account_id, claims_account_id from desk_books`);
  const r = rows[0];
  if (!r) return null;
  return {
    entityId: String(r.entity_id), bankAccountId: String(r.bank_account_id), receivablesAccountId: String(r.receivables_account_id),
    payablesAccountId: String(r.payables_account_id), cardAccountId: String(r.card_account_id), claimsAccountId: String(r.claims_account_id),
  };
}

export function staffTx<T>(pool: SqlPool, orgId: string, work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
  return appTransaction(pool, orgId, async (c) => {
    await c.query("select set_config('app.desk_scope', 'staff', true)");
    await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
    return work(c);
  }, { readOnly });
}

/**
 * Sets up Taper's books once per organization: the chart above, a TAPER
 * entity in US dollars on a calendar year, this year's and next year's months
 * open, and the settings row. Every ledger change is an audited command run by
 * the organization's admin person. Safe to run again: it fills in only what is
 * missing, and returns the settings once they exist.
 */
export async function ensureBooks(link: LedgerLink, pool: SqlPool, orgId: string, today = localDay(new Date())): Promise<BooksSettings> {
  const existing = await staffTx(pool, orgId, readSettings, true);
  if (existing) return existing;
  const admin = (await link.store.setup()).principals().find((p) => p.kind === "person" && p.roles.includes("admin"));
  if (!admin) throw new Error("This organization has no admin person to set up the books.");
  const run = async (command: SetupCommand) => {
    const r = await link.commands.execute({ key: `desk-books-${randomUUID()}`, principalId: admin.id, command });
    if (r.status !== "done") throw new Error(`Books setup (${command.type}) failed: ${JSON.stringify(r.status === "refused" ? r.errors : r)}`);
  };

  const ids = {} as Record<Exclude<ChartRole, null>, Id>;
  for (const a of TAPER_CHART) {
    const have = (await link.store.setup()).allAccounts().find((x) => x.code === a.code && x.activeTo === undefined);
    let id: Id;
    if (have) {
      if (have.type !== a.type || (have.controlSubledger ?? undefined) !== a.control) {
        throw new Error(`Account ${a.code} (${have.name}) already exists as a different kind of account; Taper's books need it as ${a.name}.`);
      }
      id = have.id;
    } else {
      id = randomUUID();
      await run({ type: "account.create", account: {
        id, code: a.code, name: a.name, type: a.type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {},
        ...(a.control ? { controlSubledger: a.control } : {}),
      } });
    }
    if (a.role) ids[a.role] = id;
  }

  // Taper charges no sales tax yet: every line is out of scope, which the ledger needs as a code.
  if (!(await link.store.setup()).taxCode("OUT_OF_SCOPE")) await run({ type: "taxCode.create", code: "OUT_OF_SCOPE", name: "Out of scope" });

  const year = Number(today.slice(0, 4));
  let entity = (await link.store.setup()).entities().find((e) => e.code === TAPER_ENTITY_CODE);
  if (!entity) {
    const calendarId = randomUUID();
    await run({ type: "calendar.create", calendar: { id: calendarId, name: "Taper calendar year", kind: "monthly", startMonth: 1 }, fiscalYears: [year] });
    const entityId = randomUUID();
    await run({ type: "entity.create", entity: {
      id: entityId, code: TAPER_ENTITY_CODE, name: "Taper", kind: "legal", functionalCurrency: "USD", calendarId, roundingAccountId: ids.rounding,
    } });
    entity = (await link.store.setup()).entity(entityId)!;
  }
  for (const y of [year, year + 1]) {
    if (!(await link.store.setup()).periods(entity.calendarId).some((p) => p.fiscalYear === y)) {
      await run({ type: "calendar.addYear", calendarId: entity.calendarId, fiscalYear: y });
    }
  }
  const setup = await link.store.setup();
  for (const p of setup.periods(entity.calendarId)) {
    if (p.kind !== "normal" || (p.fiscalYear !== year && p.fiscalYear !== year + 1)) continue;
    if (setup.periodStatus(entity.id, p.id, "gl", setup.baseLayerId()) === "not_yet_open") {
      await run({ type: "period.setStatus", entityId: entity.id, periodId: p.id, module: "gl", status: "open" });
    }
  }

  const settings: BooksSettings = {
    entityId: entity.id, bankAccountId: ids.bank, receivablesAccountId: ids.receivables, payablesAccountId: ids.payables,
    cardAccountId: ids.card, claimsAccountId: ids.claims,
  };
  await staffTx(pool, orgId, async (c) => {
    await c.query(
      `insert into desk_books (org_id, entity_id, bank_account_id, receivables_account_id, payables_account_id, card_account_id, claims_account_id)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict (org_id) do nothing`,
      [orgId, settings.entityId, settings.bankAccountId, settings.receivablesAccountId, settings.payablesAccountId, settings.cardAccountId, settings.claimsAccountId]);
  });
  return (await staffTx(pool, orgId, readSettings, true))!;
}

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------

export type InvoiceStatus = "draft" | "owed" | "late" | "part_paid" | "paid" | "voided";

export interface InvoiceRow {
  id: string;
  number: string | null;
  customerId: string | null;
  customerName: string | null;
  issuedOn: string;
  dueOn: string | null;
  totalCents: number;
  openCents: number;
  status: InvoiceStatus;
  /** Days past due while something is open; null otherwise. */
  daysLate: number | null;
  /** The day the last of it was paid, when it is paid. */
  paidOn: string | null;
  version: number;
  createdBy: string;
  createdByName: string | null;
}

export interface InvoiceLine { accountId: string | null; accountName: string | null; description: string; quantity: string; unitPrice: string; amountCents: number }
export interface PostingLine { accountId: string; accountCode: string; accountName: string; debitCents: number; creditCents: number }
export interface InvoicePayment { date: string; amountCents: number }

export interface InvoiceDetail extends InvoiceRow {
  reference: string | null;
  memo: string | null;
  lines: InvoiceLine[];
  /** What the invoice posted: its current journal, line by line. Empty for a draft. */
  posting: PostingLine[];
  payments: InvoicePayment[];
}

export interface InvoiceList {
  today: string;
  invoices: InvoiceRow[];
  /** Still owed on created invoices, and the late part of it. */
  owedCents: number;
  lateCents: number;
  /** Average days from issue to paid, over invoices paid in full; null with none. */
  avgDaysToPay: number | null;
  /**
   * How late each customer usually pays: the average days past due over its
   * last six invoices paid in full, for "Taper expects payment" (B4 slice 7).
   * Only customers with at least three such invoices; a plain average, not a
   * prediction model.
   */
  paysLate: { customerId: string; avgDaysLate: number; paidCount: number }[];
}

export interface BookAccount { id: string; code: string; name: string; type: Account["type"] }

type Row = Record<string, unknown>;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const DECIMAL = /^\d{1,12}(\.\d{1,6})?$/;
export const MAX_CENTS = 100_000_000_00; // $100 million: far above any Taper invoice, well inside a safe number.

export const fail = (code: AuthErrorCode, message: string): never => { throw new DeskAuthError(code, message); };
/** Each customer's average days paid past due over its last six invoices paid in full, with three or more of them. */
export function paysLate(invoices: readonly { customerId: string | null; status: InvoiceStatus; dueOn: string | null; paidOn: string | null }[]): InvoiceList["paysLate"] {
  const by = new Map<string, { dueOn: string; paidOn: string }[]>();
  for (const i of invoices) {
    if (i.status !== "paid" || !i.customerId || !i.dueOn || !i.paidOn) continue;
    by.set(i.customerId, [...(by.get(i.customerId) ?? []), { dueOn: i.dueOn, paidOn: i.paidOn }]);
  }
  return [...by].flatMap(([customerId, list]) => {
    const last = [...list].sort((a, b) => b.paidOn.localeCompare(a.paidOn)).slice(0, 6);
    if (last.length < 3) return [];
    return [{ customerId, paidCount: last.length, avgDaysLate: Math.round(last.reduce((t, i) => t + Math.max(0, daysBetween(i.dueOn, i.paidOn)), 0) / last.length) }];
  }).sort((a, b) => a.customerId.localeCompare(b.customerId));
}
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
export const num = (v: bigint | string | number | null | undefined): number => Number(v ?? 0);

export function uuidOf(v: unknown, what: string): string {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
}
export function dayOf(v: unknown, what: string): string {
  if (typeof v !== "string" || !DAY.test(v) || !realDay(v)) fail("BAD_INPUT", `The ${what} must be a date.`);
  return v as string;
}
export function textOf(v: unknown, what: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") return fail("BAD_INPUT", `The ${what} must be text.`);
  const t = v.trim();
  if (t.length > max) fail("BAD_INPUT", `The ${what} can be at most ${max} characters.`);
  return t === "" ? undefined : t;
}
/**
 * The version Desk shows for a document (QA round 4, M-1): the ledger's saved
 * version plus its posting events. The ledger's own version moves only when
 * the content is saved again, so approving, undoing an approval, creating and
 * voiding left it where it was, and a version read before any of them still
 * matched afterwards: a replayed undo reversed a later approval, and a void
 * could use the draft's version. Each of those posts, so each now moves this.
 */
export const revisionOf = (doc: { currentVersion: number; eventCount: number; moves?: number }): number => doc.currentVersion + doc.eventCount + (doc.moves ?? 0);

/**
 * The ledger version to act on, once the version the caller started from is
 * the document's revision. With `retryTo`, a request whose action already
 * landed (the document is in that state, one posting on) is passed through,
 * so the ledger answers the retry with the first result. Anything else is
 * stale (409).
 */
export function ledgerVersionFor(doc: { currentVersion: number; eventCount: number; moves?: number; status: string }, expected: number, retryTo?: string): number {
  const rev = revisionOf(doc);
  if (rev === expected || (retryTo && doc.status === retryTo && rev === expected + 1)) return doc.currentVersion;
  return fail("VERSION_STALE", "This changed since you opened it. Open it again to see the latest.");
}

export function versionOf(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) fail("BAD_INPUT", "Say which version you started from.");
  return v as number;
}
export function centsOf(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_CENTS) fail("BAD_INPUT", `The ${what} must be a whole number of cents above zero.`);
  return v as number;
}
/** Integer cents as the exact decimal the ledger takes ("1500.00"). */
export function centsToDecimal(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/** A ledger refusal as a Desk error, keeping the ledger's own words. */
/** A ledger message as a person should read it: no internal ids (QA round 2). */
const readable = (m: string) => m.replace(/\s*\b(item|journal|document|party|posting)?\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "").replace(/\s{2,}/g, " ").trim();

export function refusal(errors: readonly DocumentError[]): never {
  const first = errors[0];
  const codes = errors.map((e) => e.code);
  // Two payments on the same item at once: the second finds less open than it asked for.
  if (codes.some((c) => c === "OVERSETTLED" || c === "ITEM_OVERSETTLED" || c === "SETTLEMENT_EXCEEDS_OPEN")) {
    fail("DOCUMENT_STATE", "Someone else recorded a payment on this at the same time. Reload to see what's still owed.");
  }
  // Decision 38: nothing posts into a month whose books are closed, a void or undo included (they reverse on the original date).
  // The loser of a race with another money action finds the item already cleared or settled (QA round 4, L-10): a conflict (409).
  if (codes.some((c) => c === "OPEN_ITEM_PAST_ZERO" || c === "SETTLEMENT_INVALID")) {
    fail("DOCUMENT_STATE", "Someone else changed this at the same moment. Reload to see where it stands.");
  }
  // The same request id sent with different content (QA round 4, L-9): taken, like every other reused id (409).
  if (codes.includes("IDEMPOTENCY_CONFLICT")) fail("ID_TAKEN", "That request id was already used for something different. Start again.");
  if (codes.includes("PERIOD_CLOSED")) fail("DOCUMENT_STATE", "That date falls in a month whose books are closed. A partner or owner can reopen the month in Settings.");
  if (codes.includes("VERSION_STALE")) fail("VERSION_STALE", "Someone changed this since you opened it. Reopen it to see their changes.");
  if (codes.some((c) => c === "NOT_A_DRAFT" || c === "NOT_APPROVED" || c === "SETTLED")) fail("DOCUMENT_STATE", first?.message ?? "This can't be done in its current state.");
  if (codes.includes("DOCUMENT_UNKNOWN")) fail("NOT_FOUND", "No such invoice.");
  // At most five reasons, without internal ids: a hundred bad lines made a 10 KB answer (QA round 2).
  const said = errors.slice(0, 5).map((e) => readable(e.line !== undefined ? `Line ${e.line}: ${e.message}` : e.message));
  if (errors.length > 5) said.push(`And ${errors.length - 5} more.`);
  return fail("BAD_INPUT", said.join(" ").slice(0, 1000) || "The ledger refused this.");
}
export function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> {
  if (r.status === "refused") refusal(r.errors);
  if (r.status !== "saved") fail("BAD_INPUT", "The ledger held this for approval instead of posting it.");
  return r as Extract<DocumentResult, { status: "saved" }>;
}
export function posted(r: MoneyResult): Extract<MoneyResult, { status: "posted" }> {
  if (r.status === "refused") refusal(r.errors);
  if (r.status !== "posted") fail("BAD_INPUT", "The ledger held this for approval instead of posting it.");
  return r as Extract<MoneyResult, { status: "posted" }>;
}

export interface LineInput { accountId?: unknown; description?: unknown; quantity?: unknown; unitPrice?: unknown }
export interface InvoiceInput {
  customerId?: unknown; issuedOn?: unknown; dueOn?: unknown; reference?: unknown; memo?: unknown; lines?: unknown;
}

/** Item balances (what is open on each open item), the same sum the document store uses. */
export async function itemBalances(c: SqlClient, orgId: string, ids: readonly string[]): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  if (!ids.length) return out;
  const { rows } = await c.query(
    `with moves as (
       select subledger_record_id as item_id, tx_amount as tx from journal_line where org_id = $1 and subledger_record_id = any($2::uuid[])
       union all select debit_item_id, -amount from settlement where org_id = $1 and debit_item_id = any($2::uuid[])
       union all select credit_item_id, amount from settlement where org_id = $1 and credit_item_id = any($2::uuid[]))
     select item_id, sum(tx)::text as tx from moves group by item_id`, [orgId, [...ids]]);
  for (const r of rows) out.set(String(r.item_id), BigInt(String(r.tx)));
  return out;
}

/** One document as the books screens list it: worked out from the document, its version and its open items. */
export interface DocRow {
  id: string;
  docStatus: string;
  number: string | null;
  version: number;
  createdBy: string;
  createdByName: string | null;
  partyId: string | null;
  partyName: string | null;
  header: Row;
  totalCents: number;
  /** Still open, as a positive amount whichever side the item is on. */
  openCents: number;
  itemIds: string[];
  /** The last settlement's date on the document's items. */
  lastSettledOn: string | null;
  journalIds: string[];
}

/**
 * What every books screen shares: the ledger's document and payment services
 * on Postgres, the settings, and reading documents with what is still open.
 * Desk's own screens (invoices, bills, expenses) are thin layers over it.
 */
/** What someone hears when another change to the same thing is under way. */
export const BUSY_MESSAGE = "Someone else is changing this at the same moment. Reload to see where it stands, then try again.";

export class BooksCore {
  readonly docs: PgDocumentStore;
  readonly documents: DocumentService;
  readonly payments: PaymentService;

  constructor(readonly pool: SqlPool, readonly orgId: string, readonly link: LedgerLink, readonly now: () => Date = () => new Date()) {
    this.docs = new PgDocumentStore(pool, orgId);
    const engine = new PostingEngine(link.store);
    this.documents = new DocumentService(this.docs, engine, { now: () => this.now().toISOString() });
    this.payments = new PaymentService(this.docs, engine);
  }

  today(): string { return localDay(this.now()); }
  /**
   * Refuses a date no open period covers (QA round 2): a bill or expense dated
   * where the books have no period, or in a closed month, would be accepted
   * and then never approvable. Checked at entry instead.
   */
  async requirePeriod(entityId: string, date: string): Promise<void> {
    const p = await this.tx(async (c) => (await c.query(
      `select coalesce(s.status, 'open') as status from fiscal_period p join entity e on e.fiscal_calendar_id = p.calendar_id and e.org_id = p.org_id
         left join period_status s on s.org_id = p.org_id and s.entity_id = e.id and s.period_id = p.id and s.module = 'gl'
        where e.id = $1 and p.kind = 'normal' and $2::date between p.start_date and p.end_date limit 1`, [entityId, date])).rows[0], true);
    if (!p) fail("BAD_INPUT", `The books have no period for ${date}. Check the date.`);
    if (p!.status === "closed") fail("DOCUMENT_STATE", "That date falls in a month whose books are closed. A partner or owner can reopen the month in Settings.");
    if (p!.status === "not_yet_open") fail("BAD_INPUT", `The books aren't open for ${date} yet. Check the date.`);
  }
  tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> { return staffTx(this.pool, this.orgId, work, readOnly); }
  /**
   * Times this bill or expense has been sent back or resubmitted (QA round 5,
   * R5-L-6). Neither posts, so they add to the version here instead.
   */
  async moves(documentId: string): Promise<number> {
    return this.tx(async (c) => Number((await c.query("select moves from desk_document_move where org_id = $1 and document_id = $2", [this.orgId, documentId])).rows[0]?.moves ?? 0), true);
  }
  async moved(documentId: string): Promise<void> {
    await this.tx((c) => c.query(
      `insert into desk_document_move (org_id, document_id, moves) values ($1, $2, 1)
       on conflict (org_id, document_id) do update set moves = desk_document_move.moves + 1`, [this.orgId, documentId]));
  }
  need(by: DeskUser, action: Action, what: string): void {
    if (by.kind !== "staff" || !can(by, action)) fail("ROLE_NOT_ALLOWED", `You can't ${what}.`);
  }
  async settings(c?: SqlClient): Promise<BooksSettings> {
    const s = c ? await readSettings(c) : await this.tx(readSettings, true);
    return s ?? fail("NOT_CONFIGURED", "The books aren't set up yet. Run server/link-ledger.ts once for this organization.");
  }
  /** The ledger person a desk login posts as, made on their first write. */
  async person(by: DeskUser): Promise<string> {
    await ensurePerson(this.link, by);
    return by.id;
  }

  /** Documents of one kind and direction with what is still open on the items they opened on `controlAccountId`. */
  async rows(c: SqlClient, q: { kind: string; direction: "sales" | "purchase"; controlAccountId: string; entityId: string; onlyId?: string | undefined; expenses?: "only" | "exclude" | undefined }): Promise<DocRow[]> {
    const { rows } = await c.query(
      `select d.id, d.status, d.number, d.current_version + d.event_count + coalesce((select m.moves from desk_document_move m where m.org_id = d.org_id and m.document_id = d.id), 0) as revision, d.created_by, v.header::text as header, v.subtotal::text as subtotal,
              p.name as party_name, u.name as created_by_name, coalesce(to_json(d.journal_ids)::text, '[]') as journal_ids,
              coalesce((select array_agg(distinct l.subledger_record_id::text) from journal_line l
                         where l.org_id = d.org_id and l.journal_id = any(d.journal_ids) and l.subledger_record_id is not null
                           and l.account_id = $3), '{}') as item_ids
         from document d
         join document_version v on v.org_id = d.org_id and v.document_id = d.id and v.version = d.current_version
         left join party p on p.org_id = d.org_id and p.id = (v.header->>'partyId')::uuid
         left join desk_user u on u.org_id = d.org_id and u.id = d.created_by
        where d.org_id = $1 and d.entity_id = $2 and d.kind = $5 and d.direction = $6 and d.status <> 'deleted'
          and ($4::uuid is null or d.id = $4)
          and ($7::text is null or ($7 = 'only') = exists (select 1 from desk_expense e where e.org_id = d.org_id and e.document_id = d.id))
        order by (v.header->>'documentDate') desc, d.number desc nulls first, d.created_at desc`,
      [this.orgId, q.entityId, q.controlAccountId, q.onlyId ?? null, q.kind, q.direction, q.expenses ?? null]);
    const itemIds = rows.flatMap((r) => r.item_ids as string[]);
    const open = await itemBalances(c, this.orgId, itemIds);
    const settledOn = new Map<string, string>();
    if (itemIds.length) {
      const { rows: last } = await c.query(
        `select item_id, max(settlement_date)::text as date from (
           select debit_item_id as item_id, settlement_date from settlement where org_id = $1 and debit_item_id = any($2::uuid[])
           union all select credit_item_id, settlement_date from settlement where org_id = $1 and credit_item_id = any($2::uuid[])) s
          group by item_id`, [this.orgId, itemIds]);
      for (const r of last) settledOn.set(String(r.item_id), String(r.date));
    }
    return rows.map((r) => {
      const header = JSON.parse(String(r.header)) as Row;
      const ids = r.item_ids as string[];
      const openSigned = ids.reduce((t, id) => t + num(open.get(id)), 0);
      return {
        id: String(r.id), docStatus: String(r.status), number: (r.number as string | null) ?? null, version: Number(r.revision),
        createdBy: String(r.created_by), createdByName: (r.created_by_name as string | null) ?? null,
        partyId: (header.partyId as string | undefined) ?? null, partyName: (r.party_name as string | null) ?? null, header,
        totalCents: num(String(r.subtotal)), openCents: Math.abs(openSigned), itemIds: ids,
        lastSettledOn: ids.map((id) => settledOn.get(id)).filter((d): d is string => !!d).sort().at(-1) ?? null,
        journalIds: JSON.parse(String(r.journal_ids)) as string[],
      };
    });
  }

  /** A document's lines, as saved in its current version. */
  async lines(c: SqlClient, documentId: string): Promise<InvoiceLine[]> {
    const setup = await this.link.store.setup();
    const { rows } = await c.query(
      `select v.lines::text as lines from document d
         join document_version v on v.org_id = d.org_id and v.document_id = d.id and v.version = d.current_version
        where d.org_id = $1 and d.id = $2`, [this.orgId, documentId]);
    return (JSON.parse(String(rows[0]!.lines)) as Row[]).map((l) => {
      const accountId = (l.accountId as string | undefined) ?? null;
      const amount = l.amount as { $bigint?: string } | number;
      return {
        accountId, accountName: accountId ? setup.account(accountId)?.name ?? null : null, description: String(l.description ?? ""),
        quantity: String(l.quantity), unitPrice: String(l.unitPrice), amountCents: num(typeof amount === "object" ? amount.$bigint : amount),
      };
    });
  }

  /** What journals posted, line by line, debit and credit in cents. */
  /**
   * Every journal a document ever posted, oldest first: each approval, and
   * each reversal of one (a void, an undone approval). The document keeps only
   * its latest in journal_ids, which lost earlier approvals from the history
   * (QA round 2).
   */
  async documentJournals(c: SqlClient, documentId: string): Promise<{ id: string; reversal: boolean; byName: string | null; at: string }[]> {
    const { rows } = await c.query(
      `with own as (select id from journal where org_id = $1 and source_id = $2::text and source_type like 'document.%')
       select j.id, j.reverses_journal_id is not null as reversal, u.name as by_name, p.committed_at
         from journal j join posting p on p.org_id = j.org_id and p.id = j.posting_id
         left join desk_user u on u.org_id = j.org_id and u.id = p.principal_id
        where j.org_id = $1 and (j.id in (select id from own) or j.reverses_journal_id in (select id from own))
        order by j.sequence_no`, [this.orgId, documentId]);
    return rows.map((r) => ({ id: String(r.id), reversal: !!r.reversal, byName: (r.by_name as string | null) ?? null, at: new Date(r.committed_at as string).toISOString() }));
  }

  async posting(c: SqlClient, journalIds: readonly string[]): Promise<PostingLine[]> {
    if (!journalIds.length) return [];
    const setup = await this.link.store.setup();
    const { rows } = await c.query(
      `select l.account_id, l.functional_amount::text as amount from journal_line l join journal j on j.id = l.journal_id
        where l.org_id = $1 and l.journal_id = any($2::uuid[]) order by j.sequence_no, l.line_no`, [this.orgId, [...journalIds]]);
    return rows.map((l) => {
      const a = setup.account(String(l.account_id));
      const amt = BigInt(String(l.amount));
      return { accountId: String(l.account_id), accountCode: a?.code ?? "", accountName: a?.name ?? "", debitCents: amt > 0n ? num(amt) : 0, creditCents: amt < 0n ? num(-amt) : 0 };
    });
  }

  /** Payments and other settlements on the items, oldest first. */
  async settlements(c: SqlClient, itemIds: readonly string[]): Promise<InvoicePayment[]> {
    if (!itemIds.length) return [];
    const { rows } = await c.query(
      `select settlement_date::text as date, amount::text as amount from settlement
        where org_id = $1 and (debit_item_id = any($2::uuid[]) or credit_item_id = any($2::uuid[])) order by settlement_date, recorded_at`,
      [this.orgId, [...itemIds]]);
    return rows.map((p) => ({ date: String(p.date), amountCents: num(String(p.amount)) }));
  }

  /** Whether a money request under this key already posted, in the person's own key scope. */
  /**
   * The ledger key for one party's payment in a pay run. It names the exact set
   * of documents the run pays, so a retry of the same run finds what it already
   * paid, and the same run id reused for a different set never skips anything.
   */
  static runKey(kind: "bill-run" | "expense-run", runId: string, documentIds: readonly string[], partyId: string): string {
    const set = createHash("sha256").update([...new Set(documentIds)].sort().join(",")).digest("hex").slice(0, 32);
    return `desk:${kind}:${runId}:${set}:${partyId}`;
  }

  /**
   * Whether this person's payment with this key already posted. The ledger
   * scopes keys by person, so the same key sent by someone else would post a
   * second payment (QA round 2): a key already used by another person is refused.
   */
  async landed(principalId: string, key: string): Promise<boolean> {
    // The key is claimed for this person, and the claim committed, before anything posts (QA round 3, M-3):
    // two people sending the same key at the same moment queue on the claim, and the second is refused.
    const scopes = await this.tx(async (c) => {
      const mine = await c.query(
        "insert into desk_payment_key (org_id, request_key, principal_id) values ($1, $2, $3) on conflict do nothing returning principal_id",
        [this.orgId, key, principalId]);
      if (!mine.rows.length) {
        const owner = (await c.query("select principal_id from desk_payment_key where org_id = $1 and request_key = $2", [this.orgId, key])).rows[0];
        if (owner && String(owner.principal_id) !== principalId) fail("ID_TAKEN", "That payment id was already used for another person's payment. Start again.");
      }
      return (await c.query("select key_scope from posting where org_id = $1 and request_key = $2", [this.orgId, key])).rows.map((r) => String(r.key_scope));
    });
    // Keys posted before claims existed.
    if (scopes.some((x) => x !== principalId)) fail("ID_TAKEN", "That payment id was already used for another person's payment. Start again.");
    return scopes.includes(principalId);
  }

  /** Runs work holding a short lease on each of these bills or expenses (QA round 3, M-1, M-2); see busy.ts. */
  whileBusy<T>(ids: readonly string[], work: () => Promise<T>, options: { waitMs?: number } = {}): Promise<T> {
    return whileBusy(this.pool, this.orgId, ids, work, () => fail("VERSION_STALE", BUSY_MESSAGE), options);
  }

  /**
   * Saves a new draft. The caller's request ID makes a retry find the draft
   * its first try saved, instead of saving a second one.
   */
  async newDraft(by: DeskUser, requestId: string, content: unknown, save: () => Promise<DocumentResult>): Promise<{ documentId: string; replay: boolean }> {
    // What this request asks for (QA round 2): the same id with different content is refused, as payments are.
    const hash = createHash("sha256").update(JSON.stringify(content)).digest("hex");
    const claim = await this.tx(async (c) => {
      const ins = await c.query(
        `insert into desk_books_draft (org_id, request_id, created_by, request_hash) values ($1, $2, $3, $4) on conflict do nothing returning request_id`,
        [this.orgId, requestId, by.id, hash]);
      if (ins.rows.length) return { mine: true as const };
      const { rows } = await c.query(
        `select document_id, created_by, request_hash, claimed_at < now() - interval '2 minutes' as stale from desk_books_draft where org_id = $1 and request_id = $2 for update`,
        [this.orgId, requestId]);
      const r = rows[0]!;
      if (String(r.created_by) !== by.id) fail("ID_TAKEN", "That request id is already used.");
      if (r.request_hash && r.request_hash !== hash) fail("ID_TAKEN", "That request id was already used for a different draft. Start a new one.");
      if (r.document_id) return { documentId: String(r.document_id) };
      // A first try that never finished: take the claim over after two minutes.
      if (!r.stale) fail("ID_TAKEN", "This is still being saved. Try again in a moment.");
      await c.query("update desk_books_draft set claimed_at = now(), request_hash = coalesce(request_hash, $3) where org_id = $1 and request_id = $2", [this.orgId, requestId, hash]);
      return { mine: true as const };
    });
    if ("documentId" in claim) return { documentId: claim.documentId, replay: true };
    const giveBack = () => this.tx((c) => c.query("delete from desk_books_draft where org_id = $1 and request_id = $2 and document_id is null", [this.orgId, requestId]));
    let result: DocumentResult;
    try { result = await save(); } catch (e) { await giveBack(); throw e; }
    if (result.status !== "saved") { await giveBack(); saved(result); }
    const documentId = saved(result).documentId;
    await this.tx((c) => c.query("update desk_books_draft set document_id = $3 where org_id = $1 and request_id = $2", [this.orgId, requestId, documentId]));
    return { documentId, replay: false };
  }

  /**
   * The ledger's own accounts (rounding, exchange gains and losses), which take
   * only what the ledger posts: never a line someone types (QA round 2), a
   * mileage trip included (QA round 3, M-4).
   */
  async systemAccounts(): Promise<Set<string>> {
    const setup = await this.link.store.setup();
    const entity = setup.entity((await this.settings()).entityId);
    return new Set([entity?.roundingAccountId, entity?.realizedFxAccountId, entity?.unrealizedFxAccountId].filter((x): x is string => !!x));
  }

  /** Validates a document's lines and the account type each may use. */
  async lineInputs(raw: unknown, type: "revenue" | "expense"): Promise<{ accountId: string; description: string; quantity: string; unitPrice: string }[]> {
    if (!Array.isArray(raw) || raw.length === 0) fail("BAD_INPUT", "Add at least one line.");
    if ((raw as unknown[]).length > 100) fail("BAD_INPUT", "A document has at most 100 lines.");
    const setup = await this.link.store.setup();
    const system = await this.systemAccounts();
    const lines = (raw as LineInput[]).map((l, i) => {
      const accountId = uuidOf(l?.accountId, `line ${i + 1} account`);
      const a = setup.account(accountId);
      if (!a || a.type !== type || a.controlSubledger || a.activeTo !== undefined || system.has(accountId)) fail("BAD_INPUT", `Line ${i + 1}: pick ${type === "revenue" ? "a revenue" : "an expense"} account.`);
      const description = textOf(l.description, `line ${i + 1} description`, 500) ?? fail("BAD_INPUT", `Line ${i + 1} needs a description.`);
      const quantity = amountText(l.quantity, "quantity", i + 1);
      const unitPrice = amountText(l.unitPrice, "price", i + 1);
      return { accountId, description, quantity, unitPrice };
    });
    // No document comes to more than one payment can be, so any of them can be paid in full (QA round 3, L-8).
    const total = lines.reduce((t, l) => t + decimalLineCents(l.quantity, l.unitPrice), 0n);
    if (total > BigInt(MAX_CENTS)) fail("BAD_INPUT", `This comes to more than $${(MAX_CENTS / 100).toLocaleString("en-US")}.00, the most one payment can be. Split it into smaller documents.`);
    // A document that comes to $0.00 (0.000001 × 0.000001) saved as a draft and then could never be created (QA round 2).
    if (lines.every((l) => decimalLineCents(l.quantity, l.unitPrice) === 0n)) fail("BAD_INPUT", "This comes to $0.00. Check the quantities and prices.");
    return lines;
  }
}

/**
 * A line's quantity or price as the exact decimal the ledger takes, or a
 * refusal that says what is wrong with it (QA round 3, L-8): a comma, an
 * exponent, too many decimals, a minus sign or zero, rather than one message
 * for all of them.
 */
export function amountText(v: unknown, what: "quantity" | "price", line: number): string {
  const t = typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
  const no = (why: string): never => fail("BAD_INPUT", `Line ${line}: the ${what} ${why}`);
  if (t === "") return no("is missing.");
  if (/^-/.test(t)) return no("must be above zero.");
  if (t.includes(",")) return no("must be written without commas, such as 1000 rather than 1,000.");
  if (/e/i.test(t)) return no("must be written out in full, such as 100 rather than 1e2.");
  if (/^\d*\.\d{7,}$/.test(t)) return no("can have at most 6 decimal places.");
  if (/^\d{13,}(\.\d*)?$/.test(t)) return no("is too large.");
  if (!DECIMAL.test(t)) return no("must be a number, such as 12.50.");
  if (Number(t) <= 0) return no("must be above zero.");
  return t;
}

/** quantity × unit price in cents, as the ledger works it out (half away from zero). */
export function decimalLineCents(quantity: string, price: string): bigint {
  const q = parseDecimal(quantity), p = parseDecimal(price);
  return roundDiv(q.digits * p.digits * pow10(2), pow10(q.scale + p.scale));
}

export class DeskBooks {
  readonly core: BooksCore;

  constructor(pool: SqlPool, orgId: string, link: LedgerLink, now: () => Date = () => new Date()) {
    this.core = new BooksCore(pool, orgId, link, now);
  }

  /** The accounts a line may name: revenue for invoices, expense for bills and expenses. */
  async accounts(by: DeskUser): Promise<{ revenue: BookAccount[]; expense: BookAccount[] }> {
    this.core.need(by, "books:view", "see the books");
    await this.core.settings();
    const all = (await this.core.link.store.setup()).allAccounts()
      .filter((a) => !a.statistical && !a.controlSubledger && a.activeTo === undefined)
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type }));
    // The ledger's own accounts (rounding, exchange gains and losses) are never offered (QA round 3, L-6).
    const system = await this.core.systemAccounts();
    const usable = all.filter((a) => !system.has(a.id));
    return { revenue: usable.filter((a) => a.type === "revenue"), expense: usable.filter((a) => a.type === "expense") };
  }

  // -- reading ---------------------------------------------------------------

  private async invoiceRows(c: SqlClient, s: BooksSettings, onlyId?: string): Promise<(InvoiceRow & { itemIds: string[]; header: Row; journalIds: string[] })[]> {
    const today = this.core.today();
    return (await this.core.rows(c, { kind: "invoice", direction: "sales", controlAccountId: s.receivablesAccountId, entityId: s.entityId, onlyId }))
      .map((r) => {
        const due = (r.header.dueDate as string | undefined) ?? null;
        let status: InvoiceStatus;
        if (r.docStatus === "voided") status = "voided";
        else if (r.docStatus !== "approved") status = "draft";
        else if (r.openCents <= 0) status = "paid";
        else if (due && due < today) status = "late";
        else if (r.openCents < r.totalCents) status = "part_paid";
        else status = "owed";
        return {
          id: r.id, number: r.number, customerId: r.partyId, customerName: r.partyName,
          issuedOn: String(r.header.documentDate), dueOn: due, totalCents: r.totalCents, openCents: status === "voided" || status === "draft" ? 0 : r.openCents, status,
          daysLate: status === "late" ? daysBetween(due!, today) : null, paidOn: status === "paid" ? r.lastSettledOn : null,
          version: r.version, createdBy: r.createdBy, createdByName: r.createdByName, itemIds: r.itemIds, header: r.header, journalIds: r.journalIds,
        };
      });
  }

  async listInvoices(by: DeskUser, filter: { status?: unknown } = {}): Promise<InvoiceList> {
    this.core.need(by, "books:view", "see the books");
    return this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const all = (await this.invoiceRows(c, s)).map(({ itemIds: _i, header: _h, journalIds: _j, ...row }) => row);
      const created = all.filter((i) => i.status !== "draft" && i.status !== "voided");
      const paid = all.filter((i) => i.status === "paid" && i.paidOn);
      const want = filter.status;
      const shown = want === "draft" ? all.filter((i) => i.status === "draft")
        : want === "owed" ? all.filter((i) => i.status === "owed" || i.status === "late" || i.status === "part_paid")
        : want === "paid" ? all.filter((i) => i.status === "paid")
        : all;
      return {
        today: this.core.today(), invoices: shown,
        owedCents: created.reduce((t, i) => t + i.openCents, 0),
        lateCents: created.filter((i) => i.status === "late").reduce((t, i) => t + i.openCents, 0),
        avgDaysToPay: paid.length ? Math.round(paid.reduce((t, i) => t + daysBetween(i.issuedOn, i.paidOn!), 0) / paid.length) : null,
        paysLate: paysLate(all),
      };
    }, true);
  }

  async getInvoice(by: DeskUser, invoiceId: string): Promise<InvoiceDetail> {
    this.core.need(by, "books:view", "see the books");
    const id = uuidOf(invoiceId, "invoice");
    return this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const row = (await this.invoiceRows(c, s, id))[0] ?? fail("NOT_FOUND", "No such invoice.");
      const { itemIds, header, journalIds, ...rest } = row;
      return {
        ...rest, reference: (header.reference as string | undefined) ?? null, memo: (header.memo as string | undefined) ?? null,
        // A voided invoice shows what it posted and the reversal, not the reversal alone.
        lines: await this.core.lines(c, id), posting: row.status === "draft" ? [] : await this.core.posting(c, row.status === "voided" ? (await this.core.documentJournals(c, id)).map((j) => j.id) : journalIds),
        payments: await this.core.settlements(c, itemIds),
      };
    }, true);
  }

  // -- writing ---------------------------------------------------------------

  private async invoiceRequest(s: BooksSettings, input: InvoiceInput) {
    const customerId = uuidOf(input.customerId, "customer");
    const issuedOn = dayOf(input.issuedOn, "invoice date");
    // Like expenses: nothing dated after today, so every screen and the statements count the same invoices (QA M4).
    if (issuedOn > this.core.today()) fail("BAD_INPUT", "An invoice can't be dated in the future. Date it today, and set the due date.");
    await this.core.requirePeriod(s.entityId, issuedOn);
    const dueOn = input.dueOn === undefined || input.dueOn === null || input.dueOn === "" ? undefined : dayOf(input.dueOn, "due date");
    if (dueOn && dueOn < issuedOn) fail("BAD_INPUT", "The due date can't be before the invoice date.");
    const lines = await this.core.lineInputs(input.lines, "revenue");
    return {
      header: {
        entityId: s.entityId, partyId: customerId, documentDate: issuedOn, ...(dueOn ? { dueDate: dueOn } : {}),
        currency: "USD", taxMode: "none" as const,
        reference: textOf(input.reference, "reference", 100), memo: textOf(input.memo, "note", 1000),
      },
      lines,
    };
  }

  /** Saves a new draft invoice. A retry with the same request id finds the first draft. */
  async createDraft(by: DeskUser, input: InvoiceInput & { id?: unknown }): Promise<InvoiceDetail> {
    this.core.need(by, "books:draft", "draft invoices");
    const requestId = uuidOf(input.id, "request");
    const s = await this.core.settings();
    const req = await this.invoiceRequest(s, input);
    const principalId = await this.core.person(by);
    const { documentId } = await this.core.newDraft(by, requestId, { kind: "invoice", header: req.header, lines: req.lines },
      () => this.core.documents.saveDraft({ kind: "invoice", direction: "sales", principalId, header: req.header, lines: req.lines }));
    return this.getInvoice(by, documentId);
  }

  private async loadInvoice(id: string, s: BooksSettings) {
    const r = await this.core.docs.loadDocument(id);
    if (!r || r.kind !== "invoice" || r.direction !== "sales" || r.entityId !== s.entityId || r.status === "deleted") fail("NOT_FOUND", "No such invoice.");
    return r!;
  }

  /** Saves a changed draft. The version says which one the editor started from. */
  async updateDraft(by: DeskUser, invoiceId: string, input: InvoiceInput & { expectedVersion?: unknown }): Promise<InvoiceDetail> {
    this.core.need(by, "books:draft", "edit invoices");
    const id = uuidOf(invoiceId, "invoice");
    const asked = versionOf(input.expectedVersion);
    const s = await this.core.settings();
    const doc = await this.loadInvoice(id, s);
    if (doc.status !== "draft") fail("DOCUMENT_STATE", "Only a draft invoice can be changed.");
    const expectedVersion = ledgerVersionFor(doc, asked);
    const req = await this.invoiceRequest(s, input);
    saved(await this.core.documents.saveDraft({
      documentId: id, expectedVersion, kind: "invoice", direction: "sales", principalId: await this.core.person(by), header: req.header, lines: req.lines,
    }));
    return this.getInvoice(by, id);
  }

  /** Deletes a draft. Nothing that posted is ever removed. */
  async deleteDraft(by: DeskUser, invoiceId: string, input: { expectedVersion?: unknown }): Promise<void> {
    this.core.need(by, "books:draft", "delete draft invoices");
    const id = uuidOf(invoiceId, "invoice");
    const doc = await this.loadInvoice(id, await this.core.settings());
    if (doc.status !== "draft") fail("DOCUMENT_STATE", "Only a draft invoice can be deleted.");
    const version = ledgerVersionFor(doc, versionOf(input.expectedVersion));
    saved(await this.core.documents.deleteDraft(id, version));
  }

  /**
   * Creates the invoice: one commit posts its journal (accounts receivable
   * debit, revenue credit), issues its number and opens what the customer
   * owes. A retry after it landed gets the same invoice back.
   */
  async create(by: DeskUser, invoiceId: string, input: { expectedVersion?: unknown }): Promise<InvoiceDetail> {
    this.core.need(by, "books:post", "create invoices");
    const id = uuidOf(invoiceId, "invoice");
    const doc = await this.loadInvoice(id, await this.core.settings());
    const version = ledgerVersionFor(doc, versionOf(input.expectedVersion), "approved");
    if (doc.status === "draft" || doc.status === "submitted") {
      // An archived customer takes no new invoices, not even from a draft made before it was archived (QA M7).
      const v = await this.core.docs.loadVersion(id, version);
      const partyId = v?.header.partyId as string | undefined;
      if (partyId && (await this.core.link.store.setup()).party(partyId)?.archived) fail("DOCUMENT_STATE", "This customer is archived. Restore the customer before creating the invoice.");
    }
    saved(await this.core.documents.approve(id, version, await this.core.person(by)));
    return this.getInvoice(by, id);
  }

  /**
   * Records money the customer paid against the invoice, into the operating
   * account. The request ID is the posting's idempotency key: a retry posts
   * nothing more. Refused above what is still owed, before the invoice date,
   * or in the future.
   */
  async receivePayment(by: DeskUser, invoiceId: string, input: { id?: unknown; date?: unknown; amountCents?: unknown; reference?: unknown }): Promise<InvoiceDetail> {
    this.core.need(by, "books:post", "record payments");
    const id = uuidOf(invoiceId, "invoice");
    const requestId = uuidOf(input.id, "request");
    const date = dayOf(input.date, "payment date");
    const cents = centsOf(input.amountCents, "amount");
    const reference = textOf(input.reference, "reference", 100);
    const s = await this.core.settings();
    const principalId = await this.core.person(by);
    // What was owed when this request arrived, before any wait for the lease: a payment that fitted then but
    // not after another one landed meanwhile lost a race (409), not a typo (400) (QA round 5, R5-L-7).
    const owedBefore = (await this.core.tx(async (c) => this.invoiceRows(c, s, id), true))[0]?.openCents ?? 0;
    // The invoice's lease, shared with void (QA round 4, C-1): a payment and a void never overlap, so each one's checks see the other's result.
    return this.core.whileBusy([id], async () => {
      await this.receivePaymentLeased(s, id, principalId, requestId, date, cents, reference, owedBefore);
      return this.getInvoice(by, id);
    }, { waitMs: INVOICE_WAIT_MS });
  }

  private async receivePaymentLeased(s: BooksSettings, id: string, principalId: string, requestId: string, date: string, cents: number, reference: string | undefined, owedBefore: number): Promise<void> {
    const record = await this.loadInvoice(id, s);
    const key = `desk:invoice-payment:${requestId}`;
    const row = (await this.core.tx(async (c) => this.invoiceRows(c, s, id), true))[0]!;
    if (record.status !== "approved" || row.itemIds.length !== 1 || !row.customerId) fail("DOCUMENT_STATE", "Only a created invoice takes a payment.");
    // A retry of a payment that already landed skips the checks below (it would now look like too much):
    // the ledger answers it with the first result, or refuses it if the request differs.
    if (!(await this.core.landed(principalId, key))) {
      if (date > this.core.today()) fail("BAD_INPUT", "The payment date can't be in the future.");
      if (date < row.issuedOn) fail("BAD_INPUT", "The payment date can't be before the invoice date.");
      if (cents > row.openCents) {
        if (cents <= owedBefore) fail("DOCUMENT_STATE", `Someone else recorded a payment on this at the same time. Only $${centsToDecimal(row.openCents)} is still owed now.`);
        fail("BAD_INPUT", `That's more than the $${centsToDecimal(row.openCents)} still owed.`);
      }
    }
    posted(await this.core.payments.record({
      key, principalId, entityId: s.entityId, partyId: row.customerId!, role: "customer", direction: "in", date, currency: "USD",
      amount: centsToDecimal(cents), via: { accountId: s.bankAccountId }, applications: [{ itemId: row.itemIds[0]!, amount: centsToDecimal(cents) }],
      ...(reference ? { reference } : {}),
    }));
  }

  /**
   * Voids a created invoice for good: reverses its journal and keeps its number.
   * Refused once it has a payment. The payment check runs holding the invoice's
   * lease, the one a payment holds while it posts (QA round 4, C-1), so a
   * payment can't land between the check and the void: the ledger's void would
   * otherwise release it and leave the customer's cash unapplied.
   */
  async void(by: DeskUser, invoiceId: string, input: { expectedVersion?: unknown }): Promise<InvoiceDetail> {
    this.core.need(by, "books:post", "void invoices");
    const id = uuidOf(invoiceId, "invoice");
    const asked = versionOf(input.expectedVersion);
    const s = await this.core.settings();
    const principalId = await this.core.person(by);
    await this.core.whileBusy([id], async () => {
      const record = await this.loadInvoice(id, s);
      if (record.status === "approved") {
        const row = (await this.core.tx(async (c) => this.invoiceRows(c, s, id), true))[0]!;
        if (row.openCents < row.totalCents) fail("DOCUMENT_STATE", "This invoice has a payment against it, so it can't be voided.");
      }
      const version = ledgerVersionFor(record, asked, "voided");
      saved(await this.core.documents.void(id, version, principalId));
    }, { waitMs: INVOICE_WAIT_MS });
    return this.getInvoice(by, id);
  }
}
