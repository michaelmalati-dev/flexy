// Runs period-end revaluation for one entity and period (LED-9), through the
// posting engine. A run starts with a posting under the caller's request key
// that records what it read; the engine numbers it. The same posting reverses
// everything earlier runs of the period left standing, so a rerun replaces
// the earlier run whole or, refused, leaves it as it was. The run then posts
// its parts, each under the natural key job, entity, period, run and part.
//
// A retry with the same request key continues the same run: everything it
// already posted replays. A new request key is a rerun.

import { hashOf, uuidv7 } from "./canonical";
import { engineAccountProblem } from "./commands";
import { reversalDraft, type PostingEngine } from "./engine";
import type { Entity, FiscalPeriod, Id, LedgerError, PostedJournal, PostingRequest, PostingResult, RevaluationJob, RevaluationRun } from "./model";
import {
  REVALUATION_ROLES, assignParts, closingRates, mayRevalue, missingAccount, nextPeriod, revaluationAccounts, revaluationJournals,
  revaluationPartKey, revaluationPositions, unclassifiedAccounts, type LeftAlone,
} from "./revaluation";
import type { LedgerSetup, LedgerStore } from "./store";

export interface RevaluationRequest {
  /** The caller's request key: a retry with the same key continues the same run. */
  key: string;
  principalId: Id;
  entityId: Id;
  /** A normal period of the entity's calendar; its next period must be open. */
  periodId: Id;
}

export type RevaluationResult =
  | {
    status: "posted"; runId: Id; runNumber: number; parts: number;
    /** The run's journals, each part's journal and its day-one journal in turn. */
    journalIds: Id[];
    /** The reversals of earlier runs' journals, which the run's start posted. */
    reversalJournalIds: Id[];
    /**
     * Foreign-currency balances the run left alone, for a person to act on:
     * on accounts nobody has classified, in book layers other than the base,
     * and items whose lines don't agree on a value the revaluation needs.
     */
    leftAlone: LeftAlone[];
    /** Whether everything was posted before, by an earlier request with this key. */
    replay: boolean;
  }
  | { status: "refused"; errors: LedgerError[] };

/** Refusals of a run's start that a new read answers. */
const RETRY_START: readonly string[] = ["REVALUATION_STALE", "REVALUATION_OVERLAP", "JOURNAL_ALREADY_REVERSED"];

export interface RevaluationServiceOptions {
  /** The most positions a part posts (default 200). */
  partSize?: number | undefined;
}

interface Started {
  runId: Id;
  replay: boolean;
  reversalJournalIds: Id[];
  /** What the start's read left alone; unknown on a retry, which reads again. */
  skipped?: LeftAlone[] | undefined;
}

export class RevaluationService {
  private readonly partSize: number;

  constructor(private readonly store: LedgerStore, private readonly engine: PostingEngine, options: RevaluationServiceOptions = {}) {
    this.partSize = options.partSize ?? 200;
  }

  /** Revalues foreign-currency open items on monetary control accounts, and undoes it on the next period's first day. */
  revalueOpenItems(req: RevaluationRequest): Promise<RevaluationResult> {
    return this.run("revaluation.open_items", req);
  }

  /**
   * Moves the foreign-currency balances of other monetary accounts (cash and
   * bank, loans, accrued liabilities) to their closing-rate value, with no
   * reversal. Cash and bank accounts revalue under banking, the rest under
   * the general ledger. Tax accounts are left out. Balances carry forward,
   * so the runs go in period order (REVALUATION_OUT_OF_ORDER).
   */
  revalueBalances(req: RevaluationRequest): Promise<RevaluationResult> {
    return this.run("revaluation.balances", req);
  }

  private async run(job: RevaluationJob, req: RevaluationRequest): Promise<RevaluationResult> {
    const s = await this.store.setup();
    const pre = preflight(s, req, job);
    if ("errors" in pre) return { status: "refused", errors: pre.errors };
    const intent = hashOf({ method: job, entityId: req.entityId, periodId: req.periodId });

    // A retry of the request that started a run continues that run (LED-12).
    let started: Started | { errors: LedgerError[] } | undefined;
    const prior = await this.engine.replayOf(req.principalId, req.key, intent);
    if (prior?.status === "refused") return prior;
    if (prior?.status === "posted" && prior.response?.runId) {
      started = { runId: prior.response.runId, replay: true, reversalJournalIds: [...prior.journalIds] };
    }
    started ??= await this.start(job, req, intent, pre.entity, pre.period);
    if ("errors" in started) return { status: "refused", errors: started.errors };
    const run = await this.store.loadRevaluationRun(started.runId);
    if (!run) return refused({ code: "REVALUATION_INVALID", message: "The run this request started can't be found" });

    let replay = started.replay;
    const setup = await this.store.setup();
    const journalIds: Id[] = [];
    for (let k = 1; k <= run.parts; k++) {
      const built = revaluationJournals(setup, run, k);
      if ("error" in built) return refused(built.error);
      const r = await this.engine.submit({ mode: "post", ...partRequest(run, k, req.principalId, built) });
      if (r.status !== "posted") return refusedBy(r);
      if (!r.replay) replay = false;
      journalIds.push(...r.journalIds);
    }
    const leftAlone = await this.leftAlone(setup, run, pre.entity, pre.period, started.skipped);
    return { status: "posted", runId: run.id, runNumber: run.runNumber, parts: run.parts, journalIds, reversalJournalIds: started.reversalJournalIds, leftAlone, replay };
  }

