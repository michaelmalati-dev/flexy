// Customers for the team's Customers screens: the companies behind the client
// logins, with their contacts and addresses. A customer is a party in the
// ledger's party tables. Reading is a query here; creating, changing or
// archiving one is a ledger command (party.create, party.update) run as the
// person who asked, never an insert from this module (see ledger-link.ts).

import { randomUUID } from "node:crypto";
import { oneLine } from "./one-line";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { CONTACT_ROLES, type CommandError, type Party, type PartyAddress, type PartyContact, type PartyRole } from "@flexy/ledger";
import { DeskAuthError, type AuthErrorCode } from "./auth";
import { whileBusy } from "./busy";
import { ensurePerson, type LedgerLink } from "./ledger-link";
import { can, type Actor } from "./permissions";
import { clientRates, ownRateSql, rateSql, type RateChange, type RateInForce } from "./rates";
import type { DeskBooks, InvoiceRow } from "./books";
import { localDay } from "./clock";
import {
  customersSince, customerHealth, emptyTickets, lastMonth, monthEnds, monthlyHistory, plansNow, setPlan, subscriptionsRevenue, ticketFacts,
  type CustomerPlan, type Health, type TicketFacts,
} from "./customer-board";

export interface CustomerSummary {
  id: string;
  name: string;
  email: string | null;
  termsDays: number;
  contacts: number;
  logins: number;
  activeLogins: number;
  /** The hourly rate in force today, in cents; isDefault when it is the company default (B1). */
  hourlyRate: { cents: number; isDefault: boolean };
  /** The plan in force now (decision 41); null when it has none. */
  plan: CustomerPlan | null;
}

/** How a customer pays, from the ledger's invoices (B4 slice 4). */
export interface CustomerMoney {
  /** Open on created invoices. */
  owedCents: number;
  /** Open on invoices past their due day. */
  lateCents: number;
  /** The most days any open invoice is past due; 0 when none is. */
  maxDaysLate: number;
  /** Paid invoices, and how late on average the last six of them were paid (0 is on time); null with none paid. */
  paidCount: number;
  avgDaysLate: number | null;
}

/** One row of the Customers screen (B4 slice 4). */
export interface CustomerBoardRow extends CustomerSummary {
  /** The company day the ledger recorded the customer being created. */
  since: string | null;
  openTickets: number;
  health: Health;
  /** Why health is not good ("3 tickets this week, invoice 12 days late"), else the latest ticket's subject. */
  note: string | null;
  healthNote: string | null;
  /** Tickets opened in each of the last five weeks, oldest first. */
  weeks: number[];
  /** The last message from either side on its tickets. */
  lastContact: string | null;
}

/** The Customers screen: its rows and number cards (B4 slice 4). */
export interface CustomerBoard {
  today: string;
  rows: CustomerBoardRow[];
  openTickets: number;
  addedThisQuarter: number;
  /** Customers at the end of each of the last six months, oldest first. */
  countHistory: number[];
  /** The plans in force now, a month, and at the end of each of the last six months. */
  monthlyCents: number;
  monthlyHistory: number[];
  /** What the books posted to Subscriptions last month, to compare with; null when the books aren't set up. */
  books: { month: string; subscriptionsCents: number } | null;
  needAttention: { id: string; name: string }[];
}

/** The customer page's own facts beyond the party (B4 slice 4). */
export interface CustomerProfile {
  since: string | null;
  health: Health;
  healthNote: string | null;
  openTickets: number;
  last90: number;
  last90Escalated: number;
  avgFirstReplyMinutes: number | null;
  /** Its newest tickets, for the Tickets card. */
  tickets: { id: string; number: number; subject: string; status: string; createdAt: string; replyDueAt: string; fixDueAt: string; firstResponseAt: string | null; devOpen: number; devActive: number }[];
  /** Null for someone who can't see the books. */
  money: CustomerMoney | null;
  /** Hours logged for it this year, in minutes. Partners and owners see everyone's time (decision 9); null for others. */
  supportMinutesThisYear: number | null;
  /** Partners and owners change the plan. */
  canChangePlan: boolean;
}

