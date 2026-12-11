// Expenses: money a team member spent for Taper. Two kinds, both ledger documents:
//   - own money: a ledger expense claim for the person (DOC-15). Approving it
//     posts expense debit, "Owed to people" credit; Taper then pays it back.
//   - company card: a ledger purchase invoice from the "Company card" party.
//     Approving it posts expense debit, "Company card" credit. A card purchase
//     is never paid back to a person.
//
// The rules (decision 22 in the status doc, from the Expenses mockup):
//   - nobody approves their own expense, nor one they entered;
//   - over $500 needs a partner or owner;
//   - an expense can't be a negative amount;
//   - members and above add their own expenses; partners and owners may add
//     one for someone else, and pay expenses back.
// The ledger holds the same "not your own" rule for claims (CTL-4): an expense
// claim is never posted or paid by the person it is owed to.

import { createHash } from "node:crypto";
import type { SqlClient, SqlPool } from "@flexy/db";
import type { Party } from "@flexy/ledger";
import type { DeskUser } from "./auth";
import { BILL_APPROVAL_LIMIT_CENTS } from "./bills";
import { BooksCore, centsOf, centsToDecimal, dayOf, fail, posted, saved, textOf, uuidOf, versionOf, ledgerVersionFor, revisionOf, type BooksSettings, type DocRow } from "./books";
import { appPrincipalId, ensurePerson, type LedgerLink } from "./ledger-link";
import { can } from "./permissions";
import { changers, recordChange } from "./changes";

/** `on_card`: approved and still owed to the card; `card_paid`: the card was paid for it. */
export type ExpenseStatus = "draft" | "sent_back" | "needs_approval" | "on_card" | "card_paid" | "to_pay_back" | "paid_back" | "voided";
export type PaidWith = "card" | "own";
/** Taper's Mileage account in TAPER_CHART: where a mileage trip goes unless another expense account is picked. */
export const MILEAGE_ACCOUNT_CODE = "6060";

export interface Expense {
  id: string;
  number: string | null;
  spenderId: string;
  spenderName: string | null;
  date: string;
  description: string;
  accountId: string | null;
  accountName: string | null;
  amountCents: number;
  /** Miles driven, for a mileage trip; null otherwise. The amount is miles times the rate on the date. */
  miles: string | null;
  /** Still owed back to the person; 0 for card charges. */
  owedCents: number;
  paidWith: PaidWith;
  receipt: string | null;
  status: ExpenseStatus;
  version: number;
  enteredByName: string | null;
  approvedByName: string | null;
  sentBackNote: string | null;
  cannotApprove: string | null;
}
export interface ExpenseList {
  today: string;
  expenses: Expense[];
  waitingCount: number;
  waitingCents: number;
  toPayBackCents: number;
  toPayBackPeople: number;
  cardWithoutReceiptCount: number;
  cardWithoutReceiptCents: number;
  /** Approved card charges not yet paid to the card, and their total. */
  cardOwedCount: number;
  cardOwedCents: number;
  /** Whom the person asking may add an expense for: everyone on the team for partners and owners, else themselves. */
  team: { id: string; name: string }[];
  /** Expenses dated this month that the person may see, voided ones left out (Expenses' subtitle, B4 slice 7). */
  thisMonthCount: number;
}
/** `miles` makes an own-money expense a mileage trip: priced by the ledger at its mileage rate on the date, with no amount typed. */
export interface ExpenseInput { spenderId?: unknown; date?: unknown; accountId?: unknown; description?: unknown; amountCents?: unknown; receipt?: unknown; miles?: unknown }