  /**
   * Reads the positions, works out the parts, and checks the start and each
   * part before anything posts, so a closed period, a missing rate, an
   * account that can't take the lines, or an earlier run that can't be
   * reversed refuses the run whole. Then starts the run, reversing what
   * earlier runs left standing in the same commit. If what it read, or what
   * stands, changes before the start commits, it reads again.
   */
  private async start(job: RevaluationJob, req: RevaluationRequest, intent: string, entity: Entity, period: FiscalPeriod): Promise<Started | { errors: LedgerError[] }> {
    const runId = uuidv7();
    for (let attempt = 1; ; attempt++) {
      const s = await this.store.setup();
      const scope = { job, entityId: entity.id, periodId: period.id, asOf: period.end, accountIds: revaluationAccounts(s, entity.id, job), runId };
      const read = await this.store.loadRevaluationRead(scope);
      const found = revaluationPositions(s, entity, period.end, read, job);
      if (found.errors.length) return { errors: found.errors };
      const rates = closingRates(s, entity, found.positions, period.end);
      if ("error" in rates) return { errors: [rates.error] };
      const split = assignParts(s, entity, found.positions, rates.rates, this.partSize);
      // Everything earlier runs of the period left standing, reversed on its own dates as the run starts.
      const standing = await this.standing(job, entity.id, period.id);
      const modules = [...new Set(standing.map((j) => j.module))].filter((m) => m !== "gl").sort();
      const begin: Omit<PostingRequest, "mode"> = {
        key: req.key, principalId: req.principalId, source: { type: job, id: runId }, intentHash: intent, response: { runId },
        ...(modules.length ? { otherModules: modules } : {}),
        journals: standing.map((j) => reversalDraft(j)),
        revaluation: { job, entityId: entity.id, periodId: period.id, runId, start: { readThrough: read.readThrough, rates: rates.rates, positions: split.positions, parts: split.parts } },
      };
      const errors: LedgerError[] = [];
      const checked = await this.engine.submit({ mode: "validate", ...begin });
      if (checked.status === "refused") errors.push(...checked.errors.map(({ journal: _j, line: _l, ...e }) => e));
      // The run's number is the engine's to give; any number validates a part.
      const draft = { id: runId, job, entityId: entity.id, periodId: period.id, runNumber: 1, rates: rates.rates, positions: split.positions, parts: split.parts };
      for (let k = 1; k <= split.parts; k++) {
        const built = revaluationJournals(s, draft, k);
        if ("error" in built) return { errors: [built.error] };
        const v = await this.engine.submit({ mode: "validate", ...partRequest(draft, k, req.principalId, built) });
        if (v.status === "refused") errors.push(...v.errors.map(({ journal: _j, line: _l, ...e }) => e));
      }
      if (errors.length) return { errors: unique(errors) };
      const r = await this.engine.submit({ mode: "post", ...begin });
      if (r.status === "posted") return { runId: r.response?.runId ?? runId, replay: r.replay, reversalJournalIds: [...r.journalIds], skipped: r.replay ? undefined : found.skipped };
      // What it read, or what earlier runs left standing, changed before it started (another run may have
      // reversed it first): nothing was kept, so read again.
      if (r.status === "refused" && r.errors.every((e) => RETRY_START.includes(e.code)) && attempt < 3) continue;
      return { errors: refusedBy(r).errors };
    }
  }

  /** The journals earlier runs of the job for the entity and period still have standing, run by run and part by part. */
  private async standing(job: RevaluationJob, entityId: Id, periodId: Id): Promise<PostedJournal[]> {
    const out: PostedJournal[] = [];
    for (const run of await this.store.loadRevaluationRuns(job, entityId, periodId)) {
      for (let k = 1; k <= run.parts; k++) {
        const part = await this.store.loadPosting("natural", revaluationPartKey(job, entityId, periodId, run.runNumber, k));
        for (const id of part?.journalIds ?? []) {
          if (await this.store.loadIsReversed(id)) continue;
          const j = await this.store.loadJournal(id);
          if (j) out.push(j);
        }
      }
    }
    return out;
  }

