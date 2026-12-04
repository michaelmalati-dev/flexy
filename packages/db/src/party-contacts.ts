// A party's contact people, addresses and default recipients on Postgres
// (DOC-25; migration 0027). Like its roles, they are replaced together inside
// the command's commit, on the commit's own connection.

import type { ContactRole, DefaultRecipients, Party, PartyAddress, PartyContact, RecipientDocumentType } from "@flexy/ledger";
import type { SqlClient } from "./pg-store";

type Row = Record<string, unknown>;
const str = (v: unknown): string => String(v);
const opt = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));

export interface PartyDetailRows {
  contacts: Map<string, PartyContact[]>;
  addresses: Map<string, PartyAddress[]>;
  defaultRecipients: Map<string, DefaultRecipients>;
}

/** Every party's contacts, addresses and default recipients, keyed by party, in the order they were saved. */
export async function loadPartyDetails(q: (sql: string) => Promise<Row[]>): Promise<PartyDetailRows> {
  const contacts = new Map<string, PartyContact[]>();
  for (const r of await q("select party_id, id, name, email, phone, roles from party_contact where org_id = $1 order by party_id, position")) {
    const list = contacts.get(str(r.party_id)) ?? [];
    list.push({ id: str(r.id), name: str(r.name), email: opt(r.email), phone: opt(r.phone), roles: r.roles as ContactRole[] });
    contacts.set(str(r.party_id), list);
  }
  const addresses = new Map<string, PartyAddress[]>();
  for (const r of await q(`select party_id, id, kind, label, lines, city, region, postal_code, country, is_default
                             from party_address where org_id = $1 order by party_id, position`)) {
    const list = addresses.get(str(r.party_id)) ?? [];
    list.push({
      id: str(r.id), kind: r.kind as PartyAddress["kind"], label: opt(r.label), lines: r.lines as string[], city: opt(r.city),
      region: opt(r.region), postalCode: opt(r.postal_code), country: str(r.country), isDefault: r.is_default === true,
    });
    addresses.set(str(r.party_id), list);
  }
  const defaultRecipients = new Map<string, Partial<Record<RecipientDocumentType, string[]>>>();
  for (const r of await q("select party_id, document_type, contact_id from party_default_recipient where org_id = $1 order by party_id, document_type, position")) {
    const byType = defaultRecipients.get(str(r.party_id)) ?? {};
    (byType[r.document_type as RecipientDocumentType] ??= []).push(str(r.contact_id));
    defaultRecipients.set(str(r.party_id), byType);
  }
  return { contacts, addresses, defaultRecipients };
}

/**
 * Replaces a party's contacts, addresses and default recipients with the ones given.
 * Every statement names the organization itself, so it holds without row-level security.
 */
export async function savePartyDetails(c: SqlClient, orgId: string, p: Party): Promise<void> {
  await c.query("delete from party_default_recipient where party_id = $1 and org_id = $2", [p.id, orgId]);
  await c.query("delete from party_contact where party_id = $1 and org_id = $2", [p.id, orgId]);
  await c.query("delete from party_address where party_id = $1 and org_id = $2", [p.id, orgId]);
  for (const [i, x] of (p.contacts ?? []).entries()) {
    await c.query(
      "insert into party_contact (party_id, id, org_id, position, name, email, phone, roles) values ($1, $2, $3, $4, $5, $6, $7, $8::text[])",
      [p.id, x.id, orgId, i, x.name, x.email ?? null, x.phone ?? null, [...x.roles]]);
  }
  for (const [i, a] of (p.addresses ?? []).entries()) {
    await c.query(
      `insert into party_address (party_id, id, org_id, position, kind, label, lines, city, region, postal_code, country, is_default)
       values ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, $11, $12)`,
      [p.id, a.id, orgId, i, a.kind, a.label ?? null, [...a.lines], a.city ?? null, a.region ?? null, a.postalCode ?? null, a.country, a.isDefault === true]);
  }
  for (const [type, ids] of Object.entries(p.defaultRecipients ?? {})) {
    for (const [i, contactId] of (ids ?? []).entries()) {
      await c.query(
        "insert into party_default_recipient (party_id, document_type, contact_id, org_id, position) values ($1, $2, $3, $4, $5)",
        [p.id, type, contactId, orgId, i]);
    }
  }
}
