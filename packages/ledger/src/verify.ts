// Read-only checks and reports over the stored ledger. The checker reads only
// what was stored, so it proves the invariants independently of the engine.

import { ZERO_HASH } from "./canonical";
import { auditHash } from "./commands";
import { journalHash, reversalMismatches } from "./engine";
import type { AuditEntry, Id, PostedJournal, Settlement } from "./model";
import { convert, sum } from "./money";
import type { BalanceRow, LedgerSetup } from "./store";

export interface LedgerReader {
  allJournals(): readonly PostedJournal[];
  balanceRows(): readonly BalanceRow[];
  dimensionSet(id: string): Readonly<Record<Id, Id>> | undefined;
  /** Every settlement and release. A reader without them skips the open-item checks. */
  allSettlements?(): readonly Settlement[];
}

/**
 * A balancing dimension for the checker: its ID and the date it began
 * balancing (ENT-4). Whole Dimension objects fit too; one that doesn't
 * balance, or has no start date, is skipped, as in the engine.
 */
export interface BalancingDimension {
  id: Id;
  balancing?: boolean | undefined;
  balancingFrom?: string | undefined;
}

export interface ChainVerification {
  ok: boolean;
  journalsChecked: number;
  problems: { entityId: Id; sequenceNo: number; problem: string }[];
}

/**
 * Recomputes every entity's hash chain from the stored journals (LED-2):
 * gapless sequence numbers, each journal linking to the one before, and each
 * stored hash matching its content.
 */
export function verifyChains(journals: readonly PostedJournal[]): ChainVerification {
  const problems: ChainVerification["problems"] = [];
  const byEntity = new Map<Id, PostedJournal[]>();
  for (const j of journals) byEntity.set(j.entityId, [...(byEntity.get(j.entityId) ?? []), j]);
  for (const [entityId, list] of byEntity) {
    list.sort((a, b) => a.sequenceNo - b.sequenceNo);
    let prev = ZERO_HASH;
    list.forEach((j, i) => {
      const at = (problem: string) => problems.push({ entityId, sequenceNo: j.sequenceNo, problem });
      if (j.sequenceNo !== i + 1) at(`sequence gap: expected ${i + 1}`);
      if (j.prevHash !== prev) at("does not link to the previous journal");
      const { hash, ...rest } = j;
      if (journalHash(rest) !== hash) at("content does not match its hash");
      prev = j.hash;
    });
  }
  return { ok: problems.length === 0, journalsChecked: journals.length, problems };
}

/**
 * The nightly checker for the M1 invariants: 1 (balanced), 2 (one entity,
 * layer, date and period per journal), 3 (balancing dimensions), 4 and 5
 * (append-only, gapless, chained), 6 (integers only) and 11 (cache agrees).
 */