/** A stable id from a name, so a retried setup command names the same party. */
function stableId(name: string): string {
  const h = createHash("sha256").update(name).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

export class DeskExpenses {
  readonly core: BooksCore;

  constructor(pool: SqlPool, orgId: string, link: LedgerLink, now: () => Date = () => new Date()) {
    this.core = new BooksCore(pool, orgId, link, now);
  }

  static cannotApprove(by: DeskUser, e: { spenderId: string; enteredBy: string; amountCents: number; changedBy?: readonly string[] }): string | null {
    if (by.kind !== "staff" || !can(by, "books:draft")) return "You can't approve expenses.";
    if (by.id === e.spenderId) return "It's your own expense, so someone else approves it.";
    if (by.id === e.enteredBy) return "You entered this expense, so someone else approves it.";
    if (e.changedBy?.includes(by.id)) return "You changed this expense or its receipt, so someone else approves it.";
    if (e.amountCents > BILL_APPROVAL_LIMIT_CENTS && !can(by, "books:approve_bill")) return "Expenses over $500 need a partner or owner to approve them.";
    return null;
  }

  // -- the ledger parties behind expenses ---------------------------------------

  /** Runs a party command as the Desk app principal, which may record who signs in as an employee. */
  private async asApp(key: string, party: Omit<Party, "archived" | "version">): Promise<void> {
    const app = await appPrincipalId(this.core.link.store) ?? fail("NOT_CONFIGURED", "Desk isn't linked to the ledger yet. Run server/link-ledger.ts once for this organization.");
    const r = await this.core.link.commands.execute({ key, keyScope: "natural", principalId: app, command: { type: "party.create", party } });
    if (r.status !== "done" && !(await this.core.link.store.setup()).party(party.id)) {
      fail("NOT_CONFIGURED", `Couldn't set up ${party.name} in the ledger: ${"errors" in r ? r.errors.map((e) => e.message).join(" ") : "refused"}`);
    }
  }

  /** The person's employee record in the ledger, signed in as their own login, made the first time it is needed. */
  private async employeeParty(s: BooksSettings, user: { id: string; name: string }): Promise<string> {
    const find = async () => (await this.core.link.store.setup()).parties().find((p) => p.roles.some((r) => r.role === "employee" && r.principalId === user.id && r.controlAccountId === s.claimsAccountId))?.id;
    const have = await find();
    if (have) return have;
    await ensurePerson(this.core.link, user);
    const id = stableId(`${this.core.orgId}:employee:${user.id}`);
    await this.asApp(`desk-employee-${user.id}`, { id, name: user.name, roles: [{ role: "employee", controlAccountId: s.claimsAccountId, termsDays: 14, principalId: user.id }], contacts: [], addresses: [], defaultRecipients: {} });
    return (await find()) ?? fail("NOT_CONFIGURED", "Couldn't set up this person's expense account.");
  }

  /** The "Company card" party: a supplier on the card account. */
  private async cardParty(s: BooksSettings): Promise<string> {
    const find = async () => (await this.core.link.store.setup()).parties().find((p) => p.roles.some((r) => r.role === "supplier" && r.controlAccountId === s.cardAccountId))?.id;
    const have = await find();
    if (have) return have;
    const id = stableId(`${this.core.orgId}:company-card`);
    await this.asApp("desk-company-card", { id, name: "Company card", roles: [{ role: "supplier", controlAccountId: s.cardAccountId, termsDays: 30 }], contacts: [], addresses: [], defaultRecipients: {} });
    return (await find()) ?? fail("NOT_CONFIGURED", "Couldn't set up the company card.");
  }

  // -- reading ---------------------------------------------------------------

  private async expenseRows(c: SqlClient, s: BooksSettings, by: DeskUser, onlyId?: string): Promise<(Expense & { raw: DocRow })[]> {
    const setup = await this.core.link.store.setup();
    const claims = await this.core.rows(c, { kind: "expense_claim", direction: "purchase", controlAccountId: s.claimsAccountId, entityId: s.entityId, onlyId, expenses: "only" });
    const card = await this.core.rows(c, { kind: "invoice", direction: "purchase", controlAccountId: s.cardAccountId, entityId: s.entityId, onlyId, expenses: "only" });
    const all = [...claims, ...card];
    if (!all.length) return [];
    const ids = all.map((r) => r.id);
    const { rows: meta } = await c.query(
      `select e.document_id, e.spender_id, e.paid_with, e.receipt, u.name as spender_name, v.lines::text as lines
         from desk_expense e join desk_user u on u.org_id = e.org_id and u.id = e.spender_id
         join document d on d.org_id = e.org_id and d.id = e.document_id
         join document_version v on v.org_id = d.org_id and v.document_id = d.id and v.version = d.current_version
        where e.org_id = $1 and e.document_id = any($2::uuid[])`, [this.core.orgId, ids]);
    const byDoc = new Map(meta.map((m) => [String(m.document_id), m]));
    const { rows: ev } = await c.query(
      `select distinct on (e.document_id) e.document_id, e.kind, e.note, u.name as actor_name from desk_bill_event e
         left join desk_user u on u.org_id = e.org_id and u.id = e.actor_id
        where e.org_id = $1 and e.document_id = any($2::uuid[]) and e.kind in ('sent_back', 'undone') order by e.document_id, e.seq desc`, [this.core.orgId, ids]);
    const lastEvent = new Map(ev.map((e) => [String(e.document_id), e]));
    const approver = new Map<string, string>();
    const first = all.filter((r) => r.docStatus === "approved" && r.journalIds[0]).map((r) => r.journalIds[0]!);
    if (first.length) {
      const { rows } = await c.query(
        `select j.id, u.name from journal j join posting p on p.org_id = j.org_id and p.id = j.posting_id
           left join desk_user u on u.org_id = j.org_id and u.id = p.principal_id where j.org_id = $1 and j.id = any($2::uuid[])`, [this.core.orgId, first]);
      for (const r of rows) approver.set(String(r.id), (r.name as string | null) ?? "someone");
    }
    const changed = await changers(c, "expense", ids);
    const out: (Expense & { raw: DocRow })[] = [];
    for (const r of all) {
      const m = byDoc.get(r.id);
      if (!m) continue;
      const line = (JSON.parse(String(m.lines)) as { accountId?: string; description?: string; quantity?: string; mileage?: unknown }[])[0] ?? {};
      const paidWith = m.paid_with as PaidWith;
      const e = lastEvent.get(r.id);
      let status: ExpenseStatus;
      if (r.docStatus === "voided") status = "voided";
      else if (r.docStatus === "submitted") status = "needs_approval";
      else if (r.docStatus === "draft") status = e ? "sent_back" : "draft";
      else if (paidWith === "card") status = r.openCents > 0 ? "on_card" : "card_paid";
      else status = r.openCents > 0 ? "to_pay_back" : "paid_back";
      const base = {
        id: r.id, number: r.number, spenderId: String(m.spender_id), spenderName: (m.spender_name as string | null) ?? null,
        date: String(r.header.documentDate), description: line.description ?? "", accountId: line.accountId ?? null,
        accountName: line.accountId ? setup.account(line.accountId)?.name ?? null : null, amountCents: r.totalCents,
        miles: line.mileage ? String(line.quantity) : null,
        owedCents: status === "to_pay_back" || status === "on_card" ? r.openCents : 0, paidWith, receipt: (m.receipt as string | null) ?? null, status, version: r.version,
        enteredByName: r.createdByName, approvedByName: r.journalIds[0] ? approver.get(r.journalIds[0]) ?? null : null,
        sentBackNote: status === "sent_back" && e ? (e.kind === "undone" ? `Approval undone by ${e.actor_name ?? "someone"}` : `Sent back by ${e.actor_name ?? "someone"}: ${e.note ?? ""}`) : null,
        raw: r,
      };
      out.push({ ...base, cannotApprove: status === "needs_approval" ? DeskExpenses.cannotApprove(by, { spenderId: base.spenderId, enteredBy: r.createdBy, amountCents: r.totalCents, changedBy: [...(changed.get(r.id) ?? [])] }) : null });
    }
    return out.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  }

  async list(by: DeskUser, filter: { view?: unknown } = {}): Promise<ExpenseList> {
    this.core.need(by, "books:view", "see the books");
    return this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const all = (await this.expenseRows(c, s, by)).map(({ raw: _r, ...e }) => e);
      const waiting = all.filter((e) => e.status === "needs_approval");
      const back = all.filter((e) => e.status === "to_pay_back");
      const noReceipt = all.filter((e) => e.paidWith === "card" && !e.receipt && e.status !== "voided");
      const onCard = all.filter((e) => e.status === "on_card");
      const { rows: team } = await c.query(
        "select id, name from desk_user where org_id = $1 and kind = 'staff' and status = 'active' and ($2::boolean or id = $3) order by name", [this.core.orgId, can(by, "books:post"), by.id]);
      const view = filter.view;
      const shown = view === "waiting" ? all.filter((e) => ["draft", "sent_back", "needs_approval"].includes(e.status))
        : view === "pay_back" ? back : view === "card" ? onCard : view === "mine" ? all.filter((e) => e.spenderId === by.id) : all;
      const month = this.core.today().slice(0, 7);
      return {
        today: this.core.today(), expenses: shown,
        thisMonthCount: all.filter((e) => e.status !== "voided" && e.date.slice(0, 7) === month).length,
        waitingCount: waiting.length, waitingCents: waiting.reduce((t, e) => t + e.amountCents, 0),
        toPayBackCents: back.reduce((t, e) => t + e.owedCents, 0), toPayBackPeople: new Set(back.map((e) => e.spenderId)).size,
        cardWithoutReceiptCount: noReceipt.length, cardWithoutReceiptCents: noReceipt.reduce((t, e) => t + e.amountCents, 0),
        cardOwedCount: onCard.length, cardOwedCents: onCard.reduce((t, e) => t + e.owedCents, 0),
        team: team.map((t) => ({ id: String(t.id), name: String(t.name) })),
      };
    }, true);
  }

  async get(by: DeskUser, expenseId: string): Promise<Expense> {
    this.core.need(by, "books:view", "see the books");
    const id = uuidOf(expenseId, "expense");
    return this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const { raw: _r, ...e } = (await this.expenseRows(c, s, by, id))[0] ?? fail("NOT_FOUND", "No such expense.");
      return e;
    }, true);
  }

  // -- writing ---------------------------------------------------------------

  private async spender(by: DeskUser, raw: unknown): Promise<{ id: string; name: string }> {
    const id = raw === undefined || raw === null || raw === "" ? by.id : uuidOf(raw, "person");
    if (id !== by.id && !can(by, "books:post")) fail("ROLE_NOT_ALLOWED", "You can add only your own expenses.");
    const { rows } = await this.core.tx((c) => c.query("select id, name from desk_user where org_id = $1 and id = $2 and kind = 'staff' and status = 'active'", [this.core.orgId, id]), true);
    const r = rows[0] ?? fail("BAD_INPUT", "Pick someone on the team.");
    return { id: String(r.id), name: String(r.name) };
  }

  private async lines(input: ExpenseInput, paidWith: PaidWith, date: string) {
    if (input.miles !== undefined && input.miles !== null && input.miles !== "") return [await this.mileageLine(input, paidWith, date)];
    const cents = centsOf(input.amountCents, "amount");
    const [line] = await this.core.lineInputs([{ accountId: input.accountId, description: input.description, quantity: "1", unitPrice: centsToDecimal(cents) }], "expense");
    return [line!];
  }

  /** A mileage trip: the miles are the line's quantity, and the ledger prices it at the mileage rate on the trip date (DOC-15). */
  private async mileageLine(input: ExpenseInput, paidWith: PaidWith, date: string) {
    if (paidWith !== "own") fail("BAD_INPUT", "Mileage is paid back to the person who drove; it never goes on the company card.");
    const miles = typeof input.miles === "number" ? String(input.miles) : typeof input.miles === "string" ? input.miles.trim() : "";
    if (!/^\d{1,6}(\.\d{1,2})?$/.test(miles) || Number(miles) <= 0) fail("BAD_INPUT", "The miles must be a number above zero, with at most two decimals.");
    const setup = await this.core.link.store.setup();
    let accountId: string;
    if (input.accountId === undefined || input.accountId === null || input.accountId === "") {
      accountId = setup.allAccounts().find((a) => a.code === MILEAGE_ACCOUNT_CODE && a.activeTo === undefined)?.id ?? fail("NOT_CONFIGURED", "The books have no Mileage account.");
    } else {
      accountId = uuidOf(input.accountId, "account");
      const a = setup.account(accountId);
      if (!a || a.type !== "expense" || a.controlSubledger || a.activeTo !== undefined || (await this.core.systemAccounts()).has(accountId)) fail("BAD_INPUT", "Pick an expense account.");
    }
    const description = textOf(input.description, "description", 500) ?? fail("BAD_INPUT", "Say where the trip was to, and why.");
    return { accountId, description, quantity: miles, mileage: { unit: "mi" as const, tripDate: date } };
  }

  private async load(id: string) {
    const r = await this.core.docs.loadDocument(id);
    const meta = await this.core.tx(async (c) => (await c.query("select spender_id, paid_with, created_by from desk_expense where org_id = $1 and document_id = $2", [this.core.orgId, id])).rows[0], true);
    if (!r || !meta || r.status === "deleted") fail("NOT_FOUND", "No such expense.");
    return { doc: { ...r!, moves: await this.core.moves(id) }, spenderId: String(meta!.spender_id), paidWith: meta!.paid_with as PaidWith, enteredBy: String(meta!.created_by) };
  }

  /**
   * Adds an expense and sends it for approval. Nothing posts until it is
   * approved. A retry with the same request id finds the first expense.
   */
  async add(by: DeskUser, input: ExpenseInput & { id?: unknown; paidWith?: unknown }): Promise<Expense> {
    this.core.need(by, "books:draft", "add expenses");
    const requestId = uuidOf(input.id, "request");
    if (input.paidWith !== "card" && input.paidWith !== "own") fail("BAD_INPUT", "Say whether it went on the company card or was paid with the person's own money.");
    const paidWith = input.paidWith as PaidWith;
    const date = dayOf(input.date, "date");
    if (date > this.core.today()) fail("BAD_INPUT", "An expense can't be dated in the future.");
    const receipt = textOf(input.receipt, "receipt", 300) ?? null;
    const s = await this.core.settings();
    await this.core.requirePeriod(s.entityId, date);
    const who = await this.spender(by, input.spenderId);
    const lines = await this.lines(input, paidWith, date);
    const partyId = paidWith === "own" ? await this.employeeParty(s, who) : await this.cardParty(s);
    const principalId = await this.core.person(by);
    const { documentId, replay } = await this.core.newDraft(by, requestId, { kind: "expense", paidWith, spender: who.id, date, lines, receipt }, () => this.core.documents.saveDraft({
      kind: paidWith === "own" ? "expense_claim" : "invoice", direction: "purchase", principalId,
      header: { entityId: s.entityId, partyId, documentDate: date, dueDate: date, currency: "USD", taxMode: "none" }, lines,
    }));
    await this.core.tx((c) => c.query(
      `insert into desk_expense (org_id, document_id, spender_id, paid_with, receipt, created_by) values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
      [this.core.orgId, documentId, who.id, paidWith, receipt, by.id]));
    // A first try that saved the expense but never sent it: send it now. One sent back since stays with its spender.
    const doc = await this.core.docs.loadDocument(documentId);
    const sentBack = replay && (await this.core.tx(async (c) => (await c.query("select 1 from desk_bill_event where org_id = $1 and document_id = $2 limit 1", [this.core.orgId, documentId])).rows.length > 0, true));
    if (doc?.status === "draft" && !sentBack) saved(await this.core.documents.submit(documentId, doc.currentVersion));
    return this.get(by, documentId);
  }

  /**
   * Fixes an expense that was sent back. The spender (or whoever entered it)
   * sends it for approval again with the fix; a partner's or owner's
   * correction leaves it sent back for the spender. How it was paid, and whose
   * it is, stay.
   */
  async update(by: DeskUser, expenseId: string, input: ExpenseInput & { expectedVersion?: unknown }): Promise<Expense> {
    this.core.need(by, "books:draft", "change expenses");
    const id = uuidOf(expenseId, "expense");
    const asked = versionOf(input.expectedVersion);
    const { doc, spenderId, paidWith, enteredBy } = await this.load(id);
    if (spenderId !== by.id && !can(by, "books:post")) fail("ROLE_NOT_ALLOWED", "You can change only your own expenses.");
    // A partner or owner may correct someone else's sent-back expense, but it stays with its spender to send
    // again (QA round 4, M-2), as Resubmit does: otherwise the edit itself sent it for approval, and the
    // company could end up owing someone for an expense they never re-sent.
    const sendsAgain = by.id === spenderId || by.id === enteredBy;
    if (doc.status !== "draft") fail("DOCUMENT_STATE", "Only an expense that was sent back can be changed.");
    const expectedVersion = ledgerVersionFor(doc, asked);
    const date = dayOf(input.date, "date");
    if (date > this.core.today()) fail("BAD_INPUT", "An expense can't be dated in the future.");
    const s = await this.core.settings();
    await this.core.requirePeriod(s.entityId, date);
    const prior = await this.core.docs.loadVersion(id, doc.currentVersion);
    // Recorded first: if the save then fails, the only effect is that this person can't approve it.
    await this.core.tx((c) => recordChange(c, this.core.orgId, "expense", id, by.id, "edited"));
    const r = saved(await this.core.documents.saveDraft({
      documentId: id, expectedVersion, kind: doc.kind, direction: "purchase", principalId: await this.core.person(by),
      header: { entityId: s.entityId, partyId: prior!.header.partyId, documentDate: date, dueDate: date, currency: "USD", taxMode: "none" }, lines: await this.lines(input, paidWith, date),
    }));
    if (input.receipt !== undefined) await this.setReceipt(by, id, { receipt: input.receipt });
    if (sendsAgain) saved(await this.core.documents.submit(id, r.version));
    return this.get(by, id);
  }

  /**
   * Adds or replaces the receipt reference: the spender, or a partner or owner.
   * Once the expense is approved a receipt can still be added where there was
   * none (a card charge flagged for a missing receipt), but never replaced: the
   * one there is what the approver checked (QA round 2). Each change is
   * recorded with the old and new reference, and whoever changes the receipt
   * of an expense waiting for approval can't approve it.
   */
  async setReceipt(by: DeskUser, expenseId: string, input: { receipt?: unknown }): Promise<Expense> {
    this.core.need(by, "books:draft", "add receipts");
    const id = uuidOf(expenseId, "expense");
    const receipt = textOf(input.receipt, "receipt", 300) ?? fail("BAD_INPUT", "Say where the receipt is, such as its file name.");
    // Under the expense's lease (QA round 3, L-1): an approval can't land part-way through, and the
    // status read here is the one the change is made against.
    await this.core.whileBusy([id], async () => {
      const { doc, spenderId } = await this.load(id);
      if (spenderId !== by.id && !can(by, "books:post")) fail("ROLE_NOT_ALLOWED", "You can add receipts only to your own expenses.");
      const old = (await this.core.tx(async (c) => (await c.query("select receipt from desk_expense where org_id = $1 and document_id = $2", [this.core.orgId, id])).rows[0]?.receipt as string | null | undefined, true));
      if (old === receipt) return; // the same receipt again: nothing changes
      if (doc.status !== "draft" && doc.status !== "submitted" && old) fail("DOCUMENT_STATE", "The receipt can't be replaced once the expense is approved.");
      if (doc.status === "submitted") {
        // The receipt is part of what the approver checks, so a change makes a new version of the expense
        // (QA round 3, M-1): an approval from the version opened before the change is refused as stale.
        await this.newVersion(by, id, doc.currentVersion, doc.kind as "expense_claim" | "invoice", () => this.writeReceipt(id, by.id, old, receipt));
      } else {
        await this.writeReceipt(id, by.id, old, receipt);
      }
    });
    return this.get(by, id);
  }

  private writeReceipt(id: string, actorId: string, old: string | null | undefined, receipt: string): Promise<void> {
    return this.core.tx(async (c) => {
      await c.query("select 1 from desk_expense where org_id = $1 and document_id = $2 for update", [this.core.orgId, id]);
      await recordChange(c, this.core.orgId, "expense", id, actorId, "receipt", `${old ?? "(none)"} → ${receipt}`);
      await c.query("update desk_expense set receipt = $3 where org_id = $1 and document_id = $2", [this.core.orgId, id, receipt]);
    });
  }

  /**
   * Saves an expense waiting for approval again, unchanged, as a new version,
   * with `change` made while it is out of approval: withdrawn, saved, then
   * sent for approval again. Called under the expense's lease, so no Desk
   * approval runs in between. If a step fails it goes back for approval at
   * whatever version it reached.
   */
  private async newVersion(by: DeskUser, id: string, version: number, kind: "expense_claim" | "invoice", change: () => Promise<void>): Promise<void> {
    const prior = (await this.core.docs.loadVersion(id, version)) ?? fail("VERSION_STALE", "This expense changed since you opened it.");
    saved(await this.core.documents.withdraw(id, version));
    try {
      const h = prior.header;
      const r = saved(await this.core.documents.saveDraft({
        documentId: id, expectedVersion: version, kind, direction: "purchase", principalId: await this.core.person(by),
        header: { entityId: h.entityId, partyId: h.partyId, documentDate: h.documentDate, dueDate: h.dueDate, currency: h.currency, taxMode: h.taxMode },
        lines: prior.lines.map((l) => ({
          itemId: l.itemId, accountId: l.accountId, description: l.description, quantity: l.quantity, taxCode: l.taxCode,
          dimensions: l.dimensions, receipt: l.receipt, mileage: l.mileage, ...(l.mileage ? {} : { unitPrice: l.unitPrice }),
        })),
      }));
      await change();
      saved(await this.core.documents.submit(id, r.version));
    } catch (e) {
      const now = await this.core.docs.loadDocument(id);
      if (now?.status === "draft") await this.core.documents.submit(id, now.currentVersion).catch(() => undefined);
      throw e;
    }
  }

  /** Approves an expense: posts its journal, as the approver. Never the spender's own, nor one they entered. */
  async approve(by: DeskUser, expenseId: string, input: { expectedVersion?: unknown }): Promise<Expense> {
    this.core.need(by, "books:draft", "approve expenses");
    const id = uuidOf(expenseId, "expense");
    const asked = versionOf(input.expectedVersion);
    // Under the expense's lease, so a receipt swap can't happen part-way through (QA round 3, L-1).
    await this.core.whileBusy([id], async () => {
      const { doc, spenderId, enteredBy } = await this.load(id);
      const changedBy = [...((await this.core.tx((c) => changers(c, "expense", [id]), true)).get(id) ?? [])];
      if (doc.status === "submitted") {
        const v = await this.core.docs.loadVersion(id, doc.currentVersion) ?? fail("VERSION_STALE", "This expense changed since you opened it.");
        const no = DeskExpenses.cannotApprove(by, { spenderId, enteredBy, amountCents: Number(v.subtotal), changedBy });
        if (no) fail("ROLE_NOT_ALLOWED", no);
      } else if (doc.status !== "approved") {
        fail("DOCUMENT_STATE", "Only an expense waiting for approval can be approved.");
      }
      // Who may approve is answered first; then whether they saw the latest (QA round 4, M-1).
      const version = ledgerVersionFor(doc, asked, "approved");
      saved(await this.core.documents.approve(id, version, await this.core.person(by)));
    });
    return this.get(by, id);
  }

  /** Sends an expense back to its spender with the reason. Nothing had posted. */
  async sendBack(by: DeskUser, expenseId: string, input: { expectedVersion?: unknown; note?: unknown }): Promise<Expense> {
    this.core.need(by, "books:draft", "send expenses back");
    const id = uuidOf(expenseId, "expense");
    const asked = versionOf(input.expectedVersion);
    const note = textOf(input.note, "reason", 1000) ?? fail("BAD_INPUT", "Say why it's going back.");
    const { doc } = await this.load(id);
    // A retry of this send-back, which already landed (sent back, one move on), gets the expense as it is.
    if (doc.status === "draft" && revisionOf(doc) === asked + 1) return this.get(by, id);
    if (doc.status !== "submitted") fail("DOCUMENT_STATE", "Only an expense waiting for approval can be sent back.");
    saved(await this.core.documents.withdraw(id, ledgerVersionFor(doc, asked)));
    await this.core.moved(id);
    await this.core.tx((c) => c.query("insert into desk_bill_event (org_id, document_id, kind, note, actor_id) values ($1, $2, 'sent_back', $3, $4)", [this.core.orgId, id, note, by.id]));
    return this.get(by, id);
  }

  /** Sends an expense that was sent back, unchanged, for approval again. */
  async resubmit(by: DeskUser, expenseId: string, input: { expectedVersion?: unknown }): Promise<Expense> {
    this.core.need(by, "books:draft", "send expenses for approval");
    const id = uuidOf(expenseId, "expense");
    const asked = versionOf(input.expectedVersion);
    const { doc, spenderId, enteredBy } = await this.load(id);
    // A sent-back expense stays with its spender (and whoever entered it for them), as editing it does.
    if (by.id !== spenderId && by.id !== enteredBy) fail("ROLE_NOT_ALLOWED", "Only the person who spent it, or who entered it, sends it for approval again.");
    // Already sent on: by this request (a retry, one move on) or before it.
    if (!(doc.status === "submitted" && (revisionOf(doc) === asked || revisionOf(doc) === asked + 1))) {
      saved(await this.core.documents.submit(id, ledgerVersionFor(doc, asked)));
      await this.core.moved(id);
      await this.core.tx((c) => recordChange(c, this.core.orgId, "expense", id, by.id, "resubmitted"));
    }
    return this.get(by, id);
  }

  /**
   * Pays approved own-money expenses back from the operating account: one
   * ledger payment per person. Card charges are never paid back. Nobody pays
   * themselves back. The run's id keys each person's payment.
   */
  async payBack(by: DeskUser, input: { id?: unknown; date?: unknown; expenseIds?: unknown }): Promise<{ paid: Expense[] }> {
    this.core.need(by, "books:post", "pay expenses back");
    const runId = uuidOf(input.id, "payment run");
    const date = dayOf(input.date, "pay date");
    if (!Array.isArray(input.expenseIds) || input.expenseIds.length === 0) fail("BAD_INPUT", "Pick the expenses to pay back.");
    const ids = [...new Set((input.expenseIds as unknown[]).map((x) => uuidOf(x, "expense")))];
    const s = await this.core.settings();
    const principalId = await this.core.person(by);
    if (date > this.core.today()) fail("BAD_INPUT", "The pay date can't be in the future.");
    // Leased in id order before anything is read or posted, as bill runs are (QA round 3, M-2).
    return this.core.whileBusy(ids, () => this.payBackLeased(by, s, principalId, runId, date, ids));
  }

  private async payBackLeased(by: DeskUser, s: BooksSettings, principalId: string, runId: string, date: string, ids: string[]): Promise<{ paid: Expense[] }> {
    const rows = await this.core.tx((c) => this.expenseRows(c, s, by), true);
    const chosen = ids.map((id) => rows.find((r) => r.id === id) ?? fail("NOT_FOUND", "No such expense."));
    const byPerson = new Map<string, typeof chosen>();
    for (const e of chosen) byPerson.set(e.spenderId, [...(byPerson.get(e.spenderId) ?? []), e]);
    // All or nothing, as for bill runs: every person still to pay is checked
    // before anything posts; a person an earlier try of this same run (same id,
    // same expenses) already paid is skipped.
    const plan: { key: string; list: typeof chosen }[] = [];
    for (const [spenderId, list] of [...byPerson.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const key = BooksCore.runKey("expense-run", runId, ids, spenderId);
      if (await this.core.landed(principalId, key)) continue;
      if (spenderId === by.id) fail("ROLE_NOT_ALLOWED", "Someone else pays back your own expenses.");
      plan.push({ key, list });
    }
    for (const { list } of plan) {
      for (const e of list) {
        if (e.paidWith === "card") fail("BAD_INPUT", "A company card purchase is never paid back to a person.");
        if (e.status !== "to_pay_back" || e.raw.itemIds.length !== 1) fail("DOCUMENT_STATE", `${e.number ?? "An expense"} isn't approved and owed back.`);
        if (date < e.date) fail("BAD_INPUT", `The pay date can't be before ${e.number ?? "an expense"}'s date.`);
      }
    }
    for (const { key, list } of plan) {
      posted(await this.core.payments.record({
        key, principalId, entityId: s.entityId, partyId: list[0]!.raw.partyId!, role: "employee", direction: "out", date, currency: "USD",
        amount: centsToDecimal(list.reduce((t, e) => t + e.owedCents, 0)), via: { accountId: s.bankAccountId },
        applications: list.map((e) => ({ itemId: e.raw.itemIds[0]!, amount: centsToDecimal(e.owedCents) })),
      }));
    }
    const after = await this.core.tx((c) => this.expenseRows(c, s, by), true);
    return { paid: after.filter((e) => ids.includes(e.id)).map(({ raw: _r, ...e }) => e) };
  }

  /**
   * Pays the company card from the operating account: one ledger payment to
   * the "Company card" party, applied to the approved card charges chosen (all
   * of them dated on or before the pay date when none are named). Partners and
   * owners only. The payment's id is its key, so a retry pays nothing twice.
   */
  async payCard(by: DeskUser, input: { id?: unknown; date?: unknown; expenseIds?: unknown }): Promise<{ paid: Expense[]; totalCents: number }> {
    this.core.need(by, "books:post", "pay the company card");
    const payId = uuidOf(input.id, "card payment");
    const date = dayOf(input.date, "pay date");
    if (date > this.core.today()) fail("BAD_INPUT", "The pay date can't be in the future. Pay on the day the money leaves.");
    const named = input.expenseIds === undefined || input.expenseIds === null ? null
      : Array.isArray(input.expenseIds) && input.expenseIds.length > 0 && input.expenseIds.length <= 500
        ? [...new Set((input.expenseIds as unknown[]).map((x) => uuidOf(x, "expense")))]
        : fail("BAD_INPUT", "Pick the card charges to pay, or none to pay all of them.");
    const s = await this.core.settings();
    const principalId = await this.core.person(by);
    const key = `desk:card-payment:${payId}`;
    const rows = await this.core.tx((c) => this.expenseRows(c, s, by), true);
    if (!(await this.core.landed(principalId, key))) {
      const chosen = named
        ? named.map((id) => rows.find((r) => r.id === id) ?? fail("NOT_FOUND", "No such expense."))
        : rows.filter((r) => r.status === "on_card" && r.date <= date);
      if (!chosen.length) fail("BAD_INPUT", "Nothing approved on the card is waiting to be paid.");
      for (const e of chosen) {
        if (e.paidWith !== "card") fail("BAD_INPUT", "Only card charges are paid to the card; pay people back from Pay back.");
        if (e.status !== "on_card" || e.raw.itemIds.length !== 1) fail("DOCUMENT_STATE", `${e.number ?? "A card charge"} isn't approved and owed to the card.`);
        if (date < e.date) fail("BAD_INPUT", "The pay date can't be before a charge on it.");
      }
      posted(await this.core.payments.record({
        key, principalId, entityId: s.entityId, partyId: chosen[0]!.raw.partyId!, role: "supplier", direction: "out", date, currency: "USD",
        amount: centsToDecimal(chosen.reduce((t, e) => t + e.owedCents, 0)), via: { accountId: s.bankAccountId },
        applications: chosen.map((e) => ({ itemId: e.raw.itemIds[0]!, amount: centsToDecimal(e.owedCents) })),
      }));
    }
    // What the payment (this try's or an earlier one's) settled.
    const after = await this.core.tx((c) => this.expenseRows(c, s, by), true);
    const { rows: settled } = await this.core.tx((c) => c.query(
      `select s.credit_item_id::text as item from settlement s join posting p on p.org_id = s.org_id and p.id = s.posting_id
        where s.org_id = $1 and p.key_scope = $2 and p.request_key = $3
       union select s.debit_item_id::text from settlement s join posting p on p.org_id = s.org_id and p.id = s.posting_id
        where s.org_id = $1 and p.key_scope = $2 and p.request_key = $3`, [this.core.orgId, principalId, key]), true);
    const items = new Set(settled.map((r) => String(r.item)));
    const paid = after.filter((e) => e.raw.itemIds.some((i) => items.has(i)));
    return { paid: paid.map(({ raw: _r, ...e }) => e), totalCents: paid.reduce((t, e) => t + e.amountCents, 0) };
  }
}
