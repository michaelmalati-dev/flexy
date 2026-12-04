// Contact people and addresses on a party (DOC-25): named contacts with
// roles, one billing address, any number of shipping addresses with one
// default, and who receives each kind of document by default (DOC-16).
// They change only through party.create and party.update, so every change
// names its actor and leaves an audit entry with the old and new values
// (CTL-6). Nothing here is a tax rule: the ship-to address is stored so it
// can drive destination sales-tax sourcing once tax jurisdictions exist.

import type { Id } from "./model";
import { disallowedCharacter } from "./text";

export const CONTACT_ROLES = ["primary", "billing", "purchasing", "sales", "shipping", "accounting"] as const;
export type ContactRole = (typeof CONTACT_ROLES)[number];

/** A named person at a party. */
export interface PartyContact {
  id: Id;
  name: string;
  email?: string | undefined;
  phone?: string | undefined;
  roles: readonly ContactRole[];
}

/** An address as it is written on a document. */
export interface PostalAddress {
  /** One to four street lines. */
  lines: readonly string[];
  city?: string | undefined;
  /** State, province or county, as the country writes it. */
  region?: string | undefined;
  postalCode?: string | undefined;
  /** ISO 3166-1 alpha-2, such as US or GB. */
  country: string;
}

/** One of a party's addresses. A party has at most one billing address and one default shipping address. */
export interface PartyAddress extends PostalAddress {
  id: Id;
  kind: "billing" | "shipping";
  /** A short name to choose it by, such as "Houston dock". */
  label?: string | undefined;
  /** The shipping address new documents start from. The billing address is always the default. */
  isDefault?: boolean | undefined;
}

/** What a party can be sent. Statements and remittance advices are sent, though they aren't document kinds. */
export const RECIPIENT_DOCUMENT_TYPES = ["invoice", "credit_note", "quote", "purchase_order", "statement", "remittance_advice"] as const;
export type RecipientDocumentType = (typeof RECIPIENT_DOCUMENT_TYPES)[number];

/** Contact IDs per document type, in the order they are addressed. */
export type DefaultRecipients = Readonly<Partial<Record<RecipientDocumentType, readonly Id[]>>>;

/**
 * Contact and address IDs are UUIDs, kept in lower case, in the memory store
 * as in Postgres. Two IDs that differ only in letter case are the same ID.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function rowId(x: unknown): Id | undefined {
  const id = typeof x === "string" ? x.toLowerCase() : "";
  return UUID.test(id) ? id : undefined;
}

export type PartyDetailErrorCode =
  | "CONTACT_INVALID" | "EMAIL_INVALID" | "PHONE_INVALID" | "ADDRESS_INVALID" | "COUNTRY_UNKNOWN"
  | "RECIPIENT_UNKNOWN" | "RECIPIENT_NO_EMAIL" | "RECIPIENT_INVALID";

export interface PartyDetailError {
  code: PartyDetailErrorCode;
  message: string;
  field: string;
}

export interface PartyDetails {
  contacts: PartyContact[];
  addresses: PartyAddress[];
  defaultRecipients: DefaultRecipients;
}

/** ISO 3166-1 alpha-2 country codes. */
const COUNTRIES = new Set((
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ "
  + "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR "
  + "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP "
  + "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ "
  + "NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW "
  + "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ "
  + "UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
).split(" "));

export function isCountryCode(code: string): boolean {
  return COUNTRIES.has(code);
}

/** One @, something before it, and a dotted domain after it. Delivery proves the rest. */
export function isEmail(text: string): boolean {
  return text.length <= 254 && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(text);
}

/** Digits with the usual punctuation and an optional extension; at least five digits. */
export function isPhone(text: string): boolean {
  return text.length <= 40 && /^\+?[\d\s().-]+(\s?(x|ext\.?)\s?\d+)?$/i.test(text) && (text.match(/\d/g)?.length ?? 0) >= 5;
}

const MAX_TEXT = 200;
const MAX_ROWS = 200;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
/**
 * A trimmed string, undefined when absent or blank, or null when it isn't text, is too long, or holds a
 * control character or anything else new text may not hold (#99: an unpaired surrogate, a noncharacter).
 */
function text(x: unknown): string | undefined | null {
  if (x === undefined || x === null) return undefined;
  // eslint-disable-next-line no-control-regex
  if (typeof x !== "string" || x.length > MAX_TEXT || /[\u0000-\u001f\u007f]/.test(x) || disallowedCharacter(x)) return null;
  return x.trim() || undefined;
}

type Fail = (code: PartyDetailErrorCode, message: string, field: string) => void;

/**
 * Checks an address as written and returns it tidied: trimmed, with the
 * country in capitals. `field` prefixes each error's field, such as "shipTo".
 */