export function checkInvariants(
  reader: LedgerReader & Partial<Pick<LedgerSetup, "account">>,
  balancingDimensions: readonly BalancingDimension[] = [],
): string[] {
  const failures: string[] = [];
  const balancing = balancingDimensions.flatMap((d) => (d.balancing !== false && d.balancingFrom ? [{ id: d.id, balancingFrom: d.balancingFrom }] : []));
  const journals = reader.allJournals();
  const byId = new Map(journals.map((j) => [j.id, j]));
  const rescale = (v: bigint, from: number, to: number) => (from === to ? v : convert(v, from, "1", to));

  for (const j of journals) {
    // A reversal mirrors its original (invariant 4, LED-2).
    if (j.reversesJournalId) {
      const original = byId.get(j.reversesJournalId);
      if (!original) failures.push(`journal ${j.id} reverses a journal that doesn't exist`);
      else for (const m of reversalMismatches(original, j)) failures.push(`journal ${j.id} does not mirror the journal it reverses: ${m.problem}`);
    }
    if (sum(j.lines.map((l) => l.functionalAmount)) !== 0n) failures.push(`journal ${j.id} unbalanced in functional`);
    if (sum(j.lines.map((l) => l.reportingAmount)) !== 0n) failures.push(`journal ${j.id} unbalanced in reporting`);
    for (const l of j.lines) {
      for (const v of [l.txAmount, l.functionalAmount, l.reportingAmount]) {
        if (typeof v !== "bigint") failures.push(`journal ${j.id} line ${l.lineNo} has a non-integer amount`);
      }
      // An amount in a currency the line already has equals it (LED-9). Lines
      // with no transaction amount (rounding, currency differences) carry
      // home-currency value alone.
      if (l.txAmount !== 0n && l.txCurrency === j.functionalCurrency && rescale(l.txAmount, l.txScale, l.functionalScale) !== l.functionalAmount) {
        failures.push(`journal ${j.id} line ${l.lineNo} functional amount differs from its transaction amount in ${l.txCurrency}`);
      }
      if (l.txAmount !== 0n && l.txCurrency === j.reportingCurrency && rescale(l.txAmount, l.txScale, l.reportingScale) !== l.reportingAmount) {
        failures.push(`journal ${j.id} line ${l.lineNo} reporting amount differs from its transaction amount in ${l.txCurrency}`);
      }
      if (j.functionalCurrency === j.reportingCurrency && rescale(l.functionalAmount, l.functionalScale, l.reportingScale) !== l.reportingAmount) {
        failures.push(`journal ${j.id} line ${l.lineNo} reporting amount differs from its functional amount in ${j.reportingCurrency}`);
      }
      // A control account line names the open item it moves (invariant 10, CLS-11).
      const control = reader.account?.(l.accountId)?.controlSubledger;
      if (control && (!l.subledgerRecordId || l.subledgerKind !== control)) {
        failures.push(`journal ${j.id} line ${l.lineNo} posts to a ${control} control account without naming its item`);
      }
      // An item in the entity's own currency has no currency difference, so its
      // control lines carry exactly their transaction amount (LED-9).
      if (control && l.txCurrency === j.functionalCurrency && rescale(l.txAmount, l.txScale, l.functionalScale) !== l.functionalAmount) {
        failures.push(`journal ${j.id} line ${l.lineNo} is a control-account line in its functional currency whose functional amount differs from its transaction amount`);
      }
      if (reader.account && !control && l.subledgerRecordId) failures.push(`journal ${j.id} line ${l.lineNo} names an item on a non-control account`);
    }
    // Invariant 3, from the date each dimension began balancing. Migration
    // journals are exempt by name, and so is a reversal: it mirrors a posted
    // journal exactly (checked above), as in the engine.
    const fundExempt = j.type === "migration" || j.type === "reversal";
    if (!fundExempt) {
      for (const { id: dimId, balancingFrom } of balancing) {
        if (j.effectiveDate < balancingFrom) continue;
        const byValue = new Map<Id, bigint>();
        for (const l of j.lines) {
          const v = l.dimensions[dimId];
          if (v !== undefined) byValue.set(v, (byValue.get(v) ?? 0n) + l.functionalAmount);
        }
        if ([...byValue.values()].some((x) => x !== 0n)) failures.push(`journal ${j.id} unbalanced by ${dimId}`);
      }
    }
  }

  // An item at zero in its own currency holds no home-currency value (CLS-11,
  // LED-9). An item's balance is every line naming it less its settlements,
  // in both currencies. While something is open, the two differ by the rates
  // involved: a foreign item carries its own rate, and a part-settled one
  // also carries the differences posted so far. Once nothing is open, every
  // difference has posted to the item, so nothing may be left. A lone
  // reversal of a currency difference, or a line that moves an item at
  // another rate than the item's, breaks this.
  if (reader.allSettlements) {
    const open = new Map<Id, { tx: bigint; functional: bigint }>();
    const move = (id: Id, tx: bigint, functional: bigint) => {
      const b = open.get(id) ?? { tx: 0n, functional: 0n };
      open.set(id, { tx: b.tx + tx, functional: b.functional + functional });
    };
    for (const j of journals) for (const l of j.lines) if (l.subledgerRecordId) move(l.subledgerRecordId, l.txAmount, l.functionalAmount);
    for (const st of reader.allSettlements()) {
      move(st.debitItemId, -st.amount, -st.functionalAmount);
      move(st.creditItemId, st.amount, st.functionalAmount);
    }
    for (const [id, b] of open) {
      if (b.tx === 0n && b.functional !== 0n) failures.push(`item ${id} is at zero in its own currency but still carries ${b.functional} of functional value`);
    }
  }

  const chain = verifyChains(journals);
  for (const p of chain.problems) failures.push(`chain ${p.entityId} #${p.sequenceNo}: ${p.problem}`);

  // Cache equals the sum of lines: every total a row holds, debits and
  // credits apart, and the quantity at the row's own scale (LED-14).
  const expected = new Map<string, bigint[]>();
  const split = (v: bigint) => (v >= 0n ? [v, 0n] : [0n, -v]);
  for (const j of journals) {
    for (const l of j.lines) {
      const key = [j.entityId, j.layerId, l.accountId, l.dimensionSetId, l.txCurrency, l.unit ?? "", l.quantityScale ?? 0, j.periodId].join("|");
      const e = expected.get(key) ?? [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n];
      const add = [...split(l.txAmount), ...split(l.functionalAmount), ...split(l.reportingAmount), l.quantity ?? 0n, 1n];
      expected.set(key, e.map((v, i) => v + add[i]!));
    }
  }
  const rows = reader.balanceRows();
  if (rows.length !== expected.size) failures.push(`cache has ${rows.length} rows, lines imply ${expected.size}`);
  for (const r of rows) {
    const key = [r.entityId, r.layerId, r.accountId, r.dimensionSetId, r.txCurrency, r.unit, r.quantityScale, r.periodId].join("|");
    const e = expected.get(key);
    const got = [r.txDebit, r.txCredit, r.functionalDebit, r.functionalCredit, r.reportingDebit, r.reportingCredit, r.quantity, BigInt(r.lineCount)];
    if (!e || e.some((v, i) => v !== got[i])) failures.push(`cache row ${key} disagrees with the lines`);
  }
  return failures;
}

