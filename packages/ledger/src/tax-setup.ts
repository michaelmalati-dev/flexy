// Tax authorities and registrations (LED-15, LED-16; documents design, "Tax
// codes"). An authority is a government that taxes, with the authority above
// it. A registration is one entity's registration with one authority, in
// force between its dates. A state's registration covers the counties, cities
// and districts under it, unless the entity holds a registration of their own:
// their tax is filed on the state's return.

import type { Id, IsoDate, LedgerError, TaxEntry, TaxEntryDraft, TaxExemption, TaxRegistration } from "./model";
import type { LedgerSetup } from "./store";

/** How far up an authority's parents are followed. Commands refuse a loop; this only stops a bad row from hanging a read. */
const MAX_DEPTH = 32;

/** An authority's code, then its parent's, and so on up. */
export function authorityLineage(s: Pick<LedgerSetup, "taxAuthority">, code: string): string[] {
  const out: string[] = [];
  for (let c: string | undefined = code; c !== undefined && out.length < MAX_DEPTH && !out.includes(c); c = s.taxAuthority(c)?.parent) out.push(c);
  return out;
}

/** Whether a registration is in force on a date. A withdrawn one, which ends the day before it starts, never is. */
export function inForce(r: Pick<TaxRegistration, "validFrom" | "validTo">, date: IsoDate): boolean {
  return r.validFrom <= date && (r.validTo === undefined || date <= r.validTo);
}

/** Whether a registration is in force on any day of a period. */
export function inForceDuring(r: Pick<TaxRegistration, "validFrom" | "validTo">, from: IsoDate, to: IsoDate): boolean {
  return !withdrawn(r) && r.validFrom <= to && (r.validTo === undefined || r.validTo >= from);
}

/** Whether a registration was withdrawn: it ends before it starts, so it was never in force. */
export function withdrawn(r: Pick<TaxRegistration, "validFrom" | "validTo">): boolean {
  return r.validTo !== undefined && r.validTo < r.validFrom;
}

/**
 * The registration under which an entity charges an authority's tax on a
 * date (LED-15): its own registration with that authority in force on the
 * day, else its registration with the nearest authority above it. Undefined
 * when it holds none: then no code may charge that authority's tax.
 */
export function registrationFor(s: Pick<LedgerSetup, "taxAuthority" | "taxRegistrations">, entityId: Id, authority: string, date: IsoDate): TaxRegistration | undefined {
  const held = s.taxRegistrations(entityId);
  for (const code of authorityLineage(s, authority)) {
    const r = held.find((x) => x.authority === code && inForce(x, date));
    if (r) return r;
  }
  return undefined;
}

/**
 * The authorities a registration files for over a period (LED-16): its own,
 * then, by code, those under it with which the entity holds no registration
 * of their own in force during the period. One held for an authority below
 * takes that authority and those under it to its own return.
 */
export function authoritiesFiledBy(s: Pick<LedgerSetup, "taxAuthorities" | "taxRegistrations">, r: TaxRegistration, from: IsoDate, to: IsoDate): string[] {
  const held = s.taxRegistrations(r.entityId);
  const ownRegistration = (code: string) => held.some((x) => x.authority === code && x.id !== r.id && inForceDuring(x, from, to));
  const all = s.taxAuthorities();
  const below: string[] = [];
  const walk = (parent: string) => {
    for (const a of all) {
      if (a.parent !== parent || a.code === r.authority || below.includes(a.code) || ownRegistration(a.code)) continue;
      below.push(a.code);
      walk(a.code);
    }
  };
  walk(r.authority);
  return [r.authority, ...below.sort()];
}

/**
 * Whether a tax entry must have a registration behind it (LED-15): a charge
 * on a sale, or purchase tax the entity recovers. Self-assessed tax is the
 * buyer's to owe; purchase tax nobody recovers joins the cost and goes on no
 * return; an entry that undoes stored entries passes, as they did.
 */
export function needsRegistration(e: Pick<TaxEntryDraft, "authority" | "reverses" | "direction" | "tax">): boolean {
  if (e.authority === undefined || e.reverses?.length) return false;
  return e.direction === "sales" || (e.direction === "purchase" && e.tax !== 0n);
}

