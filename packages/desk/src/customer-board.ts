// What the Customers screens show beyond the ledger's party (B4 slice 4): a
// customer's plan (decision 41), when it became a customer, its tickets, how
// it pays, and a health worked out from those on read.
//
// Health (taken in B4 slice 4, reversible). The canvas's health "combines
// ticket volume and tone, how late they pay, and how often they use the
// product"; Desk has no tone and no product usage, so health here is ticket
// volume, replies gone late and how late the customer pays:
//   at risk  an invoice more than 30 days late, or 3 or more tickets opened in
//            the last 7 days while an invoice is late;
//   watch    any invoice late, 3 or more tickets opened in the last 7 days, or
//            a reply that has passed its target;
//   good     otherwise.
//
// "Customer since" is the day the ledger recorded the party being created (its
// audit log), so it is a fact of the books rather than something typed in.

import type { SqlClient } from "@flexy/db";
import { DeskAuthError } from "./auth";
import { localDay } from "./clock";
import { can, type Actor } from "./permissions";

export type Health = "good" | "watch" | "at_risk";
export const SURGE_TICKETS = 3;
export const AT_RISK_DAYS_LATE = 30;
/** The most a plan can cost a month: $1,000,000, a guard against cents typed as dollars. */
export const MAX_PLAN_CENTS = 100_000_000;

export interface CustomerPlan { name: string; monthlyCents: number; currency: string; setByName: string | null; setAt: string }

/** The facts health is worked out from. */
export interface HealthFacts { ticketsThisWeek: number; maxDaysLate: number; repliesLate: number }

/** A customer's health and the reasons behind it, in the canvas's words ("3 tickets this week, invoice 12 days late"). */
export function customerHealth(f: HealthFacts): { health: Health; note: string | null } {
  const parts: string[] = [];
  if (f.ticketsThisWeek >= SURGE_TICKETS) parts.push(`${f.ticketsThisWeek} tickets this week`);
  if (f.maxDaysLate > 0) parts.push(`invoice ${f.maxDaysLate} ${f.maxDaysLate === 1 ? "day" : "days"} late`);
  if (f.repliesLate > 0) parts.push(`${f.repliesLate} ${f.repliesLate === 1 ? "reply" : "replies"} late`);
  const health: Health =
    f.maxDaysLate > AT_RISK_DAYS_LATE || (f.ticketsThisWeek >= SURGE_TICKETS && f.maxDaysLate > 0) ? "at_risk"
    : parts.length > 0 ? "watch" : "good";
  const note = parts.length ? parts.join(", ") : null;
  return { health, note: note ? note.charAt(0).toUpperCase() + note.slice(1) : null };
}

const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };

/** The plan in force for each customer now (latest row; a row with no name means none). */
export async function plansNow(c: SqlClient): Promise<Map<string, CustomerPlan>> {
  const { rows } = await c.query(
    `select distinct on (p.party_id) p.party_id, p.name, p.monthly_minor, p.currency, p.created_at, u.name as by_name
       from desk_customer_plan p left join desk_user u on u.id = p.set_by and u.org_id = p.org_id
      order by p.party_id, p.created_at desc, p.seq desc`);
  const out = new Map<string, CustomerPlan>();
  for (const r of rows) {
    if (r.name == null) continue;
    out.set(String(r.party_id), {
      name: String(r.name), monthlyCents: Number(r.monthly_minor), currency: String(r.currency).trim(),
      setByName: (r.by_name as string | null) ?? null, setAt: new Date(r.created_at as string).toISOString(),
    });
  }
  return out;
}