export function checkPostalAddress(input: unknown, field: string): { address?: PostalAddress; errors: PartyDetailError[] } {
  const errors: PartyDetailError[] = [];
  const address = postal(input, field, (code, message, f) => errors.push({ code, message, field: f }));
  return errors.length || !address ? { errors } : { address, errors };
}

function postal(input: unknown, field: string, fail: Fail): PostalAddress | undefined {
  if (!isRecord(input)) { fail("ADDRESS_INVALID", "An address has street lines and a country", field); return undefined; }
  const rawLines: unknown[] = Array.isArray(input.lines) ? input.lines : [];
  const lines = rawLines.map((l) => text(l));
  if (!Array.isArray(input.lines) || lines.length < 1 || lines.length > 4 || lines.some((l) => l === undefined)) {
    fail("ADDRESS_INVALID", "An address has one to four street lines, none of them blank", `${field}.lines`);
  } else if (lines.some((l) => l === null)) {
    fail("ADDRESS_INVALID", `A street line is plain text on one line, up to ${MAX_TEXT} characters`, `${field}.lines`);
  }
  const out: { -readonly [K in keyof PostalAddress]: PostalAddress[K] } = { lines: lines.map((l) => l ?? ""), country: "" };
  for (const k of ["city", "region", "postalCode"] as const) {
    const v = text(input[k]);
    if (v === null) fail("ADDRESS_INVALID", `The ${k === "postalCode" ? "postal code" : k} is text, up to ${MAX_TEXT} characters`, `${field}.${k}`);
    else out[k] = v;
  }
  const country = typeof input.country === "string" ? input.country.trim().toUpperCase() : "";
  if (!isCountryCode(country)) fail("COUNTRY_UNKNOWN", "The country is a two-letter ISO code, such as US or GB", `${field}.country`);
  out.country = country;
  return out;
}

/**
 * Checks a party's contacts, addresses and default recipients together and
 * returns them tidied. The first shipping address is the default when none is
 * marked.
 */