/** Whether an entity holds or held a registration covering an authority, with it or with one above it, on any day: one withdrawn was never held. */
export function heldRegistration(s: Pick<LedgerSetup, "taxAuthority" | "taxRegistrations">, entityId: Id, authority: string): boolean {
  const lineage = authorityLineage(s, authority);
  return s.taxRegistrations(entityId).some((r) => !withdrawn(r) && lineage.includes(r.authority));
}

/**
 * Whether an entry moves tax that stored entries of its document left
 * waiting (LED-15): out of not-yet-due (the opposite sign to what waits), or
 * due on payment (a "due:" base group, the sign of what waits). A payment or a
 * write-off does this for tax charged before; it continues that charge, so it
 * needs no registration of its own, as an entry that undoes one doesn't.
 * `stored` holds the document's stored entries.
 */
export function movesWaitingTax(e: TaxEntryDraft, stored: readonly TaxEntry[]): boolean {
  if (e.documentId === undefined || e.tax === 0n || !(e.notYetDue || e.baseGroup?.startsWith("due:"))) return false;
  const waiting = stored.filter((x) => x.notYetDue && x.documentId === e.documentId && x.entityId === e.entityId && x.authority === e.authority
    && x.componentId === e.componentId && x.taxCode === e.taxCode).reduce((t, x) => t + x.tax, 0n);
  if (waiting === 0n) return false;
  return e.notYetDue ? (e.tax > 0n) !== (waiting > 0n) : (e.tax > 0n) === (waiting > 0n);
}

/**
 * Tax entries for an authority with which the entity has no registration at
 * all, for it or an authority above it (LED-15): a code charges only an
 * authority the entity is registered with, unless it is self-assessed. The
 * documents check that the registration is in force on the tax date, where
 * tax is charged. Here every posting is held to there being one: tax that a
 * later payment makes due may fall after a registration has ended, or after
 * one was withdrawn or cut short once documents had used it, and is let
 * through; tax for an authority the entity never had a registration with
 * isn't. Entries `moves` names move tax a document was charged before, as
 * after its authority moved out from under the one registered, and pass.
 */
export function unregisteredTaxEntries(
  s: Pick<LedgerSetup, "taxAuthority" | "taxRegistrations">, entries: readonly TaxEntryDraft[], moves: ReadonlySet<Id> = new Set(),
): LedgerError[] {
  const errors: LedgerError[] = [];
  entries.forEach((e, i) => {
    if (!needsRegistration(e) || moves.has(e.id)) return;
    const lineage = authorityLineage(s, e.authority!);
    if (s.taxRegistrations(e.entityId).some((r) => lineage.includes(r.authority))) return;
    errors.push({
      code: "TAX_NOT_REGISTERED", field: `taxEntries.${i}`, journal: e.journal, line: e.lineNo,
      message: `The entity isn't registered with ${s.taxAuthority(e.authority!)?.name ?? e.authority}, so it can't charge or recover its tax`,
    });
  });
  return errors;
}

/**
 * Why an entity has no registration covering an authority on a date, when it
 * holds one for other days: the nearest that starts later, else the last that
 * ended before. As when a calendar gains a year before a registration began.
 */
export function registrationGap(s: Pick<LedgerSetup, "taxAuthority" | "taxRegistrations">, entityId: Id, authority: string, date: IsoDate): string | undefined {
  const lineage = authorityLineage(s, authority);
  const held = s.taxRegistrations(entityId).filter((r) => !withdrawn(r) && lineage.includes(r.authority));
  const next = held.filter((r) => r.validFrom > date).map((r) => r.validFrom).sort()[0];
  if (next !== undefined) return `the registration covering it starts on ${next}`;
  const last = held.flatMap((r) => (r.validTo !== undefined && r.validTo < date ? [r.validTo] : [])).sort().pop();
  return last === undefined ? undefined : `the registration covering it ended on ${last}`;
}

/**
 * The party's exemption from an authority's tax in force on a date (DOC-22).
 * A certificate covers its authority and those under it that file on the same
 * registration, as a state's resale certificate covers the state-administered
 * local taxes: walking up from the authority, the first certificate found
 * covers it, unless the entity holds a registration of its own in force with
 * an authority on the way (a home-rule city), whose tax takes its own
 * certificate. Undefined when there is none: the party is taxed like anyone else.
 */