/** A customer's hourly rate as its page shows it (B1). */
export interface CustomerRate extends RateInForce {
  /** The loaded cost of an hour, to compare the rate with. */
  costCents: number;
  /** Partners and owners change rates. */
  canChange: boolean;
  /** The customer's own rates, newest first; empty when it has only ever used the default. */
  history: RateChange[];
}

export interface CustomerDetail extends CustomerSummary {
  profile: CustomerProfile;
  /** The party's version: an edit says which one it started from, so two people can't overwrite each other. */
  version: number;
  rate: CustomerRate;
  taxId: string | null;
  contactList: { id: string; name: string; email: string | null; phone: string | null; roles: string[] }[];
  addresses: { id: string; kind: "billing" | "shipping"; label: string | null; lines: string[]; city: string | null; region: string | null; postalCode: string | null; country: string; isDefault: boolean }[];
}

type Row = Record<string, unknown>;

const summary = (r: Row): CustomerSummary => ({
  id: r.id as string, name: r.name as string, email: (r.email as string | null) ?? null, termsDays: r.terms_days as number,
  contacts: Number(r.contacts), logins: Number(r.logins), activeLogins: Number(r.active_logins),
  hourlyRate: { cents: Number(r.rate_cents), isDefault: !r.own_rate }, plan: null,
});

type Raw = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const bad = (message: string): never => { throw new DeskAuthError("BAD_INPUT", message); };

function text(v: unknown, what: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") return bad(`The ${what} must be text.`);
  const t = v.trim();
  if (t.length > max) return bad(`The ${what} can be at most ${max} characters.`);
  return t === "" ? undefined : t;
}
function uuid(v: unknown, what: string): string {
  if (typeof v !== "string" || !UUID.test(v)) return bad(`That ${what} id isn't valid.`);
  return v;
}
function terms(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 3650) return bad("Payment terms are a whole number of days, 0 to 3,650.");
  return v;
}
function contacts(v: unknown): PartyContact[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 50) return bad("Contacts are a list of up to 50.");
  return v.map((raw: Raw) => {
    const roles = raw?.roles === undefined ? [] : raw.roles;
    if (!Array.isArray(roles) || roles.some((r) => !(CONTACT_ROLES as readonly string[]).includes(r as string))) return bad("A contact has an unknown role.");
    const name = text(raw?.name, "contact name", 200);
    if (!name) return bad("Every contact needs a name.");
    return {
      id: raw.id === undefined || raw.id === "" ? randomUUID() : uuid(raw.id, "contact"), name,
      email: text(raw.email, "contact email", 320), phone: text(raw.phone, "contact phone", 40), roles: roles as PartyContact["roles"],
    } as PartyContact;
  });
}
/** The billing address as the form sends it; null clears it, undefined leaves it. */
function billing(v: unknown): Raw | null | undefined { return address(v, "billing"); }
/** An address as the form sends it; null clears it, undefined leaves it. */
function address(v: unknown, kind: "billing" | "shipping"): Raw | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) return bad(`The ${kind} address isn't valid.`);
  const a = v as Raw;
  const lines = a.lines === undefined ? [] : a.lines;
  if (!Array.isArray(lines) || lines.length > 4 || lines.some((l) => typeof l !== "string" || l.length > 200)) return bad("An address has up to four lines of text.");
  const kept = (lines as string[]).map((l) => l.trim()).filter((l) => l !== "");
  if (kept.length === 0 && !a.city && !a.postalCode) return null; // an empty form means no address
  if (kept.length === 0) return bad(`A ${kind} address needs at least one street line.`);
  return {
    lines: kept, city: text(a.city, "city", 100), region: text(a.region, "region", 100), postalCode: text(a.postalCode, "postal code", 20),
    country: (text(a.country, "country", 2) ?? "US").toUpperCase(),
  };
}

/** A ledger refusal as the desk's own error, with the ledger's words. */
function refusal(errors: readonly CommandError[]): DeskAuthError {
  const e = errors[0] ?? { code: "REFUSED", message: "The ledger refused this change." };
  const code: AuthErrorCode =
    e.code === "NOT_AUTHORIZED" ? "ROLE_NOT_ALLOWED"
    : e.code === "VERSION_STALE" ? "VERSION_STALE"
    : e.code === "IDEMPOTENCY_CONFLICT" || e.code === "PARTY_EXISTS" ? "ID_TAKEN"
    : e.code === "PARTY_UNKNOWN" ? "NOT_FOUND" : "BAD_INPUT";
  return new DeskAuthError(code, e.message);
}