export function checkPartyDetails(
  input: { contacts?: unknown; addresses?: unknown; defaultRecipients?: unknown },
): { details: PartyDetails; errors: PartyDetailError[] } {
  const errors: PartyDetailError[] = [];
  const fail: Fail = (code, message, field) => errors.push({ code, message, field });

  const contacts: PartyContact[] = [];
  // Left out means none; null is refused, so a list is never cleared by accident.
  const rawContacts = input.contacts === undefined ? [] : input.contacts;
  const contactsListed = Array.isArray(rawContacts) && rawContacts.length <= MAX_ROWS;
  if (!contactsListed) fail("CONTACT_INVALID", `Contacts are a list of up to ${MAX_ROWS} people`, "contacts");
  else {
    const ids = new Set<string>();
    rawContacts.forEach((raw: unknown, i) => {
      const at = `contacts[${i}]`;
      if (!isRecord(raw)) { fail("CONTACT_INVALID", "A contact has an ID, a name and roles", at); return; }
      const id = rowId(raw.id);
      if (!id) fail("CONTACT_INVALID", "A contact's ID is a UUID", `${at}.id`);
      else if (ids.has(id)) fail("CONTACT_INVALID", "Each contact needs its own ID", `${at}.id`);
      if (id) ids.add(id);
      const name = text(raw.name);
      if (!name) fail("CONTACT_INVALID", `A contact needs a name: plain text, up to ${MAX_TEXT} characters`, `${at}.name`);
      const email = text(raw.email);
      if (email === null || (email !== undefined && !isEmail(email))) fail("EMAIL_INVALID", "That doesn't look like an email address", `${at}.email`);
      const phone = text(raw.phone);
      if (phone === null || (phone !== undefined && !isPhone(phone))) fail("PHONE_INVALID", "A phone number is digits, such as +1 918 555 0100", `${at}.phone`);
      const roles: unknown[] = Array.isArray(raw.roles) ? raw.roles : [];
      if (!Array.isArray(raw.roles) || roles.some((r) => !CONTACT_ROLES.includes(r as ContactRole))) {
        fail("CONTACT_INVALID", `A contact's roles are any of: ${CONTACT_ROLES.join(", ")}`, `${at}.roles`);
      } else if (new Set(roles).size !== roles.length) fail("CONTACT_INVALID", "A role is listed twice", `${at}.roles`);
      contacts.push({ id: id ?? "", name: name ?? "", email: email ?? undefined, phone: phone ?? undefined, roles: roles as ContactRole[] });
    });
  }

  const addresses: PartyAddress[] = [];
  const rawAddresses = input.addresses === undefined ? [] : input.addresses;
  if (!Array.isArray(rawAddresses) || rawAddresses.length > MAX_ROWS) fail("ADDRESS_INVALID", `Addresses are a list of up to ${MAX_ROWS}`, "addresses");
  else {
    const ids = new Set<string>();
    let billing = 0, defaults = 0;
    rawAddresses.forEach((raw: unknown, i) => {
      const at = `addresses[${i}]`;
      const p = postal(raw, at, fail);
      if (!p || !isRecord(raw)) return;
      const id = rowId(raw.id);
      if (!id) fail("ADDRESS_INVALID", "An address's ID is a UUID", `${at}.id`);
      else if (ids.has(id)) fail("ADDRESS_INVALID", "Each address needs its own ID", `${at}.id`);
      if (id) ids.add(id);
      const kind = raw.kind === "billing" || raw.kind === "shipping" ? raw.kind : undefined;
      if (!kind) fail("ADDRESS_INVALID", "An address is a billing or a shipping address", `${at}.kind`);
      const label = text(raw.label);
      if (label === null) fail("ADDRESS_INVALID", `A label is text, up to ${MAX_TEXT} characters`, `${at}.label`);
      if (raw.isDefault !== undefined && typeof raw.isDefault !== "boolean") fail("ADDRESS_INVALID", "The default mark is true or false", `${at}.isDefault`);
      if (kind === "billing" && ++billing > 1) fail("ADDRESS_INVALID", "A party has one billing address", `${at}.kind`);
      if (kind === "shipping" && raw.isDefault === true && ++defaults > 1) fail("ADDRESS_INVALID", "Only one shipping address is the default", `${at}.isDefault`);
      addresses.push({ id: id ?? "", kind: kind ?? "shipping", label: label ?? undefined, ...p, isDefault: kind === "billing" ? true : raw.isDefault === true });
    });
    const firstShipping = addresses.find((a) => a.kind === "shipping");
    if (defaults === 0 && firstShipping) firstShipping.isDefault = true;
  }

  const defaultRecipients: Partial<Record<RecipientDocumentType, readonly Id[]>> = {};
  const rawRecipients = input.defaultRecipients === undefined ? {} : input.defaultRecipients;
  if (!isRecord(rawRecipients)) fail("RECIPIENT_INVALID", "Default recipients are contacts listed by document type", "defaultRecipients");
  else {
    for (const [type, list] of Object.entries(rawRecipients)) {
      const at = `defaultRecipients.${type}`;
      if (!RECIPIENT_DOCUMENT_TYPES.includes(type as RecipientDocumentType)) {
        fail("RECIPIENT_INVALID", `Recipients are set for: ${RECIPIENT_DOCUMENT_TYPES.join(", ").replaceAll("_", " ")}`, at);
        continue;
      }
      if (list === undefined) continue;
      const idsIn: unknown[] = Array.isArray(list) ? list : [];
      if (!Array.isArray(list) || idsIn.some((x) => typeof x !== "string")) { fail("RECIPIENT_INVALID", "Recipients are a list of contact IDs", at); continue; }
      const wanted = (idsIn as string[]).map((x) => x.toLowerCase());
      if (new Set(wanted).size !== wanted.length) fail("RECIPIENT_INVALID", "A recipient is listed twice", at);
      for (const id of wanted) {
        const contact = contacts.find((c) => c.id === id);
        // With no readable contact list, the list's own error says enough.
        if (!contactsListed) continue;
        if (!contact) fail("RECIPIENT_UNKNOWN", "A default recipient must be one of this party's contacts", at);
        else if (!contact.email) fail("RECIPIENT_NO_EMAIL", `${contact.name} has no email address to send to`, at);
      }
      // A type with nobody listed is the same as a type left out.
      if (wanted.length) defaultRecipients[type as RecipientDocumentType] = wanted;
    }
  }
  return { details: { contacts, addresses, defaultRecipients }, errors };
}

/** The contacts a document type goes to by default, in order. Empty when none are set. */
export function recipientsFor(
  party: { contacts?: readonly PartyContact[] | undefined; defaultRecipients?: DefaultRecipients | undefined }, type: RecipientDocumentType,
): PartyContact[] {
  const ids = party.defaultRecipients?.[type] ?? [];
  return ids.flatMap((id) => party.contacts?.find((c) => c.id === id) ?? []);
}

/** The party's billing address, if it has one. */
export function billingAddressOf(party: { addresses?: readonly PartyAddress[] | undefined }): PartyAddress | undefined {
  return party.addresses?.find((a) => a.kind === "billing");
}

/** The shipping address new documents start from, if the party has one. */
export function defaultShippingAddressOf(party: { addresses?: readonly PartyAddress[] | undefined }): PartyAddress | undefined {
  return party.addresses?.find((a) => a.kind === "shipping" && a.isDefault);
}

/** Just the address, without the party's ID, kind, label and default mark: what a document copies. */
export function postalOf(a: PostalAddress): PostalAddress {
  return { lines: [...a.lines], city: a.city, region: a.region, postalCode: a.postalCode, country: a.country };
}
