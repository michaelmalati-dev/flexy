// Bills: what Taper owes its suppliers. A bill is a ledger purchase invoice
// (packages/documents); approving it is the ledger posting (expense debit by
// line, accounts payable credit) and opens what Taper owes. Paying bills is a
// ledger payment out of the operating account, one per supplier.
//
// The approval rules (decision 21 in the status doc, from the mockups and
// Wellhead Payables):
//   - whoever entered a bill never approves it;
//   - a bill over $500 needs a partner or owner; at $500 or less any member
//     and above may approve it;
//   - a bill that looks like a duplicate is approved only when the approver
//     says so on purpose, and that choice is recorded.
// Members and above enter bills (`books:draft`); partners and owners add
// suppliers and pay bills (`books:post`).
//
// A possible duplicate is worked out on read against every other bill that
// isn't deleted or voided: the same supplier and bill number; the same
// supplier and amount within 45 days; or the same bill number and amount at
// another supplier.

import type { SqlClient, SqlPool } from "@flexy/db";
import { oneLine } from "./one-line";
import type { Party } from "@flexy/ledger";
import type { DeskUser } from "./auth";
import {
  BooksCore, centsToDecimal, dayOf, daysBetween, fail, posted, saved, textOf, uuidOf, versionOf,
  ledgerVersionFor, revisionOf, type BooksSettings, type DocRow, type InvoiceLine, type InvoicePayment, type PostingLine,
} from "./books";
import type { LedgerLink } from "./ledger-link";
import { can } from "./permissions";
import { changers, recordChange } from "./changes";

/** Bills above this need a partner or owner to approve them ($500). */
export const BILL_APPROVAL_LIMIT_CENTS = 50_000;
export const DUPLICATE_WINDOW_DAYS = 45;

export type BillStatus = "draft" | "sent_back" | "needs_approval" | "to_pay" | "late" | "part_paid" | "paid" | "voided";

export interface PossibleDuplicate { id: string; number: string | null; reference: string | null; supplierName: string | null; billDate: string; totalCents: number; status: BillStatus; reason: string }

export interface BillRow {
  id: string;
  number: string | null;
  supplierId: string | null;
  supplierName: string | null;
  /** The supplier's own invoice number. */
  reference: string | null;
  billDate: string;
  dueOn: string | null;
  totalCents: number;
  openCents: number;
  status: BillStatus;
  daysLate: number | null;
  paidOn: string | null;
  version: number;
  enteredBy: string;
  enteredByName: string | null;
  approvedByName: string | null;
  /** Why it was sent back, or that its approval was undone. */
  sentBackNote: string | null;
  duplicates: PossibleDuplicate[];
  /** "partner" over $500, else "member". */
  approvalTier: "member" | "partner";
  /** Why the person asking can't approve it, or null if they can (only while it needs approval). */
  cannotApprove: string | null;
}

export interface BillEvent { kind: "entered" | "approved" | "sent_back" | "undone" | "duplicate_approved"; note: string | null; actorName: string | null; at: string }
export interface BillDetail extends BillRow {
  memo: string | null;
  lines: InvoiceLine[];
  posting: PostingLine[];
  payments: InvoicePayment[];
  history: BillEvent[];
}
export interface BillList {
  today: string;
  bills: BillRow[];
  needsApprovalCount: number;
  needsApprovalCents: number;
  toPayCents: number;
  lateCents: number;
}
export interface Supplier {
  id: string; name: string; email: string | null; termsDays: number; defaultAccountId: string | null; defaultAccountName: string | null;
  version: number;
  /** What Taper owes the supplier on approved bills, and how many bills it has (not deleted or voided). */
  owedCents: number; bills: number;
  /** Bills not yet paid or still waiting: while there are any, it can't be archived. */
  openBills: number;
  /** What was paid to it since January 1 (payments on accounts payable, reversals left out). */
  paidThisYearCents: number;
  /** Its type, such as "Hosting" or "Contractor" (decision 41, kept in Desk); null for none. */
  type: string | null;
}

const SUPPLIER_TYPE_MAX = 40;
/** A supplier type as typed: one line, trimmed; empty means none. */
function supplierType(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") fail("BAD_INPUT", "The supplier's type must be text.");
  const t = (v as string).replace(/\s+/g, " ").trim();
  if (t.length > SUPPLIER_TYPE_MAX) fail("BAD_INPUT", `A supplier's type can be at most ${SUPPLIER_TYPE_MAX} characters.`);
  return t || null;
}

export interface BillInput { supplierId?: unknown; reference?: unknown; billDate?: unknown; dueOn?: unknown; memo?: unknown; lines?: unknown }

const norm = (s: string | null) => (s ?? "").trim().toLowerCase();