export interface TrialBalanceRow {
  accountId: Id;
  debit: bigint;
  credit: bigint;
}

export interface TrialBalanceQuery {
  entityIds?: readonly Id[] | undefined;
  layerIds?: readonly Id[] | undefined;
  periodIds?: readonly Id[] | undefined;
  /** Dimension ID → value ID. Only lines carrying every pair are included. */
  dimensions?: Readonly<Record<Id, Id>> | undefined;
  amount?: "functional" | "reporting" | undefined;
}

/** Trial balance by entity, period, layer and dimension, read from the cache (LED-14). */
export function trialBalance(reader: LedgerReader, q: TrialBalanceQuery = {}): TrialBalanceRow[] {
  const net = new Map<Id, bigint>();
  for (const r of reader.balanceRows()) {
    if (q.entityIds && !q.entityIds.includes(r.entityId)) continue;
    if (q.layerIds && !q.layerIds.includes(r.layerId)) continue;
    if (q.periodIds && !q.periodIds.includes(r.periodId)) continue;
    if (q.dimensions) {
      const set = reader.dimensionSet(r.dimensionSetId) ?? {};
      if (Object.entries(q.dimensions).some(([d, v]) => set[d] !== v)) continue;
    }
    const v = q.amount === "reporting" ? r.reportingDebit - r.reportingCredit : r.functionalDebit - r.functionalCredit;
    net.set(r.accountId, (net.get(r.accountId) ?? 0n) + v);
  }
  return [...net.entries()]
    .filter(([, v]) => v !== 0n)
    .map(([accountId, v]) => ({ accountId, debit: v > 0n ? v : 0n, credit: v < 0n ? -v : 0n }));
}

/**
 * Recomputes every audit chain (the organization's and each entity's): gapless
 * numbers, each entry linking to the one before, each hash matching (CTL-6).
 */
export function verifyAuditChains(entries: readonly AuditEntry[]): ChainVerification {
  const problems: ChainVerification["problems"] = [];
  const byScope = new Map<string, AuditEntry[]>();
  for (const a of entries) byScope.set(a.scopeEntityId ?? "", [...(byScope.get(a.scopeEntityId ?? "") ?? []), a]);
  for (const [scope, list] of byScope) {
    list.sort((a, b) => a.sequenceNo - b.sequenceNo);
    let prev = ZERO_HASH;
    list.forEach((a, i) => {
      const at = (problem: string) => problems.push({ entityId: scope || "organization", sequenceNo: a.sequenceNo, problem });
      if (a.sequenceNo !== i + 1) at(`sequence gap: expected ${i + 1}`);
      if (a.prevHash !== prev) at("does not link to the previous entry");
      const { hash, ...rest } = a;
      if (auditHash(rest) !== hash) at("content does not match its hash");
      prev = a.hash;
    });
  }
  return { ok: problems.length === 0, journalsChecked: entries.length, problems };
}

export interface ReopenWindow {
  module: string;
  reopenedAt: string;
  /** Undefined while the period is still open. */
  closedAgainAt?: string | undefined;
  journals: PostedJournal[];
}

/**
 * Everything posted into a period while it was reopened (CLS-2): one window
 * per reopening, from the audit entry that reopened it to the one that
 * closed it again, with the journals recorded in between.
 */
export function postingsWhileReopened(
  journals: readonly PostedJournal[], audit: readonly AuditEntry[], entityId: Id, periodId: Id,
): ReopenWindow[] {
  const status = (v: unknown) => (v as { status?: string } | undefined)?.status;
  const events = audit
    .filter((a) => a.targetType === "periodStatus" && a.targetId.startsWith(`${entityId}/${periodId}/`))
    .sort((a, b) => a.sequenceNo - b.sequenceNo);
  const windows: ReopenWindow[] = [];
  const open = new Map<string, ReopenWindow>();
  for (const e of events) {
    const module = e.targetId.split("/")[2]!;
    if (status(e.oldValue) === "closed" && status(e.newValue) !== "closed") {
      const w: ReopenWindow = { module, reopenedAt: e.recordedAt, journals: [] };
      windows.push(w);
      open.set(module, w);
    } else if (status(e.newValue) === "closed" && open.has(module)) {
      open.get(module)!.closedAgainAt = e.recordedAt;
      open.delete(module);
    }
  }
  for (const w of windows) {
    w.journals = journals.filter((j) =>
      j.entityId === entityId && j.periodId === periodId && (w.module === "gl" || j.module === w.module)
      && j.recordedAt >= w.reopenedAt && (w.closedAgainAt === undefined || j.recordedAt < w.closedAgainAt));
  }
  return windows;
}
