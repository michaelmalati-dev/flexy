// Read-only checks and reports over the stored ledger. The checker reads only
// what was stored, so it proves the invariants independently of the engine.

import { ZERO_HASH } from "./canonical";
import { auditHash } from "./commands";
import { chainedHalves, journalHash, reversalMismatches } from "./engine";
import type { AuditEntry, Id, PostedJournal } from "./model";
import { convert, sum } from "./money";
import type { BalanceRow, LedgerSetup } from "./store";

export interface LedgerReader {
  allJournals(): readonly PostedJournal[];
  balanceRows(): readonly BalanceRow[];
  dimensionSet(id: string): Readonly<Record<Id, Id>> | undefined;
}

/**
 * A balancing dimension for the checker. With balancingFrom, journals dated
 * before it aren't checked (ENT-4); a bare ID is checked on every journal.
 */
export interface BalancingDimension {
  id: Id;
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
  balancingDimensions: readonly (Id | BalancingDimension)[] = [],
): string[] {
  const failures: string[] = [];
  const balancing = balancingDimensions.map((d): BalancingDimension => (typeof d === "string" ? { id: d } : d));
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
    // The engine's rounding line holds rounding only (LED-9): at most half a
    // minor unit for each line converted from another currency, and a little
    // more where a reporting amount was converted from a converted amount.
    for (const l of j.lines) {
      if (l.engineLine !== "rounding") continue;
      const own = j.lines.filter((x) => x.engineLine === undefined && (x.txAmount !== 0n || x.functionalAmount !== 0n));
      const functionalHalves = BigInt(own.filter((x) => x.txCurrency !== j.functionalCurrency).length);
      const reportingHalves = j.reportingCurrency === j.functionalCurrency ? functionalHalves : sum(own
        .filter((x) => x.txCurrency !== j.reportingCurrency)
        .map((x) => (x.reportingRate ? chainedHalves(x.reportingRate.rate, x.functionalScale, x.reportingScale) : 1n)));
      const twice = (v: bigint) => (v < 0n ? -v : v) * 2n;
      if (twice(l.functionalAmount) > functionalHalves || twice(l.reportingAmount) > reportingHalves) {
        failures.push(`journal ${j.id} line ${l.lineNo} is a rounding line larger than rounding can produce`);
      }
    }
    // A reversal of a migration journal mirrors its fund imbalance.
    let root: PostedJournal | undefined = j;
    for (let hops = 0; root?.type === "reversal" && root.reversesJournalId && hops < 64; hops++) root = byId.get(root.reversesJournalId);
    const fundExempt = root?.type === "migration";
    // A reversal follows the rule in force on its original's date, as in the engine.
    const fundRuleDate = root?.effectiveDate ?? j.effectiveDate;
    if (!fundExempt) {
      for (const { id: dimId, balancingFrom } of balancing) {
        if (balancingFrom !== undefined && fundRuleDate < balancingFrom) continue;
        const byValue = new Map<Id, bigint>();
        for (const l of j.lines) {
          const v = l.dimensions[dimId];
          if (v !== undefined) byValue.set(v, (byValue.get(v) ?? 0n) + l.functionalAmount);
        }
        if ([...byValue.values()].some((x) => x !== 0n)) failures.push(`journal ${j.id} unbalanced by ${dimId}`);
      }
    }
  }

  const chain = verifyChains(journals);
  for (const p of chain.problems) failures.push(`chain ${p.entityId} #${p.sequenceNo}: ${p.problem}`);

  // Cache equals the sum of lines.
  const expected = new Map<string, bigint[]>();
  for (const j of journals) {
    for (const l of j.lines) {
      const key = [j.entityId, j.layerId, l.accountId, l.dimensionSetId, l.txCurrency, l.unit ?? "", j.periodId].join("|");
      const e = expected.get(key) ?? [0n, 0n, 0n, 0n, 0n];
      expected.set(key, [e[0]! + l.txAmount, e[1]! + l.functionalAmount, e[2]! + l.reportingAmount, e[3]! + (l.quantity ?? 0n), e[4]! + 1n]);
    }
  }
  const rows = reader.balanceRows();
  if (rows.length !== expected.size) failures.push(`cache has ${rows.length} rows, lines imply ${expected.size}`);
  for (const r of rows) {
    const key = [r.entityId, r.layerId, r.accountId, r.dimensionSetId, r.txCurrency, r.unit, r.periodId].join("|");
    const e = expected.get(key);
    const got = [r.txDebit - r.txCredit, r.functionalDebit - r.functionalCredit, r.reportingDebit - r.reportingCredit, r.quantity, BigInt(r.lineCount)];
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
