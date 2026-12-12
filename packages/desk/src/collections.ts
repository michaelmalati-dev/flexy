// Collections: who owes Taper money, how late, and the next step to get paid.
// Amounts and lateness come from the ledger (each created invoice's open item),
// worked out on read. The team logs the steps it takes against one reminder
// schedule, the same for every customer (decision 23 in the status doc):
//   3 days before due: a friendly note with the invoice
//   1 day after: a short reminder
//   14 days after: a second reminder
//   30 days after: a call, then a notice
//   60 days after: a final notice
// A step is logged by the person who took it; for an emailed step they can
// have Desk email the reminder to the customer's billing contact (or the
// customer's own address) through the outbox (decision 35). An invoice can be put on hold with a reason (for example
// while a support ticket about the work is open) and released later.
// Members and above log steps and holds; everyone on the team reads.

import { localDay } from "./clock";
import type { SqlClient, SqlPool } from "@flexy/db";
import type { DeskUser } from "./auth";
import { BooksCore, daysBetween, fail, textOf, uuidOf, type BooksSettings } from "./books";
import type { LedgerLink } from "./ledger-link";
import { dollars, mailText, queueMail } from "./mail";

export const REMINDER_SCHEDULE = [
  { step: "before_due", offsetDays: -3, label: "Friendly note with the invoice", action: "Send" },
  { step: "day_1", offsetDays: 1, label: "Short reminder", action: "Send" },
  { step: "day_14", offsetDays: 14, label: "Second reminder", action: "Send" },
  { step: "day_30", offsetDays: 30, label: "Call, then a notice", action: "Call" },
  { step: "day_60", offsetDays: 60, label: "Final notice", action: "Send" },
] as const;
export type ReminderStep = (typeof REMINDER_SCHEDULE)[number]["step"];

export const AGING_BUCKETS = [
  { id: "current", label: "Current", from: -Infinity, to: 0 },
  { id: "1_30", label: "1 to 30 days", from: 1, to: 30 },
  { id: "31_60", label: "31 to 60 days", from: 31, to: 60 },
  { id: "61_90", label: "61 to 90 days", from: 61, to: 90 },
  { id: "over_90", label: "Over 90 days", from: 91, to: Infinity },
] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number]["id"];

export interface NextStep {
  kind: "due" | "upcoming" | "done" | "on_hold";
  step: ReminderStep | null;
  label: string;
  /** The day it falls due by the schedule. */
  on: string | null;
}
export interface CollectionRow {
  invoiceId: string;
  number: string | null;
  customerId: string | null;
  customerName: string | null;
  dueOn: string;
  owedCents: number;
  /** Days past due; negative before it is due. */
  daysLate: number;
  bucket: AgingBucket;
  stepsDone: { step: ReminderStep; on: string; byName: string | null; note: string | null }[];
  notes: { on: string; byName: string | null; text: string }[];
  hold: { reason: string; ticketNumber: number | null; byName: string | null; since: string } | null;
  next: NextStep;
}
export interface Collections {
  today: string;
  rows: CollectionRow[];
  buckets: { id: AgingBucket; label: string; cents: number }[];
  totalCents: number;
  lateCents: number;
  onHoldCents: number;
  /** The receivables account in the ledger, and whether it equals what the invoices say is owed. */
  receivablesCents: number;
  matchesBooks: boolean;
  /** Steps due now (not on hold). */
  dueNow: number;
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The next step for an invoice from the schedule and what was done, worked out on read. */
export function nextStep(dueOn: string, today: string, done: ReadonlySet<string>, onHold: boolean): NextStep {
  if (onHold) return { kind: "on_hold", step: null, label: "On hold", on: null };
  const late = daysBetween(dueOn, today);
  const reached = REMINDER_SCHEDULE.filter((s) => s.offsetDays <= late);
  // The latest step reached that nobody has taken yet: earlier skipped ones are past their moment.
  const latest = reached.at(-1);
  if (latest && !done.has(latest.step)) return { kind: "due", step: latest.step, label: `${latest.action}: ${latest.label.toLowerCase()}`, on: addDays(dueOn, latest.offsetDays) };
  const upcoming = REMINDER_SCHEDULE.find((s) => s.offsetDays > late);
  if (upcoming) return { kind: "upcoming", step: upcoming.step, label: upcoming.label, on: addDays(dueOn, upcoming.offsetDays) };
  return { kind: "done", step: null, label: "Every reminder is done", on: null };
}

export function bucketOf(daysLate: number): AgingBucket {
  return AGING_BUCKETS.find((b) => daysLate >= b.from && daysLate <= b.to)!.id;
}

export class DeskCollections {
  readonly core: BooksCore;

