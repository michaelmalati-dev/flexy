// Read-only checks and reports over the stored ledger. The checker reads only
// what was stored, so it proves the invariants independently of the engine.

import { ZERO_HASH } from "./canonical";
import { auditHash } from "./commands";
import { journalHash, reversalMismatches } from "./engine";
import type { AuditEntry, Id, PostedJournal, Settlement } from "./model";
import { convert, sum } from "./money";
import { dimensionSetId } from "./setup";
import type { AuditChainHead, BalanceRow, ChainHead, EntityChainHead, LedgerSetup } from "./store";

export interface LedgerReader {
  allJournals(): readonly PostedJournal[];
  /** Every entity chain's stored head, read in the same snapshot as the journals (LED-2). */
  chainHeads(): readonly EntityChainHead[];
  balanceRows(): readonly BalanceRow[];
  dimensionSet(id: string): Readonly<Record<Id, Id>> | undefined;
  /**
   * Every stored dimension set with its stored members, by set ID (#116). A
   * reader without them skips the check of the sets themselves; each line's
   * own dimensions are still checked against its set ID.
   */
  allDimensionSets?(): ReadonlyMap<string, Readonly<Record<Id, Id>>>;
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

/** Adds a row to its group. Appending in place keeps grouping linear: copying the group for each row made it quadratic. */
function appendTo<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}

interface ChainRow {
  id: Id;
  sequenceNo: number;
  prevHash: string;
  hash: string;
}

/**
 * Checks one chain's rows against each other and against the chain's stored
 * head (LED-2). The rows alone can't show a deleted tail, a deleted chain or
 * a chain whose every hash was recomputed after an edit; the head can. A
 * chain with no rows has its head at 0 with 64 zeros, or no head at all.
 */
function checkChain<T extends ChainRow>(
  rows: T[], head: ChainHead | undefined, hashOf: (row: T) => string, noun: "journal" | "entry",
  at: (sequenceNo: number, problem: string) => void,
): void {
  rows.sort((a, b) => a.sequenceNo - b.sequenceNo || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let expected = 1;
  let prev = ZERO_HASH;
  let last: T | undefined;
  for (const r of rows) {
    // A second row with a number already seen isn't part of the chain: the
    // rows after it are checked against the first.
    const repeat = last !== undefined && r.sequenceNo === last.sequenceNo;
    if (repeat) {
      at(r.sequenceNo, `repeats sequence number ${r.sequenceNo}`);
    } else {
      if (r.sequenceNo !== expected) at(r.sequenceNo, `sequence gap: expected ${expected}`);
      if (r.prevHash !== prev) at(r.sequenceNo, `does not link to the previous ${noun}`);
    }
    if (hashOf(r) !== r.hash) at(r.sequenceNo, "content does not match its hash");
    if (repeat) continue;
    expected = r.sequenceNo + 1;
    prev = r.hash;
    last = r;
  }
  if (!head) {
    if (last) at(last.sequenceNo, `no chain head is stored for these ${noun === "journal" ? "journals" : "entries"}`);
    return;
  }
  if (!last) {
    if (head.sequenceNo !== 0) at(head.sequenceNo, `the chain head is at ${head.sequenceNo}, but no ${noun} is stored`);
    else if (head.hash !== ZERO_HASH) at(0, "does not match the chain head's hash");
  } else if (last.sequenceNo !== head.sequenceNo) {
    at(Math.max(head.sequenceNo, last.sequenceNo), `the chain head is at ${head.sequenceNo}, but the last ${noun} stored is ${last.sequenceNo}`);
  } else if (last.hash !== head.hash) {
    at(last.sequenceNo, "does not match the chain head's hash");
  }
}

/**
 * Recomputes every entity's hash chain from the stored journals and checks it
 * against the stored chain heads (LED-2): gapless sequence numbers, each
 * journal linking to the one before, each stored hash matching its content,
 * and each chain ending exactly at its head. Read the journals and the heads
 * in one snapshot.
 */
export function verifyChains(journals: readonly PostedJournal[], heads: readonly EntityChainHead[]): ChainVerification {
  const problems: ChainVerification["problems"] = [];
  const byEntity = new Map<Id, PostedJournal[]>();
  for (const j of journals) appendTo(byEntity, j.entityId, j);
  const headOf = new Map(heads.map((h) => [h.entityId, h]));
  for (const entityId of new Set([...byEntity.keys(), ...headOf.keys()])) {
    checkChain(byEntity.get(entityId) ?? [], headOf.get(entityId), ({ hash: _hash, ...rest }) => journalHash(rest), "journal",
      (sequenceNo, problem) => problems.push({ entityId, sequenceNo, problem }));
  }
  // The hash covers each line's dimension set ID, not the dimensions read
  // back under it. The ID is the hash of those dimensions (docs/hash-spec.md),
  // so recompute it: a member added to, changed in or taken from a stored set
  // shows here (#116).
  for (const j of journals) {
    for (const l of j.lines) {
      if (dimensionSetId(l.dimensions) !== l.dimensionSetId) {
        problems.push({ entityId: j.entityId, sequenceNo: j.sequenceNo, problem: `line ${l.lineNo} carries dimensions that do not give its dimension set ID` });
      }
    }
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

  const chain = verifyChains(journals, reader.chainHeads());
  for (const p of chain.problems) failures.push(`chain ${p.entityId} #${p.sequenceNo}: ${p.problem}`);

  // Every stored dimension set's ID is the hash of its stored members, and
  // every set a line or a cache row uses is stored (#116; LED-2, DIM-1).
  const sets = reader.allDimensionSets?.();
  if (sets) {
    for (const [id, members] of sets) {
      if (dimensionSetId(members) !== id) failures.push(`dimension set ${id} does not match its stored members`);
    }
    const used = new Set<string>();
    for (const j of journals) for (const l of j.lines) used.add(l.dimensionSetId);
    for (const r of reader.balanceRows()) used.add(r.dimensionSetId);
    for (const id of used) if (!sets.has(id)) failures.push(`dimension set ${id} is used but not stored`);
  }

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
 * Recomputes every audit chain (the organization's and each entity's) and
 * checks it against the stored heads (CTL-6): gapless numbers, each entry
 * linking to the one before, each hash matching, and each chain ending
 * exactly at its head. Read the entries and the heads in one snapshot.
 */
export function verifyAuditChains(entries: readonly AuditEntry[], heads: readonly AuditChainHead[]): ChainVerification {
  const problems: ChainVerification["problems"] = [];
  const byScope = new Map<string, AuditEntry[]>();
  for (const a of entries) appendTo(byScope, a.scopeEntityId ?? "", a);
  const headOf = new Map(heads.map((h) => [h.scopeEntityId ?? "", h]));
  for (const scope of new Set([...byScope.keys(), ...headOf.keys()])) {
    checkChain(byScope.get(scope) ?? [], headOf.get(scope), ({ hash: _hash, ...rest }) => auditHash(rest), "entry",
      (sequenceNo, problem) => problems.push({ entityId: scope || "organization", sequenceNo, problem }));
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