export class DeskCustomers {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly ledger?: LedgerLink, private readonly now: () => Date = () => new Date(),
    private readonly books?: DeskBooks) {}

  /** How each customer pays, from the ledger's invoices; empty when the books aren't set up or can't be read. */
  private async money(by: Actor): Promise<Map<string, CustomerMoney> | null> {
    if (!this.books || by.kind !== "staff" || !can(by, "books:view")) return null;
    let invoices: InvoiceRow[];
    try { invoices = (await this.books.listInvoices(by as never)).invoices; } catch (e) {
      if (e instanceof DeskAuthError && e.code === "NOT_CONFIGURED") return new Map();
      throw e;
    }
    const today = localDay(this.now());
    const by_ = new Map<string, CustomerMoney>();
    const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
    for (const i of invoices) {
      if (!i.customerId) continue;
      const m = by_.get(i.customerId) ?? { owedCents: 0, lateCents: 0, maxDaysLate: 0, paidCount: 0, avgDaysLate: null };
      if (i.status === "owed" || i.status === "late" || i.status === "part_paid") {
        m.owedCents += i.openCents;
        const late = i.dueOn ? days(i.dueOn, today) : 0;
        if (late > 0) { m.lateCents += i.openCents; m.maxDaysLate = Math.max(m.maxDaysLate, late); }
      }
      by_.set(i.customerId, m);
    }
    for (const [id, m] of by_) {
      const paid = invoices.filter((i) => i.customerId === id && i.status === "paid" && i.paidOn && i.dueOn).sort((a, b) => b.paidOn!.localeCompare(a.paidOn!));
      m.paidCount = paid.length;
      const last = paid.slice(0, 6);
      m.avgDaysLate = last.length ? Math.round(last.reduce((t, i) => t + Math.max(0, days(i.dueOn!, i.paidOn!)), 0) / last.length) : null;
    }
    return by_;
  }

  /** The Customers screen (B4 slice 4): every customer with its plan, health, tickets, and the number cards. */
  async board(by: Actor): Promise<CustomerBoard> {
    this.requireTeam(by);
    const money = await this.money(by);
    const now = this.now();
    const today = localDay(now);
    return this.teamTx(async (c) => {
      const { rows } = await c.query(this.query("true"), [this.orgId, now]);
      const plans = await plansNow(c);
      const since = await customersSince(c);
      const facts = await ticketFacts(c, now);
      const out: CustomerBoardRow[] = rows.map((r) => {
        const s = { ...summary(r), plan: plans.get(String(r.id)) ?? null };
        const t: TicketFacts = facts.get(s.id) ?? emptyTickets();
        const h = customerHealth({ ticketsThisWeek: t.thisWeek, maxDaysLate: money?.get(s.id)?.maxDaysLate ?? 0, repliesLate: t.repliesLate });
        return {
          ...s, since: since.get(s.id) ?? null, openTickets: t.open, health: h.health, healthNote: h.note,
          note: h.note ?? (t.latestSubject ? `Last asked: ${t.latestSubject}` : null), weeks: t.weeks, lastContact: t.lastContact,
        };
      });
      const quarterStart = `${today.slice(0, 5)}${String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, "0")}-01`;
      const ends = monthEnds(today, 6);
      const lm = lastMonth(today);
      const subs = await subscriptionsRevenue(c, this.orgId, lm.from, lm.to);
      return {
        today, rows: out,
        openTickets: out.reduce((t, r) => t + r.openTickets, 0),
        addedThisQuarter: out.filter((r) => r.since !== null && r.since >= quarterStart).length,
        // The last point is today: every customer there is now.
        countHistory: ends.map((d, i) => (i === ends.length - 1 ? out.length : out.filter((r) => r.since !== null && r.since <= d).length)),
        monthlyCents: out.reduce((t, r) => t + (r.plan?.monthlyCents ?? 0), 0),
        monthlyHistory: await monthlyHistory(c, today, 6),
        books: subs === null ? null : { month: lm.label, subscriptionsCents: subs },
        needAttention: out.filter((r) => r.health !== "good").map((r) => ({ id: r.id, name: r.name })),
      };
    });
  }

  /** Sets the customer's plan from now, as the person (decision 41). A null name takes it away. */
  async setPlan(by: Actor & { id: string; name: string }, id: string, input: { name: unknown; monthlyCents: unknown; requestId: unknown }): Promise<CustomerDetail> {
    this.requireEdit(by);
    await this.get(id, by);
    await this.teamTx(async (c) => {
      const cur = (await c.query("select currency from desk_time_setting")).rows[0];
      await setPlan(c, this.orgId, by, { partyId: id, name: input.name, monthlyCents: input.monthlyCents, requestId: input.requestId, currency: cur ? String(cur.currency).trim() : "USD", now: this.now() });
    }, false);
    return this.get(id, by);
  }

  /** A read as the team: rates are kept from any session without the staff scope. */
  private teamTx<T>(work: (c: SqlClient) => Promise<T>, readOnly = true): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      return work(c);
    }, { readOnly });
  }

  private requireEdit(by: Actor): void {
    if (by.kind !== "staff" || !can(by, "customers:edit")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't change customers.");
  }

  private requireTeam(by: Actor): void {
    // The team's CRM screens. A client login never sees the customer list.
    if (by.kind !== "staff" || !can(by, "plan:view")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't see customers.");
  }

  async list(by: Actor): Promise<CustomerSummary[]> {
    this.requireTeam(by);
    return this.teamTx(async (c) => {
      const { rows } = await c.query(this.query("true"), [this.orgId, this.now()]);
      const plans = await plansNow(c);
      return rows.map((r) => ({ ...summary(r), plan: plans.get(String(r.id)) ?? null }));
    });
  }

  async get(id: string, by: Actor): Promise<CustomerDetail> {
    this.requireTeam(by);
    const money = UUID.test(id) ? await this.money(by) : null;
    return this.teamTx(async (c) => {
      const { rows } = await c.query(this.query("p.id = $3"), [this.orgId, this.now(), id]);
      if (!rows[0]) throw new DeskAuthError("NOT_FOUND", "No such customer.");
      const contacts = await c.query(
        "select id, name, email, phone, roles from party_contact where party_id = $1 and org_id = $2 order by position", [id, this.orgId]);
      const addresses = await c.query(
        "select id, kind, label, lines, city, region, postal_code, country, is_default from party_address where party_id = $1 and org_id = $2 order by position", [id, this.orgId]);
      const cost = (await c.query("select loaded_cost_minor_per_hour from desk_time_setting")).rows[0];
      const rate: CustomerRate = {
        ...await clientRates.inForce(c, id, this.now()),
        costCents: cost ? Number(cost.loaded_cost_minor_per_hour) : 9000,
        canChange: by.kind === "staff" && can(by, "customers:edit"),
        history: await clientRates.history(c, id),
      };
      const now = this.now();
      const t = (await ticketFacts(c, now)).get(id) ?? emptyTickets();
      const m = money?.get(id) ?? (money ? { owedCents: 0, lateCents: 0, maxDaysLate: 0, paidCount: 0, avgDaysLate: null } : null);
      const h = customerHealth({ ticketsThisWeek: t.thisWeek, maxDaysLate: m?.maxDaysLate ?? 0, repliesLate: t.repliesLate });
      const list = await c.query(
        `select t.id, t.number, t.subject, t.status, t.created_at, t.reply_due_at, t.fix_due_at, t.first_response_at,
                (select count(*) from desk_work_item w where w.ticket_id = t.id and w.org_id = t.org_id and w.status <> 'done') as dev_open,
                (select count(*) from desk_work_item w where w.ticket_id = t.id and w.org_id = t.org_id and w.status in ('in_progress', 'review')) as dev_active
           from desk_ticket t where t.party_id = $1 order by t.created_at desc, t.number desc limit 8`, [id]);
      const everyone = by.kind === "staff" && can(by, "time:approve");
      const year = `${localDay(now).slice(0, 4)}-01-01`;
      const minutes = everyone
        ? Number((await c.query("select coalesce(sum(minutes), 0)::int as m from desk_time_entry where party_id = $1 and work_date >= $2::date", [id, year])).rows[0]!.m)
        : null;
      const profile: CustomerProfile = {
        since: (await customersSince(c)).get(id) ?? null, health: h.health, healthNote: h.note,
        openTickets: t.open, last90: t.last90, last90Escalated: t.last90Escalated, avgFirstReplyMinutes: t.avgFirstReplyMinutes,
        tickets: list.rows.map((r) => ({
          id: r.id as string, number: r.number as number, subject: r.subject as string, status: r.status as string,
          createdAt: new Date(r.created_at as string).toISOString(), replyDueAt: new Date(r.reply_due_at as string).toISOString(),
          fixDueAt: new Date(r.fix_due_at as string).toISOString(), firstResponseAt: r.first_response_at ? new Date(r.first_response_at as string).toISOString() : null,
          devOpen: Number(r.dev_open), devActive: Number(r.dev_active),
        })),
        money: m, supportMinutesThisYear: minutes, canChangePlan: by.kind === "staff" && can(by, "customers:edit"),
      };
      return {
        ...summary(rows[0]), plan: (await plansNow(c)).get(id) ?? null, profile,
        version: rows[0].version as number, rate, taxId: (rows[0].tax_id as string | null) ?? null,
        contactList: contacts.rows.map((r) => ({ id: r.id as string, name: r.name as string, email: (r.email as string | null) ?? null, phone: (r.phone as string | null) ?? null, roles: r.roles as string[] })),
        addresses: addresses.rows.map((r) => ({
          id: r.id as string, kind: r.kind as "billing" | "shipping", label: (r.label as string | null) ?? null, lines: r.lines as string[],
          city: (r.city as string | null) ?? null, region: (r.region as string | null) ?? null, postalCode: (r.postal_code as string | null) ?? null,
          country: r.country as string, isDefault: r.is_default as boolean,
        })),
      };
    });
  }

  /**
   * Sets the customer's hourly rate from today, as the person (B1). Partners
   * and owners only (decision 11). Time already logged keeps the rate it had;
   * the request id makes a retry a no-op.
   */
  async setRate(by: Actor & { id: string; name: string }, id: string, input: { cents: unknown; requestId: unknown }): Promise<CustomerDetail> {
    this.requireEdit(by);
    await this.get(id, by);
    await this.teamTx(async (c) => {
      const cur = (await c.query("select currency from desk_time_setting")).rows[0];
      await clientRates.set(c, this.orgId, by, { partyId: id, cents: input.cents, requestId: input.requestId, currency: cur ? String(cur.currency).trim() : "USD", now: this.now() });
    }, false);
    return this.get(id, by);
  }


  // ---- changes, through the ledger's party commands ---------------------------------------

  private link(): LedgerLink {
    if (!this.ledger) throw new DeskAuthError("NOT_CONFIGURED", "Desk isn't linked to the ledger on this server.");
    return this.ledger;
  }

  /** Runs one party command as this person and returns the customer as it now stands. */
  private async run(by: Actor & { id: string; name: string }, key: string, command: Parameters<LedgerLink["commands"]["execute"]>[0]["command"], id: string): Promise<CustomerDetail> {
    const link = this.link();
    await ensurePerson(link, by);
    const r = await link.commands.execute({ key, principalId: by.id, command });
    if (r.status !== "done") throw refusal(r.errors);
    return this.get(id, by);
  }

  /** The receivables control account a customer's role posts to. */
  private async receivables(): Promise<string> {
    const a = (await this.link().store.setup()).allAccounts().find((x) => x.controlSubledger === "receivables" && x.activeTo === undefined);
    if (!a) throw new DeskAuthError("NOT_CONFIGURED", "The ledger has no receivables control account yet.");
    return a.id;
  }

  /** Adds a customer. The caller's id makes a retry a no-op. */
  async create(by: Actor & { id: string; name: string }, input: { id: unknown; name: unknown; email?: unknown; taxId?: unknown; termsDays?: unknown; contacts?: unknown; billingAddress?: unknown; shippingAddress?: unknown }): Promise<CustomerDetail> {
    this.requireEdit(by);
    const id = uuid(input.id, "customer");
    const name = oneLine(text(input.name, "name", 200), "name");
    if (!name) return bad("A customer needs a name.");
    const bill = billing(input.billingAddress);
    const ship = address(input.shippingAddress, "shipping");
    const party: Omit<Party, "archived" | "version"> = {
      id, name, roles: [{ role: "customer", controlAccountId: await this.receivables(), termsDays: terms(input.termsDays) ?? 30 }],
      email: text(input.email, "email", 320), taxId: text(input.taxId, "tax id", 50),
      contacts: contacts(input.contacts) ?? [], defaultRecipients: {},
      addresses: [
        ...(bill ? [{ id: randomUUID(), kind: "billing", ...bill, isDefault: true } as PartyAddress] : []),
        ...(ship ? [{ id: randomUUID(), kind: "shipping", ...ship, isDefault: true } as PartyAddress] : []),
      ],
    };
    return this.run(by, `desk-customer-create-${id}`, { type: "party.create", party }, id);
  }

  /**
   * Changes a customer. `expectedVersion` is the version the form was opened on;
   * `requestId` makes a retry a no-op. Contacts are sent whole (the form shows
   * them all). The form edits the billing address and the default shipping
   * address; any other shipping addresses are kept as they are.
   */
  async update(by: Actor & { id: string; name: string }, customerId: string, input: { requestId: unknown; expectedVersion: unknown; name?: unknown; email?: unknown; taxId?: unknown; termsDays?: unknown; contacts?: unknown; billingAddress?: unknown; shippingAddress?: unknown }): Promise<CustomerDetail> {
    this.requireEdit(by);
    const id = uuid(customerId, "customer");
    const requestId = uuid(input.requestId, "request");
    if (typeof input.expectedVersion !== "number" || !Number.isInteger(input.expectedVersion)) return bad("Say which version of the customer this change started from.");
    const old = (await this.link().store.setup()).party(id);
    if (!old || old.archived || !old.roles.some((r) => r.role === "customer")) throw new DeskAuthError("NOT_FOUND", "No such customer.");
    const changes: Record<string, unknown> = {};
    if ("name" in input) { const n = oneLine(text(input.name, "name", 200), "name"); if (!n) return bad("A customer needs a name."); changes.name = n; }
    if ("email" in input) changes.email = text(input.email, "email", 320);
    if ("taxId" in input) changes.taxId = text(input.taxId, "tax id", 50);
    if ("termsDays" in input) {
      const t = terms(input.termsDays);
      if (t === undefined) return bad("Payment terms are a whole number of days, 0 to 3,650.");
      changes.roles = old.roles.map((r: PartyRole) => (r.role === "customer" ? { ...r, termsDays: t } : r));
    }
    let nextContacts: PartyContact[] | undefined = "contacts" in input ? contacts(input.contacts) : undefined;
    if ("contacts" in input && nextContacts === undefined) nextContacts = [];
    if (nextContacts) {
      changes.contacts = nextContacts;
      // A contact who is gone can't stay a default recipient.
      const keep = new Set(nextContacts.map((c) => c.id));
      changes.defaultRecipients = Object.fromEntries(Object.entries(old.defaultRecipients ?? {}).map(([k, ids]) => [k, (ids as readonly string[]).filter((i) => keep.has(i))]).filter(([, ids]) => (ids as string[]).length > 0));
    }
    let addresses: readonly PartyAddress[] = old.addresses ?? [];
    if ("billingAddress" in input) {
      const b = billing(input.billingAddress);
      const others = addresses.filter((a) => a.kind !== "billing");
      const current = addresses.find((a) => a.kind === "billing");
      addresses = b ? [{ id: current?.id ?? randomUUID(), kind: "billing", ...b, isDefault: true } as PartyAddress, ...others] : others;
    }
    if ("shippingAddress" in input) {
      const sh = address(input.shippingAddress, "shipping");
      const current = addresses.find((a) => a.kind === "shipping" && a.isDefault) ?? addresses.find((a) => a.kind === "shipping");
      const others = addresses.filter((a) => a !== current);
      addresses = sh ? [...others, { id: current?.id ?? randomUUID(), kind: "shipping", ...sh, isDefault: true } as PartyAddress] : others;
    }
    if ("billingAddress" in input || "shippingAddress" in input) changes.addresses = addresses;
    if (Object.keys(changes).length === 0) return this.get(id, by);
    return this.run(by, `desk-customer-update-${requestId}`, { type: "party.update", partyId: id, expectedVersion: input.expectedVersion, changes: changes as never }, id);
  }

  /** Takes a customer off the lists. Refused while any of its logins is active: disable them first. */
  async archive(by: Actor & { id: string; name: string }, customerId: string, input: { requestId: unknown; expectedVersion: unknown }): Promise<void> {
    this.requireEdit(by);
    const id = uuid(customerId, "customer");
    const requestId = uuid(input.requestId, "request");
    if (typeof input.expectedVersion !== "number" || !Number.isInteger(input.expectedVersion)) return bad("Say which version of the customer this change started from.");
    // Under a lease on the customer, as switching one of its logins back on is (QA round 3, L-2): the two
    // can't pass each other, so a customer is never archived with an active login.
    await whileBusy(this.pool, this.orgId, [id], () => this.archiveLeased(by, id, requestId, input.expectedVersion as number),
      () => { throw new DeskAuthError("VERSION_STALE", "Someone is changing this customer or one of its logins at the same moment. Reload, then try again."); });
  }

  private async archiveLeased(by: Actor & { id: string; name: string }, id: string, requestId: string, expectedVersion: number): Promise<void> {
    const detail = await this.get(id, by);
    if (detail.activeLogins > 0) return bad(`${detail.name} still has ${detail.activeLogins} active portal login${detail.activeLogins === 1 ? "" : "s"}. Disable them first.`);
    // Nothing owed either way and no invoice waiting, like suppliers (QA M7). Only receivable and payable lines
    // (open items) count: a payment also names the customer on the bank line, which is not money owed.
    const open = await appTransaction(this.pool, this.orgId, async (c) => {
      const owed = Number((await c.query("select coalesce(sum(functional_amount), 0)::bigint as n from journal_line where party_id = $1 and subledger_record_id is not null", [id])).rows[0]!.n);
      const drafts = Number((await c.query(
        `select count(*)::int as n from document d join document_version v on v.org_id = d.org_id and v.document_id = d.id and v.version = d.current_version
          where d.kind = 'invoice' and d.direction = 'sales' and d.status in ('draft', 'submitted') and v.header->>'partyId' = $1::text`, [id])).rows[0]!.n);
      return { owed, drafts };
    });
    if (open.owed !== 0) return bad(`${detail.name} has an open balance of $${(Math.abs(open.owed) / 100).toFixed(2)}${open.owed < 0 ? " in credit" : ""}. Settle it before archiving.`);
    if (open.drafts > 0) return bad(`${detail.name} has ${open.drafts} draft invoice${open.drafts === 1 ? "" : "s"}. Delete or create ${open.drafts === 1 ? "it" : "them"} first.`);
    const link = this.link();
    await ensurePerson(link, by);
    const r = await link.commands.execute({ key: `desk-customer-archive-${requestId}`, principalId: by.id, command: { type: "party.update", partyId: id, expectedVersion, changes: { archived: true } } });
    if (r.status !== "done") throw refusal(r.errors);
  }

  private query(where: string): string {
    return `select p.id, p.name, p.email, p.tax_id, p.version, r.terms_days,
              (select count(*) from party_contact x where x.party_id = p.id and x.org_id = p.org_id) as contacts,
              (select count(*) from desk_user u where u.party_id = p.id and u.org_id = p.org_id) as logins,
              (select count(*) from desk_user u where u.party_id = p.id and u.org_id = p.org_id and u.status = 'active') as active_logins,
              ${rateSql("p.id", "$2::timestamptz")} as rate_cents, ${ownRateSql("p.id", "$2::timestamptz")} as own_rate
         from party p join party_role r on r.party_id = p.id and r.org_id = p.org_id and r.role = 'customer'
        where p.org_id = $1 and not p.archived and ${where}
        order by lower(p.name)`;
  }
}
