// Customers for the team's Customers screens: the companies behind the client
// logins, with their contacts and addresses. Read-only here. A customer is a
// party in the ledger's party tables; creating or changing one goes through the
// ledger's party commands, never through this module.

import { appTransaction, type SqlPool } from "@flexy/db";
import { DeskAuthError } from "./auth";
import { can, type Actor } from "./permissions";

export interface CustomerSummary {
  id: string;
  name: string;
  email: string | null;
  termsDays: number;
  contacts: number;
  logins: number;
  activeLogins: number;
}

export interface CustomerDetail extends CustomerSummary {
  taxId: string | null;
  contactList: { id: string; name: string; email: string | null; phone: string | null; roles: string[] }[];
  addresses: { id: string; kind: "billing" | "shipping"; label: string | null; lines: string[]; city: string | null; region: string | null; postalCode: string | null; country: string; isDefault: boolean }[];
}

type Row = Record<string, unknown>;

const summary = (r: Row): CustomerSummary => ({
  id: r.id as string, name: r.name as string, email: (r.email as string | null) ?? null, termsDays: r.terms_days as number,
  contacts: Number(r.contacts), logins: Number(r.logins), activeLogins: Number(r.active_logins),
});

export class DeskCustomers {
  constructor(private readonly pool: SqlPool, private readonly orgId: string) {}

  private requireTeam(by: Actor): void {
    // The team's CRM screens. A client login never sees the customer list.
    if (by.kind !== "staff" || !can(by, "plan:view")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't see customers.");
  }

  async list(by: Actor): Promise<CustomerSummary[]> {
    this.requireTeam(by);
    return appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query(this.query("true"), [this.orgId]);
      return rows.map(summary);
    }, { readOnly: true });
  }

  async get(id: string, by: Actor): Promise<CustomerDetail> {
    this.requireTeam(by);
    return appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query(this.query("p.id = $2"), [this.orgId, id]);
      if (!rows[0]) throw new DeskAuthError("NOT_FOUND", "No such customer.");
      const contacts = await c.query(
        "select id, name, email, phone, roles from party_contact where party_id = $1 and org_id = $2 order by position", [id, this.orgId]);
      const addresses = await c.query(
        "select id, kind, label, lines, city, region, postal_code, country, is_default from party_address where party_id = $1 and org_id = $2 order by position", [id, this.orgId]);
      return {
        ...summary(rows[0]), taxId: (rows[0].tax_id as string | null) ?? null,
        contactList: contacts.rows.map((r) => ({ id: r.id as string, name: r.name as string, email: (r.email as string | null) ?? null, phone: (r.phone as string | null) ?? null, roles: r.roles as string[] })),
        addresses: addresses.rows.map((r) => ({
          id: r.id as string, kind: r.kind as "billing" | "shipping", label: (r.label as string | null) ?? null, lines: r.lines as string[],
          city: (r.city as string | null) ?? null, region: (r.region as string | null) ?? null, postalCode: (r.postal_code as string | null) ?? null,
          country: r.country as string, isDefault: r.is_default as boolean,
        })),
      };
    }, { readOnly: true });
  }

  private query(where: string): string {
    return `select p.id, p.name, p.email, p.tax_id, r.terms_days,
              (select count(*) from party_contact x where x.party_id = p.id and x.org_id = p.org_id) as contacts,
              (select count(*) from desk_user u where u.party_id = p.id and u.org_id = p.org_id) as logins,
              (select count(*) from desk_user u where u.party_id = p.id and u.org_id = p.org_id and u.status = 'active') as active_logins
         from party p join party_role r on r.party_id = p.id and r.org_id = p.org_id and r.role = 'customer'
        where p.org_id = $1 and not p.archived and ${where}
        order by lower(p.name)`;
  }
}