/** The total of plans in force at the end of each of the last `months` months, oldest first (this month last). */
export async function monthlyHistory(c: SqlClient, today: string, months: number): Promise<number[]> {
  const ends = monthEnds(today, months);
  const { rows } = await c.query(
    `select e.d::text as d, coalesce(sum(x.monthly_minor), 0)::text as total
       from unnest($1::date[]) as e(d)
       left join lateral (
         select distinct on (p.party_id) p.monthly_minor from desk_customer_plan p
          where (p.created_at at time zone current_setting('TimeZone'))::date <= e.d
          order by p.party_id, p.created_at desc, p.seq desc) x on true
      group by e.d order by e.d`, [ends]);
  return rows.map((r) => Number(r.total));
}

/** The last day of each of the last `months` months, oldest first; the newest is today. */
export function monthEnds(today: string, months: number): string[] {
  const [y, m] = today.split("-").map(Number) as [number, number];
  const out: string[] = [];
  for (let i = months - 1; i >= 1; i--) {
    const end = new Date(Date.UTC(y, m - i, 0)); // day 0 of the next month: the last day of month m - i
    out.push(end.toISOString().slice(0, 10));
  }
  out.push(today);
  return out;
}

/** The first and last day of the month before today's. */
export function lastMonth(today: string): { from: string; to: string; label: string } {
  const [y, m] = today.split("-").map(Number) as [number, number];
  const from = new Date(Date.UTC(y, m - 2, 1));
  const to = new Date(Date.UTC(y, m - 1, 0));
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10), label: from.toLocaleDateString("en-US", { month: "long", timeZone: "UTC" }) };
}

/** When the ledger recorded each customer being created, as company days. */
export async function customersSince(c: SqlClient): Promise<Map<string, string>> {
  const { rows } = await c.query(
    `select target_id, min(recorded_at) as at from audit_log where target_type = 'party' and command = 'party.create' group by target_id`);
  return new Map(rows.map((r) => [String(r.target_id), localDay(new Date(r.at as string))]));
}

export interface TicketFacts {
  open: number; thisWeek: number; repliesLate: number; last90: number; last90Escalated: number;
  /** Tickets opened in each of the last five weeks, oldest first. */
  weeks: number[];
  lastContact: string | null; latestSubject: string | null;
  /** Average minutes to the first reply over tickets answered in the last 90 days. */
  avgFirstReplyMinutes: number | null;
}

/** Ticket facts for every customer at once. */
export async function ticketFacts(c: SqlClient, now: Date): Promise<Map<string, TicketFacts>> {
  const week = new Date(now.getTime() - 7 * DAY);
  const d90 = new Date(now.getTime() - 90 * DAY);
  const weeksBack = (n: number) => new Date(now.getTime() - n * 7 * DAY);
  const { rows } = await c.query(
    `select t.party_id,
            count(*) filter (where t.status in ('new', 'open', 'waiting_on_client')) as open,
            count(*) filter (where t.created_at > $1) as this_week,
            count(*) filter (where t.status in ('new', 'open') and t.first_response_at is null and t.reply_due_at < $2) as replies_late,
            count(*) filter (where t.created_at > $3) as last90,
            count(*) filter (where t.created_at > $3 and exists (select 1 from desk_work_item w where w.ticket_id = t.id and w.org_id = t.org_id)) as escalated,
            count(*) filter (where t.created_at > $4 and t.created_at <= $5) as w1,
            count(*) filter (where t.created_at > $5 and t.created_at <= $6) as w2,
            count(*) filter (where t.created_at > $6 and t.created_at <= $7) as w3,
            count(*) filter (where t.created_at > $7 and t.created_at <= $1) as w4,
            count(*) filter (where t.created_at > $1) as w5,
            avg(extract(epoch from (t.first_response_at - t.created_at)) / 60) filter (where t.first_response_at is not null and t.created_at > $3) as avg_reply,
            (array_agg(t.subject order by t.created_at desc))[1] as latest_subject,
            (select max(m.created_at) from desk_ticket_message m where m.party_id = t.party_id and m.org_id = t.org_id and m.visibility = 'client') as last_contact
       from desk_ticket t group by t.party_id, t.org_id`,
    [week, now, d90, weeksBack(5), weeksBack(4), weeksBack(3), weeksBack(2)]);
  return new Map(rows.map((r) => [String(r.party_id), {
    open: Number(r.open), thisWeek: Number(r.this_week), repliesLate: Number(r.replies_late), last90: Number(r.last90), last90Escalated: Number(r.escalated),
    weeks: [r.w1, r.w2, r.w3, r.w4, r.w5].map(Number),
    lastContact: r.last_contact ? new Date(r.last_contact as string).toISOString() : null,
    latestSubject: (r.latest_subject as string | null) ?? null,
    avgFirstReplyMinutes: r.avg_reply == null ? null : Math.round(Number(r.avg_reply)),
  }]));
}