/** The other bills this one may duplicate, with the reason, by the three rules above. */
export function possibleDuplicates(bill: { id: string; supplierId: string | null; reference: string | null; billDate: string; totalCents: number },
  others: readonly { id: string; number: string | null; supplierId: string | null; supplierName: string | null; reference: string | null; billDate: string; totalCents: number; status: BillStatus }[]): PossibleDuplicate[] {
  const out: PossibleDuplicate[] = [];
  for (const o of others) {
    if (o.id === bill.id || o.status === "voided") continue;
    const sameSupplier = o.supplierId !== null && o.supplierId === bill.supplierId;
    const sameRef = norm(bill.reference) !== "" && norm(o.reference) === norm(bill.reference);
    const sameAmount = o.totalCents === bill.totalCents;
    let reason: string | null = null;
    if (sameSupplier && sameRef) reason = "Same supplier and bill number.";
    else if (sameSupplier && sameAmount && Math.abs(daysBetween(o.billDate, bill.billDate)) <= DUPLICATE_WINDOW_DAYS) reason = `Same supplier and amount within ${DUPLICATE_WINDOW_DAYS} days.`;
    else if (!sameSupplier && sameRef && sameAmount) reason = "Same bill number and amount at another supplier.";
    if (reason) {
      const { supplierId: _s, ...rest } = o;
      out.push({ ...rest, reason });
    }
  }
  return out;
}

export class DeskBills {
  readonly core: BooksCore;

  constructor(pool: SqlPool, orgId: string, link: LedgerLink, now: () => Date = () => new Date()) {
    this.core = new BooksCore(pool, orgId, link, now);
  }

  /** Why `by` can't approve a bill entered by `enteredBy` (and changed by `changedBy`) for this amount, or null if they can. */
  static cannotApprove(by: DeskUser, bill: { enteredBy: string; totalCents: number; changedBy?: readonly string[] }): string | null {
    if (by.kind !== "staff" || !can(by, "books:draft")) return "You can't approve bills.";
    if (by.id === bill.enteredBy) return "You entered this bill, so someone else approves it.";
    if (bill.changedBy?.includes(by.id)) return "You changed this bill, so someone else approves it.";
    if (bill.totalCents > BILL_APPROVAL_LIMIT_CENTS && !can(by, "books:approve_bill")) return "Bills over $500 need a partner or owner to approve them.";
    return null;
  }

  // -- reading ---------------------------------------------------------------

  private async billRows(c: SqlClient, s: BooksSettings, by: DeskUser, onlyId?: string): Promise<(BillRow & { raw: DocRow })[]> {
    const today = this.core.today();
    // Card charges are purchase invoices too, but they are expenses, not bills.
    const all = await this.core.rows(c, { kind: "invoice", direction: "purchase", controlAccountId: s.payablesAccountId, entityId: s.entityId, expenses: "exclude" });
    const ids = all.map((r) => r.id);
    const lastEvent = new Map<string, { kind: string; note: string | null; actorName: string | null }>();
    if (ids.length) {
      const { rows } = await c.query(
        `select distinct on (e.document_id) e.document_id, e.kind, e.note, u.name as actor_name from desk_bill_event e
           left join desk_user u on u.org_id = e.org_id and u.id = e.actor_id
          where e.org_id = $1 and e.document_id = any($2::uuid[]) and e.kind in ('sent_back', 'undone')
          order by e.document_id, e.seq desc`, [this.core.orgId, ids]);
      for (const r of rows) lastEvent.set(String(r.document_id), { kind: String(r.kind), note: (r.note as string | null) ?? null, actorName: (r.actor_name as string | null) ?? null });
    }
    const changed = await changers(c, "bill", ids);
    const approver = new Map<string, string>();
    const firstJournals = all.filter((r) => r.docStatus === "approved" && r.journalIds[0]).map((r) => r.journalIds[0]!);
    if (firstJournals.length) {
      const { rows } = await c.query(
        `select j.id, u.name from journal j join posting p on p.org_id = j.org_id and p.id = j.posting_id
           left join desk_user u on u.org_id = j.org_id and u.id = p.principal_id
          where j.org_id = $1 and j.id = any($2::uuid[])`, [this.core.orgId, firstJournals]);
      for (const r of rows) approver.set(String(r.id), (r.name as string | null) ?? "someone");
    }
    const base = all.map((r) => {
      const due = (r.header.dueDate as string | undefined) ?? null;
      const ev = lastEvent.get(r.id);
      let status: BillStatus;
      if (r.docStatus === "voided") status = "voided";
      else if (r.docStatus === "submitted") status = "needs_approval";
      else if (r.docStatus === "draft") status = ev ? "sent_back" : "draft";
      else if (r.openCents <= 0) status = "paid";
      else if (due && due < today) status = "late";
      else if (r.openCents < r.totalCents) status = "part_paid";
      else status = "to_pay";
      return {
        raw: r, id: r.id, number: r.number, supplierId: r.partyId, supplierName: r.partyName,
        reference: (r.header.reference as string | undefined) ?? null, billDate: String(r.header.documentDate), dueOn: due,
        totalCents: r.totalCents, openCents: ["draft", "sent_back", "needs_approval", "voided"].includes(status) ? 0 : r.openCents, status,
        daysLate: status === "late" ? daysBetween(due!, today) : null, paidOn: status === "paid" ? r.lastSettledOn : null,
        version: r.version, enteredBy: r.createdBy, enteredByName: r.createdByName,
        approvedByName: r.docStatus === "approved" && r.journalIds[0] ? approver.get(r.journalIds[0]) ?? null : null,
        sentBackNote: status === "sent_back" && ev ? (ev.kind === "undone" ? `Approval undone by ${ev.actorName ?? "someone"}` : `Sent back by ${ev.actorName ?? "someone"}: ${ev.note ?? ""}`) : null,
        approvalTier: r.totalCents > BILL_APPROVAL_LIMIT_CENTS ? "partner" as const : "member" as const,
      };
    });
    return base.filter((b) => !onlyId || b.id === onlyId).map((b) => ({
      ...b,
      duplicates: b.status === "voided" ? [] : possibleDuplicates(b, base),
      cannotApprove: b.status === "needs_approval" ? DeskBills.cannotApprove(by, { ...b, changedBy: [...(changed.get(b.id) ?? [])] }) : null,
    }));
  }