  constructor(pool: SqlPool, orgId: string, link: LedgerLink, now: () => Date = () => new Date()) {
    this.core = new BooksCore(pool, orgId, link, now);
  }

  private async rows(c: SqlClient, s: BooksSettings): Promise<CollectionRow[]> {
    const today = this.core.today();
    const invoices = (await this.core.rows(c, { kind: "invoice", direction: "sales", controlAccountId: s.receivablesAccountId, entityId: s.entityId }))
      .filter((r) => r.docStatus === "approved" && r.openCents > 0);
    if (!invoices.length) return [];
    const { rows: ev } = await c.query(
      `select e.document_id, e.kind, e.step, e.note, e.ticket_number, e.created_at, u.name as actor_name from desk_collection_event e
         left join desk_user u on u.org_id = e.org_id and u.id = e.actor_id
        where e.org_id = $1 and e.document_id = any($2::uuid[]) order by e.seq`, [this.core.orgId, invoices.map((r) => r.id)]);
    return invoices.map((r) => {
      const dueOn = (r.header.dueDate as string | undefined) ?? String(r.header.documentDate);
      const mine = ev.filter((e) => String(e.document_id) === r.id);
      const stepsDone = mine.filter((e) => e.kind === "step").map((e) => ({
        step: e.step as ReminderStep, on: localDay(new Date(e.created_at as string)), byName: (e.actor_name as string | null) ?? null, note: (e.note as string | null) ?? null,
      }));
      const notes = mine.filter((e) => e.kind === "note").map((e) => ({
        on: localDay(new Date(e.created_at as string)), byName: (e.actor_name as string | null) ?? null, text: String(e.note),
      }));
      const lastHold = mine.filter((e) => e.kind === "hold" || e.kind === "release").at(-1);
      const hold = lastHold?.kind === "hold" ? {
        reason: String(lastHold.note), ticketNumber: (lastHold.ticket_number as number | null) ?? null, byName: (lastHold.actor_name as string | null) ?? null,
        since: localDay(new Date(lastHold.created_at as string)),
      } : null;
      const daysLate = daysBetween(dueOn, today);
      return {
        invoiceId: r.id, number: r.number, customerId: r.partyId, customerName: r.partyName, dueOn, owedCents: r.openCents, daysLate, bucket: bucketOf(daysLate),
        stepsDone, notes, hold, next: nextStep(dueOn, today, new Set(stepsDone.map((x) => x.step)), hold !== null),
      };
    }).sort((a, b) => b.daysLate - a.daysLate);
  }

  async get(by: DeskUser): Promise<Collections> {
    this.core.need(by, "books:view", "see the books");
    return this.core.tx(async (c) => {
      const s = await this.core.settings(c);
      const rows = await this.rows(c, s);
      const { rows: bal } = await c.query(
        "select coalesce(sum(functional_debit - functional_credit), 0)::text as v from balance_cache where org_id = $1 and entity_id = $2 and account_id = $3",
        [this.core.orgId, s.entityId, s.receivablesAccountId]);
      const receivablesCents = Number(bal[0]!.v);
      const totalCents = rows.reduce((t, r) => t + r.owedCents, 0);
      return {
        today: this.core.today(), rows,
        buckets: AGING_BUCKETS.map((b) => ({ id: b.id, label: b.label, cents: rows.filter((r) => r.bucket === b.id).reduce((t, r) => t + r.owedCents, 0) })),
        totalCents, lateCents: rows.filter((r) => r.daysLate > 0).reduce((t, r) => t + r.owedCents, 0),
        onHoldCents: rows.filter((r) => r.hold).reduce((t, r) => t + r.owedCents, 0),
        receivablesCents, matchesBooks: receivablesCents === totalCents,
        dueNow: rows.filter((r) => r.next.kind === "due").length,
      };
    }, true);
  }