export function exemptionFor(
  s: Pick<LedgerSetup, "taxAuthority" | "taxExemptions" | "taxRegistrations">, partyId: Id, entityId: Id, authority: string, date: IsoDate,
): TaxExemption | undefined {
  const held = s.taxExemptions(partyId).filter((x) => inForce(x, date));
  if (!held.length) return undefined;
  const own = s.taxRegistrations(entityId).filter((r) => inForce(r, date)).map((r) => r.authority);
  for (const code of authorityLineage(s, authority)) {
    const x = held.find((h) => h.authority === code);
    if (x) return x;
    if (own.includes(code)) return undefined;
  }
  return undefined;
}

/** Whether a certificate covers an authority's tax for an entity on a date, as exemptionFor finds it, ignoring its own dates. */
function covers(s: Pick<LedgerSetup, "taxAuthority" | "taxRegistrations">, x: TaxExemption, entityId: Id, authority: string, date: IsoDate): boolean {
  const own = s.taxRegistrations(entityId).filter((r) => inForce(r, date)).map((r) => r.authority);
  for (const code of authorityLineage(s, authority)) {
    if (code === x.authority) return true;
    if (own.includes(code)) return false;
  }
  return false;
}

/**
 * The certificates about to lapse (DOC-22): exemptions whose last day falls
 * within `days` days of `asOf`, counting both, with no exemption of the same
 * party from the same authority in force the day after, of parties not
 * archived. Soonest first.
 */
export function expiringExemptions(s: Pick<LedgerSetup, "taxExemptions" | "party">, asOf: IsoDate, days: number): TaxExemption[] {
  const until = addDays(asOf, days);
  const all = s.taxExemptions();
  return all
    .filter((x) => x.validTo !== undefined && !withdrawn(x) && x.validTo >= asOf && x.validTo <= until && s.party(x.partyId)?.archived !== true
      && !all.some((y) => y.partyId === x.partyId && y.authority === x.authority && inForce(y, addDays(x.validTo!, 1))))
    .sort((a, b) => (a.validTo! < b.validTo! ? -1 : a.validTo! > b.validTo! ? 1 : a.partyId < b.partyId ? -1 : a.partyId > b.partyId ? 1 : 0));
}

function addDays(date: IsoDate, days: number): IsoDate {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Exempt entries that don't hold (DOC-22): an entry exempt from an
 * authority's tax names a certificate that covers that authority for its
 * entity (exemptionFor), of the party on its journal (or, for an entry
 * without one, on a journal of the posting for its entity), for a sale, and
 * charges no tax. The certificate is in force on the tax date; a refund (a
 * credit note takes the treatment of the sale it credits) needs only that it
 * began by then. An entry that names an exemption is such an entry. One that
 * undoes stored entries passes, as they did, whatever has become of the
 * certificate since.
 */
export function exemptionMismatches(
  s: Pick<LedgerSetup, "taxAuthority" | "taxExemption" | "taxRegistrations">, entries: readonly TaxEntryDraft[],
  journals: readonly { entityId: Id; lines: readonly { partyId?: Id | undefined }[] }[],
): LedgerError[] {
  const errors: LedgerError[] = [];
  entries.forEach((e, i) => {
    if (e.reverses?.length || (e.exemptionId === undefined && (e.kind !== "exempt" || e.authority === undefined))) return;
    const x = e.exemptionId === undefined ? undefined : s.taxExemption(e.exemptionId);
    const own = e.journal === undefined ? journals.filter((j) => j.entityId === e.entityId) : journals.slice(e.journal, e.journal + 1);
    const refund = e.base > 0n;
    if (x && e.authority !== undefined && e.kind === "exempt" && e.direction === "sales" && e.tax === 0n
      && own.some((j) => j.lines.some((l) => l.partyId === x.partyId)) && covers(s, x, e.entityId, e.authority, e.taxDate)
      && (inForce(x, e.taxDate) || (refund && !withdrawn(x) && x.validFrom <= e.taxDate))) return;
    errors.push({
      code: "TAX_ENTRY_MISMATCH", field: `taxEntries.${i}`,
      message: "An entry exempt from an authority's tax names a certificate of the sale's party covering that authority, in force on its tax date, and charges no tax",
    });
  });
  return errors;
}
