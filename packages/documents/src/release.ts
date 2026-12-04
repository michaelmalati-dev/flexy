// One path for every flow that undoes settlements: a release, and the void of
// a settled document (#36 M7). Each release is a second record with the
// amounts negated, and what the settlement posted (a currency difference,
// tax made due) is reversed with it.

import {
  type DraftJournal, type Id, type IsoDate, type LedgerSetup, type PeriodStatus, type Principal, type Settlement, type SettlementDraft, type TaxEntryDraft,
} from "@flexy/ledger";
import { derivedUuid } from "./ids";
import type { DocumentStore } from "./store";
import { undoSettlementPostings } from "./tax-due";

/** The settlements of an item that no release has undone. */
export function activeSettlements(all: readonly Settlement[]): Settlement[] {
  const released = new Set(all.flatMap((x) => (x.releasesSettlementId ? [x.releasesSettlementId] : [])));
  return all.filter((x) => !x.releasesSettlementId && !released.has(x.id));
}

/** The record that releases a settlement: the same pair with the amounts negated. */
export function releaseDraft(st: Settlement, date: IsoDate): SettlementDraft {
  return {
    id: derivedUuid(`release:${st.id}`), entityId: st.entityId, type: st.type, debitItemId: st.debitItemId, creditItemId: st.creditItemId,
    amount: -st.amount, functionalAmount: -st.functionalAmount, date: date > st.date ? date : st.date, releasesSettlementId: st.id,
  };
}

/**
 * Everything releasing `settlements` posts and records: each release, and the
 * reversal of its currency difference and tax. `date` is the day they
 * release, never before a settlement's own date; as a function, it gives
 * each settlement its own day.
 */
export async function releaseAll(
  store: DocumentStore, settlements: readonly Settlement[], date: IsoDate | ((st: Settlement) => IsoDate),
  journals: DraftJournal[], taxEntries: TaxEntryDraft[],
): Promise<SettlementDraft[]> {
  const out: SettlementDraft[] = [];
  for (const st of settlements) {
    const on = typeof date === "function" ? date(st) : date;
    await undoSettlementPostings(store, st, on, journals, taxEntries);
    out.push(releaseDraft(st, on));
  }
  return out;
}

/**
 * The first day, on or after `date`, that `principal` can post to in the
 * entity's base layer, with both the general ledger and `module` open:
 * `date` itself when its period is open. "A date in a closed period moves to
 * the first open day" (documents design, settlements). Soft-closed counts as
 * open only for a person holding the soft-close role, as in the engine.
 * Undefined when no period from `date` on is open.
 */
export function firstOpenDay(s: LedgerSetup, entityId: Id, date: IsoDate, module: string, principal: Principal): IsoDate | undefined {
  const entity = s.entity(entityId);
  if (!entity) return undefined;
  const layerId = s.baseLayerId();
  const status = (periodId: Id, m: string): PeriodStatus | undefined => (m === "gl"
    ? s.periodStatus(entityId, periodId, "gl", layerId)
    : s.periodStatuses(entityId, periodId, layerId).find((x) => x.module === m)?.status);
  const blocked = (st: PeriodStatus | undefined) => st === "closed" || st === "not_yet_open"
    || (st === "soft_closed" && (principal.kind === "ai_agent" || !principal.roles.includes("soft_close")));
  const periods = s.periods(entity.calendarId).filter((p) => p.kind === "normal" && p.end >= date).sort((a, b) => (a.start < b.start ? -1 : 1));
  for (const p of periods) {
    if (![...new Set([module, "gl"])].some((m) => blocked(status(p.id, m)))) return p.start > date ? p.start : date;
  }
  return undefined;
}