export const emptyTickets = (): TicketFacts => ({ open: 0, thisWeek: 0, repliesLate: 0, last90: 0, last90Escalated: 0, weeks: [0, 0, 0, 0, 0], lastContact: null, latestSubject: null, avgFirstReplyMinutes: null });

/** Posted Subscriptions revenue (account 4000) between two days, in cents; null when the books aren't set up. */
export async function subscriptionsRevenue(c: SqlClient, orgId: string, from: string, to: string): Promise<number | null> {
  const books = (await c.query("select entity_id from desk_books")).rows[0];
  if (!books) return null;
  const { rows } = await c.query(
    `select coalesce(sum(-l.functional_amount), 0)::text as v from journal_line l
       join journal j on j.id = l.journal_id
       join book_layer b on b.id = l.book_layer_id and b.kind = 'base'
       join account a on a.id = l.account_id and a.org_id = l.org_id and a.code = '4000'
      where l.org_id = $1 and l.entity_id = $2 and l.effective_date between $3::date and $4::date and j.journal_type <> 'closing'`,
    [orgId, books.entity_id, from, to]);
  return Number(rows[0]!.v);
}

/**
 * Sets a customer's plan from now, as the person (decision 41): partners and
 * owners only, like every change to a customer (decision 11). A null name
 * takes the plan away. The request id is the row's id, so a retry adds nothing.
 */
export async function setPlan(c: SqlClient, orgId: string, by: Actor & { id: string }, input: { partyId: string; name: unknown; monthlyCents: unknown; requestId: unknown; currency: string; now: Date }): Promise<void> {
  if (by.kind !== "staff" || !can(by, "customers:edit")) fail("ROLE_NOT_ALLOWED", "Only partners and owners change a customer's plan.");
  if (typeof input.requestId !== "string" || !UUID.test(input.requestId)) fail("BAD_INPUT", "That request id isn't valid.");
  let name: string | null = null;
  if (input.name !== null && input.name !== undefined) {
    if (typeof input.name !== "string") fail("BAD_INPUT", "The plan's name must be text.");
    name = (input.name as string).replace(/\s+/g, " ").trim() || null;
    if (name && name.length > 60) fail("BAD_INPUT", "A plan's name can be at most 60 characters.");
  }
  const cents = name === null ? 0 : input.monthlyCents;
  if (typeof cents !== "number" || !Number.isInteger(cents) || cents < 0 || cents > MAX_PLAN_CENTS) fail("BAD_INPUT", "A plan costs whole cents a month, from $0 to $1,000,000.");
  const added = await c.query(
    `insert into desk_customer_plan (id, org_id, party_id, name, monthly_minor, currency, set_by, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (id) do nothing returning id`,
    [input.requestId, orgId, input.partyId, name, cents, input.currency, by.id, input.now]);
  if (added.rows.length) return;
  const prior = (await c.query("select party_id, name, monthly_minor from desk_customer_plan where id = $1", [input.requestId])).rows[0];
  if (!prior || String(prior.party_id) !== input.partyId || (prior.name ?? null) !== name || Number(prior.monthly_minor) !== cents) {
    fail("ID_TAKEN", "That request id was already used for another change. Start again.");
  }
}
