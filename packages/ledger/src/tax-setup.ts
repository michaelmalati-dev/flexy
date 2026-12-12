// Tax authorities and registrations (LED-15, LED-16; documents design, "Tax
// codes"). An authority is a government that taxes, with the authority above
// it. A registration is one entity's registration with one authority, in
// force between its dates. A state's registration covers the counties, cities
// and districts under it, unless the entity holds a registration of their own:
// their tax is filed on the state's return.

import type { Id, IsoDate, LedgerError, TaxEntry, TaxEntryDraft, TaxRegistration } from "./model";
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
 * The entries of a posting that move tax stored entries of their document
 * left waiting (LED-15): a payment's move takes it out of not-yet-due (the
 * opposite sign to what waits) and makes the same amount due (a "due:" base
 * group, the sign of what waits); a write-off's takes it out and makes none
 * due. Per document, authority, component and code, what leaves is no more
 * than waits, and what falls due is what leaves; otherwise none of that
 * group's entries is a move. A move continues a charge made before, so it
 * needs no registration of its own, as an entry that undoes one doesn't.
 * `stored` holds the documents' stored entries.
 */
export function waitingTaxMoves(entries: readonly TaxEntryDraft[], stored: readonly TaxEntry[]): Set<Id> {
  const keyOf = (e: Pick<TaxEntry, "documentId" | "entityId" | "authority" | "componentId" | "taxCode">) =>
    JSON.stringify([e.documentId, e.entityId, e.authority, e.componentId, e.taxCode]);
  const groups = new Map<string, TaxEntryDraft[]>();
  for (const e of entries) {
    if (e.documentId === undefined || e.reverses?.length || e.tax === 0n) continue;
    groups.set(keyOf(e), [...(groups.get(keyOf(e)) ?? []), e]);
  }
  const out = new Set<Id>();
  for (const [key, group] of groups) {
    const waiting = stored.filter((x) => x.notYetDue && keyOf(x) === key).reduce((t, x) => t + x.tax, 0n);
    if (waiting === 0n) continue;
    const leaving = group.filter((e) => e.notYetDue && (e.tax > 0n) !== (waiting > 0n));
    const falling = group.filter((e) => !e.notYetDue && e.baseGroup?.startsWith("due:") && (e.tax > 0n) === (waiting > 0n));
    const left = -leaving.reduce((t, e) => t + e.tax, 0n);
    const fell = falling.reduce((t, e) => t + e.tax, 0n);
    const abs = (v: bigint) => (v < 0n ? -v : v);
    if (left === 0n || abs(left) > abs(waiting) || (fell !== 0n && fell !== left)) continue;
    for (const e of [...leaving, ...falling]) out.add(e.id);
  }
  return out;
}

/**
 * Tax entries that need a registration and have none in force on their tax
 * date, for their authority or one above it (LED-15): a code charges only an
 * authority the entity is registered with, unless it is self-assessed. The
 * documents check this where tax is charged; the engine checks it again,
 * before and under the commit's locks (with `s` the commit's setup). Entries
 * `moves` names move tax a document was charged before (waitingTaxMoves), as
 * after its registration ended or its authority moved out from under the one
 * registered, and pass; so do entries that undo stored ones.
 */
export function unregisteredTaxEntries(
  s: Pick<LedgerSetup, "taxAuthority" | "taxRegistrations">, entries: readonly TaxEntryDraft[], moves: ReadonlySet<Id> = new Set(),
): LedgerError[] {
  const errors: LedgerError[] = [];
  entries.forEach((e, i) => {
    if (!needsRegistration(e) || moves.has(e.id) || registrationFor(s, e.entityId, e.authority!, e.taxDate) !== undefined) return;
    errors.push({
      code: "TAX_NOT_REGISTERED", field: `taxEntries.${i}`, journal: e.journal, line: e.lineNo,
      message: `The entity isn't registered with ${s.taxAuthority(e.authority!)?.name ?? e.authority} on ${e.taxDate}, so it can't charge or recover its tax`,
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