  async list(by: DeskUser, filter: { view?: unknown } = {}): Promise<BillList> {
    this.core.need(by, "books:view", "see the books");
    return this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const all = (await this.billRows(c, s, by)).map(({ raw: _r, ...b }) => b);
      const waiting = all.filter((b) => b.status === "needs_approval");
      const unpaid = all.filter((b) => b.status === "to_pay" || b.status === "late" || b.status === "part_paid");
      const view = filter.view;
      const shown = view === "inbox" ? all.filter((b) => ["draft", "sent_back", "needs_approval"].includes(b.status))
        : view === "to_pay" ? unpaid
        : view === "paid" ? all.filter((b) => b.status === "paid" || b.status === "voided")
        : all;
      return {
        today: this.core.today(), bills: shown,
        needsApprovalCount: waiting.length, needsApprovalCents: waiting.reduce((t, b) => t + b.totalCents, 0),
        toPayCents: unpaid.reduce((t, b) => t + b.openCents, 0), lateCents: unpaid.filter((b) => b.status === "late").reduce((t, b) => t + b.openCents, 0),
      };
    }, true);
  }

  async get(by: DeskUser, billId: string): Promise<BillDetail> {
    this.core.need(by, "books:view", "see the books");
    const id = uuidOf(billId, "bill");
    return this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const row = (await this.billRows(c, s, by, id))[0] ?? fail("NOT_FOUND", "No such bill.");
      const { raw, ...rest } = row;
      const history: BillEvent[] = [{ kind: "entered", note: null, actorName: row.enteredByName, at: "" }];
      const { rows: created } = await c.query("select created_at from document where org_id = $1 and id = $2", [this.core.orgId, id]);
      history[0]!.at = new Date(created[0]!.created_at as string).toISOString();
      const { rows: ev } = await c.query(
        `select e.kind, e.note, u.name as actor_name, e.created_at from desk_bill_event e left join desk_user u on u.org_id = e.org_id and u.id = e.actor_id
          where e.org_id = $1 and e.document_id = $2 order by e.seq`, [this.core.orgId, id]);
      for (const e of ev) history.push({ kind: e.kind as BillEvent["kind"], note: (e.note as string | null) ?? null, actorName: (e.actor_name as string | null) ?? null, at: new Date(e.created_at as string).toISOString() });
      // Every approval, including one later undone (the undo is its own event above).
      for (const j of await this.core.documentJournals(c, id)) {
        if (!j.reversal) history.push({ kind: "approved", note: null, actorName: j.byName ?? "someone", at: j.at });
      }
      history.sort((a, b) => a.at.localeCompare(b.at));
      return {
        ...rest, memo: (raw.header.memo as string | undefined) ?? null, lines: await this.core.lines(c, id),
        posting: raw.docStatus === "approved" || raw.docStatus === "voided" ? await this.core.posting(c, raw.journalIds) : [],
        payments: await this.core.settlements(c, raw.itemIds), history,
      };
    }, true);
  }

  async suppliers(by: DeskUser): Promise<Supplier[]> {
    this.core.need(by, "books:view", "see the books");
    const s = await this.core.settings();
    const setup = await this.core.link.store.setup();
    const yearStart = `${this.core.today().slice(0, 4)}-01-01`;
    const { rows, types, paid } = await this.core.tx(async (c) => ({
      rows: await this.billRows(c, s, by),
      types: new Map((await c.query(
        `select distinct on (party_id) party_id, type from desk_supplier_type where org_id = $1 order by party_id, created_at desc, seq desc`,
        [this.core.orgId])).rows.map((r) => [String(r.party_id), (r.type as string | null) ?? null])),
      paid: new Map((await c.query(
        `select l.party_id, sum(l.functional_amount)::text as paid from journal_line l
           join journal j on j.id = l.journal_id
           join book_layer b on b.id = l.book_layer_id and b.kind = 'base'
          where l.org_id = $1 and l.entity_id = $2 and l.account_id = $3 and l.party_id is not null and l.functional_amount > 0
            and l.effective_date >= $4::date and j.reverses_journal_id is null
            and not exists (select 1 from journal r where r.reverses_journal_id = j.id)
          group by l.party_id`,
        [this.core.orgId, s.entityId, s.payablesAccountId, yearStart])).rows.map((r) => [String(r.party_id), Number(r.paid)])),
    }), true);
    return setup.parties()
      .filter((p) => !p.archived && p.roles.some((r) => r.role === "supplier" && r.controlAccountId === s.payablesAccountId))
      .map((p) => {
        const role = p.roles.find((r) => r.role === "supplier")!;
        const mine = rows.filter((b) => b.supplierId === p.id && b.status !== "voided");
        return {
          id: p.id, name: p.name, email: p.email ?? null, termsDays: role.termsDays, defaultAccountId: role.defaultAccountId ?? null,
          defaultAccountName: role.defaultAccountId ? setup.account(role.defaultAccountId)?.name ?? null : null, version: p.version,
          owedCents: mine.filter((b) => ["to_pay", "late", "part_paid"].includes(b.status)).reduce((t, b) => t + b.openCents, 0), bills: mine.length,
          openBills: mine.filter((b) => b.status !== "paid").length, paidThisYearCents: paid.get(p.id) ?? 0, type: types.get(p.id) ?? null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private usualAccount(setup: Awaited<ReturnType<LedgerLink["store"]["setup"]>>, v: unknown, system: ReadonlySet<string>): string | undefined {
    if (v === undefined || v === null || v === "") return undefined;
    const id = uuidOf(v, "account");
    const a = setup.account(id);
    // Not the ledger's own accounts either (QA round 3, L-6): every bill pre-filled from the supplier would then be refused.
    if (!a || a.type !== "expense" || a.controlSubledger || system.has(id)) fail("BAD_INPUT", "The usual account must be an expense account.");
    return id;
  }

  /**
   * Changes a supplier: name, email, terms and usual account. `expectedVersion`
   * is the version the form opened on; `requestId` makes a retry a no-op. A
   * ledger `party.update` run as the person, like customers.
   */
  async updateSupplier(by: DeskUser, supplierId: string, input: { requestId?: unknown; expectedVersion?: unknown; name?: unknown; email?: unknown; termsDays?: unknown; defaultAccountId?: unknown; type?: unknown }): Promise<Supplier> {
    this.core.need(by, "books:post", "change suppliers");
    const id = uuidOf(supplierId, "supplier");
    const requestId = uuidOf(input.requestId, "request");
    if (typeof input.expectedVersion !== "number" || !Number.isInteger(input.expectedVersion)) fail("BAD_INPUT", "Say which version of the supplier this change started from.");
    const s = await this.core.settings();
    const setup = await this.core.link.store.setup();
    const old = setup.party(id);
    if (!old || old.archived || !old.roles.some((r) => r.role === "supplier" && r.controlAccountId === s.payablesAccountId)) fail("NOT_FOUND", "No such supplier.");
    const type = "type" in input ? supplierType(input.type) : undefined;
    const changes: Record<string, unknown> = {};
    if ("name" in input) changes.name = oneLine(textOf(input.name, "name", 200) ?? fail("BAD_INPUT", "A supplier needs a name."), "name");
    if ("email" in input) changes.email = textOf(input.email, "email", 320) ?? null;
    if ("termsDays" in input || "defaultAccountId" in input) {
      const t = input.termsDays;
      if ("termsDays" in input && (typeof t !== "number" || !Number.isInteger(t) || t < 0 || t > 365)) fail("BAD_INPUT", "Payment terms are a whole number of days, 0 to 365.");
      const acct = "defaultAccountId" in input ? this.usualAccount(setup, input.defaultAccountId, await this.core.systemAccounts()) : undefined;
      changes.roles = old!.roles.map((r) => {
        if (r.role !== "supplier") return r;
        const { defaultAccountId: _old, ...rest } = r;
        const keep = "defaultAccountId" in input ? acct : r.defaultAccountId;
        return { ...rest, ...("termsDays" in input ? { termsDays: t as number } : {}), ...(keep ? { defaultAccountId: keep } : {}) };
      });
    }
    if (Object.keys(changes).length) {
      const r = await this.core.link.commands.execute({
        key: `desk-supplier-update-${requestId}`, principalId: await this.core.person(by),
        command: { type: "party.update", partyId: id, expectedVersion: input.expectedVersion as number, changes: changes as never },
      });
      if (r.status !== "done") {
        const e = r.status === "refused" ? r.errors[0] : undefined;
        fail(e?.code === "VERSION_STALE" ? "VERSION_STALE" : "BAD_INPUT", e?.message ?? "The ledger refused this change.");
      }
    }
    if (type !== undefined) await this.setType(by, id, requestId, type);
    return (await this.suppliers(by)).find((x) => x.id === id) ?? fail("NOT_FOUND", "No such supplier.");
  }

  /** Records a supplier's type when it differs from the one in force. `requestId` makes a retry a no-op. */
  private async setType(by: DeskUser, partyId: string, requestId: string, type: string | null): Promise<void> {
    await this.core.tx(async (c) => {
      if ((await c.query("select 1 from desk_supplier_type where id = $1", [requestId])).rows.length) return;
      const now = (await c.query(
        "select type from desk_supplier_type where org_id = $1 and party_id = $2 order by created_at desc, seq desc limit 1", [this.core.orgId, partyId])).rows[0];
      if ((now?.type ?? null) === type) return;
      await c.query(
        `insert into desk_supplier_type (id, org_id, party_id, type, set_by, created_at) values ($1, $2, $3, $4, $5, $6) on conflict (id) do nothing`,
        [requestId, this.core.orgId, partyId, type, by.id, this.core.now()]);
    });
  }

  /** Takes a supplier off the lists. Refused while it has bills not yet paid or still waiting. */
  async archiveSupplier(by: DeskUser, supplierId: string, input: { requestId?: unknown; expectedVersion?: unknown }): Promise<void> {
    this.core.need(by, "books:post", "change suppliers");
    const id = uuidOf(supplierId, "supplier");
    const requestId = uuidOf(input.requestId, "request");
    if (typeof input.expectedVersion !== "number" || !Number.isInteger(input.expectedVersion)) fail("BAD_INPUT", "Say which version of the supplier this change started from.");
    const sup = (await this.suppliers(by)).find((x) => x.id === id);
    if (!sup) {
      // Archived by an earlier try of this request: nothing more to do.
      const p = (await this.core.link.store.setup()).party(id);
      if (p?.archived) return;
      fail("NOT_FOUND", "No such supplier.");
    }
    const s = await this.core.settings();
    const open = (await this.core.tx((c) => this.billRows(c, s, by), true)).filter((b) => b.supplierId === id && !["paid", "voided"].includes(b.status));
    if (open.length) fail("DOCUMENT_STATE", `${sup!.name} has ${open.length} ${open.length === 1 ? "bill" : "bills"} not yet paid. Pay, void or delete ${open.length === 1 ? "it" : "them"} first.`);
    const r = await this.core.link.commands.execute({
      key: `desk-supplier-archive-${requestId}`, principalId: await this.core.person(by),
      command: { type: "party.update", partyId: id, expectedVersion: input.expectedVersion as number, changes: { archived: true } },
    });
    if (r.status !== "done") fail("BAD_INPUT", r.status === "refused" ? r.errors.map((e) => e.message).join(" ") : "The ledger refused this change.");
  }

  /** Adds a supplier: a ledger party with a supplier role on accounts payable. The id makes a retry a no-op. */
  async addSupplier(by: DeskUser, input: { id?: unknown; name?: unknown; email?: unknown; termsDays?: unknown; defaultAccountId?: unknown; type?: unknown }): Promise<Supplier> {
    this.core.need(by, "books:post", "add suppliers");
    const id = uuidOf(input.id, "supplier");
    const name = oneLine(textOf(input.name, "name", 200) ?? fail("BAD_INPUT", "A supplier needs a name."), "name");
    const email = textOf(input.email, "email", 320);
    const type = supplierType(input.type);
    const termsDays = input.termsDays === undefined || input.termsDays === null || input.termsDays === "" ? 30 : input.termsDays;
    if (typeof termsDays !== "number" || !Number.isInteger(termsDays) || termsDays < 0 || termsDays > 365) fail("BAD_INPUT", "Payment terms are a whole number of days, 0 to 365.");
    const s = await this.core.settings();
    const setup = await this.core.link.store.setup();
    const defaultAccountId = this.usualAccount(setup, input.defaultAccountId, await this.core.systemAccounts());
    const existing = setup.party(id);
    if (existing && !existing.roles.some((r) => r.role === "supplier")) fail("ID_TAKEN", "That id is already used.");
    if (!existing) {
      const party: Omit<Party, "archived" | "version"> = {
        id, name, ...(email ? { email } : {}),
        roles: [{ role: "supplier", controlAccountId: s.payablesAccountId, termsDays: termsDays as number, ...(defaultAccountId ? { defaultAccountId } : {}) }],
        contacts: [], addresses: [], defaultRecipients: {},
      };
      const r = await this.core.link.commands.execute({ key: `desk-supplier-create-${id}`, keyScope: "natural", principalId: await this.core.person(by), command: { type: "party.create", party } });
      if (r.status !== "done") fail("BAD_INPUT", r.status === "refused" ? r.errors.map((e) => e.message).join(" ") : "The ledger refused this supplier.");
      // The supplier's id doubles as the request id of its first type, so a retry adds nothing.
      if (type !== null) await this.setType(by, id, id, type);
    }
    return (await this.suppliers(by)).find((x) => x.id === id) ?? fail("NOT_FOUND", "No such supplier.");
  }

  // -- writing ---------------------------------------------------------------

  private async request(s: BooksSettings, input: BillInput) {
    const supplierId = uuidOf(input.supplierId, "supplier");
    const party = (await this.core.link.store.setup()).party(supplierId);
    if (!party || party.archived || !party.roles.some((r) => r.role === "supplier" && r.controlAccountId === s.payablesAccountId)) fail("BAD_INPUT", "Pick a supplier.");
    const billDate = dayOf(input.billDate, "bill date");
    if (billDate > this.core.today()) fail("BAD_INPUT", "A bill can't be dated in the future. Use the date on the supplier's bill.");
    await this.core.requirePeriod(s.entityId, billDate);
    const dueOn = input.dueOn === undefined || input.dueOn === null || input.dueOn === "" ? undefined : dayOf(input.dueOn, "due date");
    if (dueOn && dueOn < billDate) fail("BAD_INPUT", "The due date can't be before the bill date.");
    const lines = await this.core.lineInputs(input.lines, "expense");
    return {
      header: {
        entityId: s.entityId, partyId: supplierId, documentDate: billDate, ...(dueOn ? { dueDate: dueOn } : {}), currency: "USD", taxMode: "none" as const,
        reference: textOf(input.reference, "bill number", 100), memo: textOf(input.memo, "note", 1000),
      },
      lines,
    };
  }

  private async load(id: string, s: BooksSettings) {
    const r = await this.core.docs.loadDocument(id);
    if (!r || r.kind !== "invoice" || r.direction !== "purchase" || r.entityId !== s.entityId || r.status === "deleted") fail("NOT_FOUND", "No such bill.");
    // A company card charge is a purchase invoice too, but it is an expense, not a bill.
    const isExpense = await this.core.tx(async (c) => (await c.query("select 1 from desk_expense where org_id = $1 and document_id = $2", [this.core.orgId, id])).rows.length > 0, true);
    if (isExpense) fail("NOT_FOUND", "No such bill.");
    return { ...r!, moves: await this.core.moves(id) };
  }

  /** Whether the bill's latest Desk event is this kind: tells a retry from another change that left it in the same state. */
  private async lastEventIs(documentId: string, kind: "sent_back" | "undone"): Promise<boolean> {
    return this.core.tx(async (c) => (await c.query(
      "select kind from desk_bill_event where org_id = $1 and document_id = $2 and kind in ('sent_back', 'undone') order by seq desc limit 1",
      [this.core.orgId, documentId])).rows[0]?.kind === kind, true);
  }

  private async event(documentId: string, kind: "sent_back" | "undone" | "duplicate_approved", by: DeskUser, note: string | null): Promise<void> {
    await this.core.tx((c) => c.query("insert into desk_bill_event (org_id, document_id, kind, note, actor_id) values ($1, $2, $3, $4, $5)", [this.core.orgId, documentId, kind, note, by.id]));
  }

  /**
   * Enters a bill and sends it for approval. Nothing posts until it is
   * approved. A retry with the same request id finds the first bill.
   */
  async enter(by: DeskUser, input: BillInput & { id?: unknown }): Promise<BillDetail> {
    this.core.need(by, "books:draft", "enter bills");
    const requestId = uuidOf(input.id, "request");
    const s = await this.core.settings();
    const req = await this.request(s, input);
    const principalId = await this.core.person(by);
    const { documentId, replay } = await this.core.newDraft(by, requestId, { kind: "bill", header: req.header, lines: req.lines },
      () => this.core.documents.saveDraft({ kind: "invoice", direction: "purchase", principalId, header: req.header, lines: req.lines }));
    const doc = await this.load(documentId, s);
    // A first try that saved the bill but never sent it: send it now. A bill sent back since stays with its preparer.
    if (doc.status === "draft" && (!replay || !(await this.hasEvents(documentId)))) saved(await this.core.documents.submit(documentId, doc.currentVersion));
    return this.get(by, documentId);
  }

  private async hasEvents(documentId: string): Promise<boolean> {
    return this.core.tx(async (c) => (await c.query("select 1 from desk_bill_event where org_id = $1 and document_id = $2 limit 1", [this.core.orgId, documentId])).rows.length > 0, true);
  }

  /** Fixes a bill that was sent back (or whose approval was undone) and sends it for approval again. */
  async update(by: DeskUser, billId: string, input: BillInput & { expectedVersion?: unknown }): Promise<BillDetail> {
    this.core.need(by, "books:draft", "change bills");
    const id = uuidOf(billId, "bill");
    const asked = versionOf(input.expectedVersion);
    const s = await this.core.settings();
    const doc = await this.load(id, s);
    if (doc.status !== "draft") fail("DOCUMENT_STATE", "Only a bill that was sent back can be changed. Send it back first.");
    const expectedVersion = ledgerVersionFor(doc, asked);
    const req = await this.request(s, input);
    // Recorded first: if the save then fails, the only effect is that this person can't approve it.
    await this.core.tx((c) => recordChange(c, this.core.orgId, "bill", id, by.id, "edited"));
    const r = saved(await this.core.documents.saveDraft({ documentId: id, expectedVersion, kind: "invoice", direction: "purchase", principalId: await this.core.person(by), header: req.header, lines: req.lines }));
    saved(await this.core.documents.submit(id, r.version));
    return this.get(by, id);
  }

  /** Sends a bill that was sent back, unchanged, for approval again. */
  async resubmit(by: DeskUser, billId: string, input: { expectedVersion?: unknown }): Promise<BillDetail> {
    this.core.need(by, "books:draft", "send bills for approval");
    const id = uuidOf(billId, "bill");
    const asked = versionOf(input.expectedVersion);
    const doc = await this.load(id, await this.core.settings());
    // Already sent on: by this request (a retry, one move on) or before it.
    if (doc.status === "submitted" && (revisionOf(doc) === asked || revisionOf(doc) === asked + 1)) return this.get(by, id);
    saved(await this.core.documents.submit(id, ledgerVersionFor(doc, asked)));
    await this.core.moved(id);
    return this.get(by, id);
  }

  /**
   * Approves a bill: one commit posts its journal (expense debit by line,
   * accounts payable credit), issues its number and opens what Taper owes.
   * A possible duplicate needs `approveDuplicate: true`, which is recorded.
   */
  async approve(by: DeskUser, billId: string, input: { expectedVersion?: unknown; approveDuplicate?: unknown }): Promise<BillDetail> {
    this.core.need(by, "books:draft", "approve bills");
    const id = uuidOf(billId, "bill");
    const asked = versionOf(input.expectedVersion);
    const s = await this.core.settings();
    const doc = await this.load(id, s);
    let overrode = false;
    if (doc.status === "submitted") {
      const row = (await this.core.tx((c) => this.billRows(c, s, by, id), true))[0]!;
      const no = row.cannotApprove; // entered by, changed by (desk_change) and the amount limit
      if (no) fail("ROLE_NOT_ALLOWED", no);
      if (row.duplicates.length) {
        if (input.approveDuplicate !== true) fail("DUPLICATE_SUSPECTED", `This may be a duplicate of ${row.duplicates.map((d) => d.number ?? d.reference ?? "a draft bill").join(", ")}. ${row.duplicates[0]!.reason} Check it, then approve it anyway if it isn't.`);
        overrode = true;
      }
    } else if (doc.status !== "approved") {
      fail("DOCUMENT_STATE", "Only a bill waiting for approval can be approved.");
    }
    // An approved bill here is a retry: the ledger answers it with the first approval, or refuses it.
    const version = ledgerVersionFor(doc, asked, "approved");
    saved(await this.core.documents.approve(id, version, await this.core.person(by)));
    if (overrode) await this.event(id, "duplicate_approved", by, null);
    return this.get(by, id);
  }

  /** Sends a bill waiting for approval back to whoever entered it, with the reason. Nothing had posted. */
  async sendBack(by: DeskUser, billId: string, input: { expectedVersion?: unknown; note?: unknown }): Promise<BillDetail> {
    this.core.need(by, "books:draft", "send bills back");
    const id = uuidOf(billId, "bill");
    const asked = versionOf(input.expectedVersion);
    const note = textOf(input.note, "reason", 1000) ?? fail("BAD_INPUT", "Say why it's going back.");
    const doc = await this.load(id, await this.core.settings());
    // A retry of this send-back, which already landed (sent back, one move on), gets the bill as it is.
    if (doc.status === "draft" && revisionOf(doc) === asked + 1 && await this.lastEventIs(id, "sent_back")) return this.get(by, id);
    if (doc.status !== "submitted") fail("DOCUMENT_STATE", "Only a bill waiting for approval can be sent back.");
    saved(await this.core.documents.withdraw(id, ledgerVersionFor(doc, asked)));
    await this.core.moved(id);
    await this.event(id, "sent_back", by, note);
    return this.get(by, id);
  }

  /** Undoes an approval before anything is paid: reverses the journal and keeps the number. The bill goes back to its preparer. */
  async undoApproval(by: DeskUser, billId: string, input: { expectedVersion?: unknown }): Promise<BillDetail> {
    this.core.need(by, "books:approve_bill", "undo approvals");
    const id = uuidOf(billId, "bill");
    const asked = versionOf(input.expectedVersion);
    const s = await this.core.settings();
    const principalId = await this.core.person(by);
    // Under the bill's lease, which a pay run holds while it pays (QA round 4, L-10): an undo racing a pay run
    // waits, then sees the payment and is refused as a conflict.
    await this.core.whileBusy([id], async () => {
      const doc = await this.load(id, s);
      // A retry of this undo, which already landed (sent back, one posting on), gets the bill as it is
      // (QA round 5, R5-L-8), as retries of approve, create and void do.
      if (doc.status === "draft" && revisionOf(doc) === asked + 1 && await this.lastEventIs(id, "undone")) return;
      if (doc.status !== "approved") fail("DOCUMENT_STATE", "Only an approved bill can have its approval undone.");
      const row = (await this.core.tx((c) => this.billRows(c, s, by, id), true))[0]!;
      if (row.openCents < row.totalCents) fail("DOCUMENT_STATE", "This bill has been paid, so its approval can't be undone.");
      const version = ledgerVersionFor(doc, asked);
      saved(await this.core.documents.unapprove(id, version, principalId));
      await this.event(id, "undone", by, null);
    }, { waitMs: 10_000 });
    return this.get(by, id);
  }

  /**
   * Pays approved bills in full from the operating account on one date: one
   * ledger payment per supplier, each applied to that supplier's bills. The
   * run's id makes each supplier's payment idempotent, so a retry pays nothing twice.
   */
  async pay(by: DeskUser, input: { id?: unknown; date?: unknown; billIds?: unknown }): Promise<{ paid: BillRow[] }> {
    this.core.need(by, "books:post", "pay bills");
    const runId = uuidOf(input.id, "payment run");
    const date = dayOf(input.date, "pay date");
    if (!Array.isArray(input.billIds) || input.billIds.length === 0) fail("BAD_INPUT", "Pick the bills to pay.");
    if ((input.billIds as unknown[]).length > 200) fail("BAD_INPUT", "Pay at most 200 bills at once.");
    const ids = [...new Set((input.billIds as unknown[]).map((b) => uuidOf(b, "bill")))];
    const s = await this.core.settings();
    const principalId = await this.core.person(by);
    if (date > this.core.today()) fail("BAD_INPUT", "The pay date can't be in the future. Pay on the day the money leaves.");
    // Every bill in the run is leased, in id order, before anything is read or posted (QA round 3, M-2):
    // of two overlapping runs at the same moment, the second is refused before it pays anyone.
    return this.core.whileBusy(ids, () => this.payLeased(by, s, principalId, runId, date, ids));
  }

  private async payLeased(by: DeskUser, s: BooksSettings, principalId: string, runId: string, date: string, ids: string[]): Promise<{ paid: BillRow[] }> {
    const rows = await this.core.tx((c) => this.billRows(c, s, by), true);
    const chosen = ids.map((id) => rows.find((r) => r.id === id) ?? fail("NOT_FOUND", "No such bill."));
    const bySupplier = new Map<string, typeof chosen>();
    for (const b of chosen) bySupplier.set(b.supplierId!, [...(bySupplier.get(b.supplierId!) ?? []), b]);
    // A run is all or nothing: every supplier still to pay is checked before
    // anything posts, so a refused run pays no one. A supplier an earlier try
    // of this same run (same id, same bills) already paid is skipped.
    const plan: { key: string; supplierId: string; bills: typeof chosen }[] = [];
    for (const [supplierId, bills] of [...bySupplier.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const key = BooksCore.runKey("bill-run", runId, ids, supplierId);
      if (await this.core.landed(principalId, key)) continue;
      plan.push({ key, supplierId, bills });
    }
    for (const { bills } of plan) {
      for (const b of bills) {
        if (!["to_pay", "late", "part_paid"].includes(b.status) || b.raw.itemIds.length !== 1) fail("DOCUMENT_STATE", `${b.number ?? "A bill"} isn't approved and unpaid.`);
        if (date < b.billDate) fail("BAD_INPUT", `The pay date can't be before ${b.number}'s bill date.`);
      }
    }
    for (const { key, supplierId, bills } of plan) {
      const total = bills.reduce((t, b) => t + b.openCents, 0);
      posted(await this.core.payments.record({
        key, principalId, entityId: s.entityId, partyId: supplierId, role: "supplier", direction: "out", date, currency: "USD",
        amount: centsToDecimal(total), via: { accountId: s.bankAccountId },
        applications: bills.map((b) => ({ itemId: b.raw.itemIds[0]!, amount: centsToDecimal(b.openCents) })),
      }));
    }
    const after = await this.core.tx((c) => this.billRows(c, s, by), true);
    return { paid: after.filter((r) => ids.includes(r.id)).map(({ raw: _r, ...b }) => b) };
  }
}
