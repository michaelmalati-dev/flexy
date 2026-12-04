// Tax authorities and registrations (LED-15, LED-16; documents design, "Tax
// codes"). An authority is a government that taxes, with the authority above
// it. A registration is one entity's registration with one authority, in
// force between its dates. A state's registration covers the counties, cities
// and districts under it, unless the entity holds a registration of their own:
// their tax is filed on the state's return.

import type { Id, IsoDate, LedgerError, TaxEntryDraft, TaxExemption, TaxRegistration } from "./model";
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
 * Tax entries for an authority with which the entity has no registration at
 * all, for it or an authority above it (LED-15): a code charges only an
 * authority the entity is registered with, unless it is self-assessed. The
 * documents check that the registration is in force on the tax date, where
 * tax is charged. Here every posting is held to there being one: tax that a
 * later payment makes due may fall after a registration has ended, or after
 * one was withdrawn or cut short once documents had used it, and is let
 * through; tax for an authority the entity never had a registration with
 * isn't. An entry that undoes stored entries passes, as they did.
 */
export function unregisteredTaxEntries(s: Pick<LedgerSetup, "taxAuthority" | "taxRegistrations">, entries: readonly TaxEntryDraft[]): LedgerError[] {
  const errors: LedgerError[] = [];
  entries.forEach((e, i) => {
    if (e.authority === undefined || e.reverses?.length || e.direction === "self_assessed_output" || e.direction === "self_assessed_input") return;
    const lineage = authorityLineage(s, e.authority);
    if (s.taxRegistrations(e.entityId).some((r) => lineage.includes(r.authority))) return;
    errors.push({
      code: "TAX_NOT_REGISTERED", field: `taxEntries.${i}`, journal: e.journal, line: e.lineNo,
      message: `The entity isn't registered with ${s.taxAuthority(e.authority)?.name ?? e.authority}, so it can't charge or recover its tax`,
    });
  });
  return errors;
}

/**
 * The party's exemption from an authority's tax in force on a date (DOC-22).
 * Only that authority's: a certificate for a state doesn't reach the cities
 * under it, which take exemptions of their own. Undefined when there is none,
 * and then the party is taxed like anyone else.
 */
export function exemptionFor(s: Pick<LedgerSetup, "taxExemptions">, partyId: Id, authority: string, date: IsoDate): TaxExemption | undefined {
  return s.taxExemptions(partyId).find((x) => x.authority === authority && inForce(x, date));
}

/**
 * The certificates about to lapse (DOC-22): exemptions whose last day falls
 * within `days` days of `asOf`, counting both, with no exemption of the same
 * party from the same authority in force the day after. Soonest first.
 */
export function expiringExemptions(s: Pick<LedgerSetup, "taxExemptions">, asOf: IsoDate, days: number): TaxExemption[] {
  const until = addDays(asOf, days);
  const all = s.taxExemptions();
  return all
    .filter((x) => x.validTo !== undefined && !withdrawn(x) && x.validTo >= asOf && x.validTo <= until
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
 * authority's tax names the party's exemption from that authority, in force
 * on its tax date, for a sale, and charges no tax; and an entry that names an
 * exemption is such an entry. One that undoes stored entries passes, as they
 * did, whatever has become of the certificate since.
 */
export function exemptionMismatches(s: Pick<LedgerSetup, "taxExemption">, entries: readonly TaxEntryDraft[]): LedgerError[] {
  const errors: LedgerError[] = [];
  entries.forEach((e, i) => {
    if (e.reverses?.length || (e.exemptionId === undefined && (e.kind !== "exempt" || e.authority === undefined))) return;
    const x = e.exemptionId === undefined ? undefined : s.taxExemption(e.exemptionId);
    if (x && x.authority === e.authority && e.kind === "exempt" && e.direction === "sales" && e.tax === 0n && inForce(x, e.taxDate)) return;
    errors.push({
      code: "TAX_ENTRY_MISMATCH", field: `taxEntries.${i}`,
      message: "An entry exempt from an authority's tax names the party's exemption from that authority, in force on its tax date, and charges no tax",
    });
  });
  return errors;
}
