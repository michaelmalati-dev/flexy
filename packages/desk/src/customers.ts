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
  hourlyRate: { cents: Number(r.rate_cents), isDefault: !r.own_rate },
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
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly ledger?: LedgerLink, private readonly now: () => Date = () => new Date()) {}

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
      return rows.map(summary);
    });
  }

  async get(id: string, by: Actor): Promise<CustomerDetail> {
    this.requireTeam(by);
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
      return {
        ...summary(rows[0]), version: rows[0].version as number, rate, taxId: (rows[0].tax_id as string | null) ?? null,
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