  /**
   * What the run left alone (LED-9): items whose lines don't agree on a
   * value the revaluation needs, from the start's read or, on a retry, a new
   * one; foreign balances on accounts in the job's domain that nobody has
   * classified; and foreign balances in book layers other than the base,
   * which runs don't revalue: an adjustment layer holds adjustments to the
   * base, made by hand, and a revaluation of its own would add an unrealized
   * result to it that nobody asked for.
   */
  private async leftAlone(s: LedgerSetup, run: RevaluationRun, entity: Entity, period: FiscalPeriod, skipped: LeftAlone[] | undefined): Promise<LeftAlone[]> {
    let out = skipped;
    if (!out) {
      const accountIds = revaluationAccounts(s, entity.id, run.job);
      const read = await this.store.loadRevaluationRead({ job: run.job, entityId: entity.id, periodId: period.id, asOf: period.end, accountIds, runId: run.id });
      out = revaluationPositions(s, entity, period.end, read, run.job).skipped;
    }
    const code = (id: Id) => s.account(id)?.code ?? id;
    const layer = (id: Id) => s.layer(id)?.code ?? id;
    const unclassified = await this.store.loadForeignBalances(entity.id, unclassifiedAccounts(s, entity.id, run.job), period.end);
    const layered = (await this.store.loadForeignBalances(entity.id, revaluationAccounts(s, entity.id, run.job), period.end)).filter((b) => b.layerId !== s.baseLayerId());
    return [
      ...out,
      ...unclassified.map((b): LeftAlone => ({
        ...b, reason: "unclassified",
        message: `${code(b.accountId)} holds ${b.currency} and its kind doesn't say whether it is monetary; mark it monetary to revalue it, or not to keep it at its historical rate`,
      })),
      ...layered.map((b): LeftAlone => ({
        ...b, reason: "layer",
        message: `${code(b.accountId)} holds ${b.currency} in the ${layer(b.layerId)} layer; runs revalue the base layer only, so adjust that layer by hand if it needs it`,
      })),
    ];
  }
}

/** The checks a run makes before reading anything: who runs it, the entity, the period and the next one, and the account. */
function preflight(s: LedgerSetup, req: RevaluationRequest, job: RevaluationJob): { entity: Entity; period: FiscalPeriod } | { errors: LedgerError[] } {
  const principal = s.principal(req.principalId);
  if (!principal) return { errors: [{ code: "PRINCIPAL_UNKNOWN", message: "Unknown principal" }] };
  if (!mayRevalue(principal)) {
    return { errors: [{ code: "NOT_AUTHORIZED", message: `Revaluation needs the ${REVALUATION_ROLES.join(" or ")} role, and an AI agent never runs it` }] };
  }
  const entity = s.entity(req.entityId);
  if (!entity) return { errors: [{ code: "ENTITY_UNKNOWN", message: "Unknown entity", field: "entityId" }] };
  const period = s.period(req.periodId);
  if (!period || period.calendarId !== entity.calendarId) return { errors: [{ code: "PERIOD_NOT_FOUND", message: "That period isn't on this entity's calendar", field: "periodId" }] };
  if (period.kind !== "normal") {
    return { errors: [{ code: "REVALUATION_INVALID", message: "Revaluation runs for a normal period; an adjustment period shares its year end, whose run already revalues it", field: "periodId" }] };
  }
  // Open items are undone on the next period's first day; balances stay.
  const next = nextPeriod(s, period);
  if (!next && job === "revaluation.open_items") {
    return { errors: [{ code: "PERIOD_NOT_FOUND", message: `No period starts the day after ${period.end}, where the day-one journal posts`, field: "periodId" }] };
  }
  if (!entity.unrealizedFxAccountId) return { errors: [missingAccount()] };
  const account = s.account(entity.unrealizedFxAccountId);
  const problem = account
    ? engineAccountProblem(s, entity, account, period.end) ?? (next && job === "revaluation.open_items" ? engineAccountProblem(s, entity, account, next.start) : undefined)
    : "doesn't exist";
  if (problem) {
    return { errors: [{ code: "REVALUATION_ACCOUNT_INVALID", message: `The entity's unrealized currency gain and loss account ${problem}; set another on the entity`, field: "unrealizedFxAccountId" }] };
  }
  return { entity, period };
}

/** One part's posting: the natural key job, entity, period, run and part; the run's own source; its journals. */
function partRequest(
  run: Pick<RevaluationRun, "id" | "job" | "entityId" | "periodId" | "runNumber">, part: number, principalId: Id,
  built: { journals: PostingRequest["journals"]; module: string },
): Omit<PostingRequest, "mode"> {
  return {
    key: revaluationPartKey(run.job, run.entityId, run.periodId, run.runNumber, part), keyScope: "natural", principalId,
    intentHash: hashOf({ method: run.job, runId: run.id, part }),
    source: { type: run.job, id: run.id, version: run.runNumber }, module: built.module, journals: built.journals,
    revaluation: { job: run.job, entityId: run.entityId, periodId: run.periodId, runId: run.id, part },
  };
}

function refused(error: LedgerError): RevaluationResult {
  return { status: "refused", errors: [error] };
}

function refusedBy(r: PostingResult): { status: "refused"; errors: LedgerError[] } {
  if (r.status === "refused") return { status: "refused", errors: unique(r.errors) };
  return { status: "refused", errors: [{ code: "REVALUATION_INVALID", message: `The posting was ${r.status}, not posted` }] };
}

/** The same refusal from several parts or journals, said once. */
function unique(errors: readonly LedgerError[]): LedgerError[] {
  return errors.filter((e, i) => errors.findIndex((x) => x.code === e.code && x.message === e.message && x.field === e.field) === i);
}