  private async invoice(c: SqlClient, s: BooksSettings, invoiceId: string): Promise<CollectionRow> {
    const id = uuidOf(invoiceId, "invoice");
    return (await this.rows(c, s)).find((r) => r.invoiceId === id) ?? fail("NOT_FOUND", "That invoice isn't owed.");
  }

  /** Inserts an event under the caller's id; a retry with the same id adds nothing. */
  private async insert(c: SqlClient, by: DeskUser, id: string, invoiceId: string, kind: string, fields: { step?: string; note?: string | null; ticketNumber?: number | null }): Promise<boolean> {
    const r = await c.query(
      `insert into desk_collection_event (id, org_id, document_id, kind, step, note, ticket_number, actor_id, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict do nothing returning id`,
      [id, this.core.orgId, invoiceId, kind, fields.step ?? null, fields.note ?? null, fields.ticketNumber ?? null, by.id, this.core.now()]);
    if (!r.rows.length) {
      const { rows } = await c.query("select document_id, kind, actor_id from desk_collection_event where id = $1", [id]);
      const e = rows[0];
      // Someone logged the same step at the same moment: it stays logged once.
      if (!e && kind === "step") return false;
      if (!e || String(e.document_id) !== invoiceId || e.kind !== kind || String(e.actor_id) !== by.id) fail("ID_TAKEN", "That request id is already used.");
      return false;
    }
    return true;
  }

