// Runs period-end revaluation for one entity and period (LED-9), through the
// posting engine. A run starts with a posting under the caller's request key
// that records what it read; the engine numbers it. It then reverses any
// earlier run of the period that still stands, and posts its parts, each
// under the natural key job, entity, period, run and part.
//
// A retry with the same request key continues the same run: everything it
// already posted replays. A new request key is a rerun: it reverses the
// earlier run, its day-one journals included, and posts a new one.

import { hashOf, uuidv7 } from "./canonical";
import { engineAccountProblem } from "./commands";
import { reversalDraft, type PostingEngine } from "./engine";
import type { Entity, FiscalPeriod, Id, LedgerError, PostingRequest, PostingResult, RevaluationJob, RevaluationRun } from "./model";
import {
  REVALUATION_ROLES, assignParts, closingRates, mayRevalue, missingAccount, nextPeriod, revaluationAccounts, revaluationJournals,
  revaluationPartKey, revaluationPositions,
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
    /** The reversals of earlier runs' journals this run posted, or found posted. */
    reversalJournalIds: Id[];
    /** Whether everything was posted before, by an earlier request with this key. */
    replay: boolean;
  }
  | { status: "refused"; errors: LedgerError[] };

export interface RevaluationServiceOptions {
  /** The most positions a part posts (default 200). */
  partSize?: number | undefined;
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
   * Moves the foreign-currency balances of other monetary accounts (bank
   * accounts, loans) to their closing-rate value, with no reversal. Bank
   * accounts (detail type "bank") revalue under banking, the rest under the
   * general ledger. Tax accounts are left out.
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
    let runId: Id | undefined;
    let replay = true;
    const prior = await this.engine.replayOf(req.principalId, req.key, intent);
    if (prior?.status === "refused") return prior;
    if (prior?.status === "posted") runId = prior.response?.runId;
    if (!runId) {
      const started = await this.start(job, req, intent, pre.entity, pre.period);
      if ("errors" in started) return { status: "refused", errors: started.errors };
      runId = started.runId;
      replay = started.replay;
    }
    const run = await this.store.loadRevaluationRun(runId);
    if (!run) return refused({ code: "REVALUATION_INVALID", message: "The run this request started can't be found" });

    // An earlier run of the period that still stands is reversed first: both its journals, each on its own date.
    const reversed = await this.reverseEarlier(run, req.principalId);
    if ("errors" in reversed) return { status: "refused", errors: reversed.errors };
    if (reversed.posted) replay = false;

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
    return { status: "posted", runId: run.id, runNumber: run.runNumber, parts: run.parts, journalIds, reversalJournalIds: reversed.ids, replay };
  }

  /**
   * Reads the positions, works out the parts, and validates each part before
   * anything posts, so a closed period, a missing rate or an account that
   * can't take the lines refuses the run whole. Then starts the run. If what
   * it read changes before the start commits, it reads again.
   */
  private async start(
    job: RevaluationJob, req: RevaluationRequest, intent: string, entity: Entity, period: FiscalPeriod,
  ): Promise<{ runId: Id; replay: boolean } | { errors: LedgerError[] }> {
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
      // The run's number is the engine's to give; any number validates a part.
      const draft = { id: runId, job, entityId: entity.id, periodId: period.id, runNumber: 1, rates: rates.rates, positions: split.positions, parts: split.parts };
      const errors: LedgerError[] = [];
      for (let k = 1; k <= split.parts; k++) {
        const built = revaluationJournals(s, draft, k);
        if ("error" in built) return { errors: [built.error] };
        const v = await this.engine.submit({ mode: "validate", ...partRequest(draft, k, req.principalId, built) });
        if (v.status === "refused") errors.push(...v.errors.map(({ journal: _j, line: _l, ...e }) => e));
      }
      if (errors.length) return { errors: unique(errors) };
      const r = await this.engine.submit({
        mode: "post", key: req.key, principalId: req.principalId, source: { type: job, id: runId }, journals: [],
        intentHash: intent, response: { runId },
        revaluation: { job, entityId: entity.id, periodId: period.id, runId, start: { readThrough: read.readThrough, rates: rates.rates, positions: split.positions, parts: split.parts } },
      });
      if (r.status === "posted") return { runId: r.response?.runId ?? runId, replay: r.replay };
      // What it read changed before it started: nothing was kept, so read again.
      if (r.status === "refused" && r.errors.every((e) => e.code === "REVALUATION_STALE") && attempt < 3) continue;
      return { errors: refusedBy(r).errors };
    }
  }

  /** Reverses whatever earlier runs of the job, entity and period still have standing, one posting per part. */
  private async reverseEarlier(run: RevaluationRun, principalId: Id): Promise<{ ids: Id[]; posted: boolean } | { errors: LedgerError[] }> {
    const ids: Id[] = [];
    let posted = false;
    for (const earlier of await this.store.loadRevaluationRuns(run.job, run.entityId, run.periodId)) {
      if (earlier.runNumber >= run.runNumber) continue;
      for (let k = 1; k <= earlier.parts; k++) {
        const key = revaluationPartKey(earlier.job, earlier.entityId, earlier.periodId, earlier.runNumber, k);
        const done = await this.store.loadPosting("natural", `${key}:reversal`);
        if (done) { ids.push(...done.journalIds); continue; }
        const part = await this.store.loadPosting("natural", key);
        if (!part) continue;
        const standing = [];
        for (const id of part.journalIds) {
          if (await this.store.loadIsReversed(id)) continue;
          const j = await this.store.loadJournal(id);
          if (j) standing.push(j);
        }
        if (!standing.length) continue;
        const r = await this.engine.submit({
          mode: "post", key: `${key}:reversal`, keyScope: "natural", principalId,
          intentHash: hashOf({ method: `${run.job}.reverse`, part: key, journalIds: standing.map((j) => j.id) }),
          source: standing[0]!.source, module: standing[0]!.module, journals: standing.map((j) => reversalDraft(j)),
        });
        if (r.status !== "posted") return { errors: refusedBy(r).errors };
        if (!r.replay) posted = true;
        ids.push(...r.journalIds);
      }
    }
    return { ids, posted };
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