  /** Logs a step from the schedule as done: the reminder was sent, or the call made. Each step is logged once. */
  async logStep(by: DeskUser, invoiceId: string, input: { id?: unknown; step?: unknown; note?: unknown; send?: unknown }): Promise<Collections> {
    this.core.need(by, "books:draft", "work collections");
    const id = uuidOf(input.id, "request");
    const sched = REMINDER_SCHEDULE.find((x) => x.step === input.step) ?? fail("BAD_INPUT", "Pick a step from the reminder schedule.");
    const step = sched.step;
    const note = textOf(input.note, "note", 1000) ?? null;
    if (input.send !== undefined && typeof input.send !== "boolean") fail("BAD_INPUT", "Say whether to email the reminder.");
    await this.core.tx(async (c) => {
      // One step log per invoice at a time, so two quick clicks can't both email.
      await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`desk-collections:${this.core.orgId}:${uuidOf(invoiceId, "invoice")}`]);
      const s = await this.core.settings(c);
      const row = await this.invoice(c, s, invoiceId);
      // Logged already, by this request or someone else's: it stays logged once, and emails once.
      if (row.stepsDone.some((d) => d.step === step)) return;
      if (row.hold) fail("DOCUMENT_STATE", "This invoice is on hold. Release the hold before taking a reminder step.");
      // Logged or emailed, a step whose moment hasn't come is refused: logged early, it would hide the real one later.
      if (sched.offsetDays > row.daysLate) fail("DOCUMENT_STATE", `It isn't time for that step yet. It is due on ${addDays(row.dueOn, sched.offsetDays)}.`);
      let to: { email: string; name: string | null } | null = null;
      if (input.send === true) {
        // An earlier reminder after a later one would repeat the same past-due email (QA round 4, L-3).
        const order = (x: string) => REMINDER_SCHEDULE.findIndex((r) => r.step === x);
        const later = row.stepsDone.map((d) => REMINDER_SCHEDULE[order(d.step)]).filter((r) => r && order(r.step) > order(step));
        if (later.length) fail("DOCUMENT_STATE", `A later step ("${later[0]!.label}") is already done, so this one isn't emailed. Log it without the email if you need it on record.`);
        to = await this.billingEmail(c, row.customerId);
        if (!to) fail("BAD_INPUT", `${row.customerName ?? "This customer"} has no email address. Add a billing contact's email first.`);
      }
      const added = await this.insert(c, by, id, row.invoiceId, "step", { step, note: to ? (note ? `${note} (emailed ${to.email})` : `Emailed ${to.email}`) : note });
      if (to && added) {
        const m = mailText.reminder({ company: row.customerName ?? "there", invoice: row.number ?? "", owed: dollars(row.owedCents), dueOn: row.dueOn, late: row.daysLate > 0, step: sched.step === "day_60" ? "This is our final notice before we take further steps." : "" });
        await queueMail(c, this.core.orgId, [{ kind: "collection_reminder", to, ...m, refId: row.invoiceId }]);
      }
    });
    return this.get(by);
  }

  /** Where reminders go: the first billing contact with an email, else the customer's own address. */
  private async billingEmail(c: SqlClient, customerId: string | null): Promise<{ email: string; name: string | null } | null> {
    if (!customerId) return null;
    const { rows } = await c.query(
      `select email, name from (
         select ct.email, ct.name, 0 as rank, ct.position from party_contact ct where ct.party_id = $1 and ct.email is not null and 'billing' = any(ct.roles)
         union all select p.email, p.name, 1, 0 from party p where p.id = $1 and p.email is not null) x
       order by rank, position limit 1`, [customerId]);
    return rows[0] ? { email: String(rows[0].email), name: (rows[0].name as string | null) ?? null } : null;
  }

  /** Notes something about an invoice's collection, such as "promised to pay Friday". */
  async note(by: DeskUser, invoiceId: string, input: { id?: unknown; note?: unknown }): Promise<Collections> {
    this.core.need(by, "books:draft", "work collections");
    const id = uuidOf(input.id, "request");
    const note = textOf(input.note, "note", 1000) ?? fail("BAD_INPUT", "Write the note.");
    await this.core.tx(async (c) => {
      const row = await this.invoice(c, await this.core.settings(c), invoiceId);
      await this.insert(c, by, id, row.invoiceId, "note", { note });
    });
    return this.get(by);
  }

  /** Puts an invoice on hold, with the reason and optionally the support ticket behind it. Reminders stop until it is released. */
  async hold(by: DeskUser, invoiceId: string, input: { id?: unknown; reason?: unknown; ticketNumber?: unknown }): Promise<Collections> {
    this.core.need(by, "books:draft", "work collections");
    const id = uuidOf(input.id, "request");
    const reason = textOf(input.reason, "reason", 1000) ?? fail("BAD_INPUT", "Say why it is on hold.");
    let ticketNumber: number | null = null;
    if (input.ticketNumber !== undefined && input.ticketNumber !== null && input.ticketNumber !== "") {
      if (typeof input.ticketNumber !== "number" || !Number.isInteger(input.ticketNumber) || input.ticketNumber < 1) fail("BAD_INPUT", "The ticket number must be a whole number.");
      ticketNumber = input.ticketNumber as number;
    }
    await this.core.tx(async (c) => {
      // One hold or release at a time per invoice (QA round 6, R6-14), as logStep does: the second sees the first.
      await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`desk-collections:${this.core.orgId}:${uuidOf(invoiceId, "invoice")}`]);
      const row = await this.invoice(c, await this.core.settings(c), invoiceId);
      if (ticketNumber !== null) {
        const t = await c.query("select party_id from desk_ticket where org_id = $1 and number = $2", [this.core.orgId, ticketNumber]);
        if (!t.rows.length || String(t.rows[0]!.party_id) !== row.customerId) fail("BAD_INPUT", `Ticket ${ticketNumber} isn't one of ${row.customerName}'s tickets.`);
      }
      if (row.hold) {
        const { rows } = await c.query("select 1 from desk_collection_event where id = $1", [id]);
        if (rows.length) return;
        fail("DOCUMENT_STATE", "This invoice is already on hold.");
      }
      await this.insert(c, by, id, row.invoiceId, "hold", { note: reason, ticketNumber });
    });
    return this.get(by);
  }

  async release(by: DeskUser, invoiceId: string, input: { id?: unknown }): Promise<Collections> {
    this.core.need(by, "books:draft", "work collections");
    const id = uuidOf(input.id, "request");
    await this.core.tx(async (c) => {
      // One hold or release at a time per invoice (QA round 6, R6-14), as logStep does: the second sees the first.
      await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`desk-collections:${this.core.orgId}:${uuidOf(invoiceId, "invoice")}`]);
      const row = await this.invoice(c, await this.core.settings(c), invoiceId);
      if (!row.hold) {
        const { rows } = await c.query("select 1 from desk_collection_event where id = $1", [id]);
        if (rows.length) return;
        fail("DOCUMENT_STATE", "This invoice isn't on hold.");
      }
      await this.insert(c, by, id, row.invoiceId, "release", {});
    });
    return this.get(by);
  }
}
