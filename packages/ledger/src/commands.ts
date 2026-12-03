// Setup commands (CTL-6). The design: "Other writes, such as a supplier's bank
// details or a period's status, take steps 1, 6, 7 and 8 of the same path."
// Each command is identified and keyed (1), authorized (6), decided (7) and
// committed under locks with a hash-chained audit entry holding the old and
// new values (8). Nothing here touches a journal.

import { canonicalJson, hashOf, sha256Hex, uuidv7 } from "./canonical";
import type {
  Account, AuditEntry, CommandError, CommandRequest, CommandResult, Id, PeriodStatus, Principal,
  SetupChange, SetupCommand,
} from "./model";
import { parseDecimal } from "./money";
import type { CommitPlan, CommitTx, LedgerSetup, LedgerStore } from "./store";

/** Who may change setup in M1. Full permission keys arrive with M3 (CTL-1). */
const ROLE_FOR: Record<SetupCommand["type"], string> = {
  "account.create": "manage_chart",
  "account.update": "manage_chart",
  "account.changeCode": "manage_chart",
  "dimension.create": "manage_chart",
  "dimensionValue.create": "manage_chart",
  "dimensionValue.update": "manage_chart",
  "period.setStatus": "close_periods",
  "rate.add": "manage_rates",
  "taxCode.create": "manage_chart",
};

export interface CommandEngineOptions {
  now?: () => string;
}

interface Decision {
  changes: SetupChange[];
  targetType: string;
  targetId: string;
  oldValue?: unknown;
  newValue?: unknown;
}

export class CommandEngine {
  private readonly now: () => string;

  constructor(private readonly store: LedgerStore, options: CommandEngineOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async execute(request: CommandRequest): Promise<CommandResult> {
    const setup = await this.store.setup();

    // ---- 1. Identify ------------------------------------------------------
    const principal = setup.principal(request.principalId);
    if (!principal) return refused({ code: "PRINCIPAL_UNKNOWN", message: "Unknown principal" });
    const keyScope = request.keyScope === "natural" ? "natural" : principal.id;
    const requestHash = hashOf({ keyScope, command: request.command });
    const prior = await this.store.loadCommand(keyScope, request.key);
    if (prior) return replayOf(prior, requestHash);

    // ---- 6. Authorize ----------------------------------------------------
    const auth = authorize(principal, request.command);
    if (auth.length > 0) return { status: "refused", errors: auth };

    // ---- 7. Decide, before taking locks: refuse early what can't pass ------
    const early = decide(setup, request.command);
    if ("errors" in early) return { status: "refused", errors: early.errors };

    // ---- 8. Commit -------------------------------------------------------
    const scope = auditScope(request.command);
    const plan: CommitPlan = {
      entityIds: scope ? [scope] : [],
      keys: [],
      journalIds: [],
      orgLock: scope ? "shared" : "exclusive",
      auditScopes: [scope ?? null],
      commandKey: { keyScope, key: request.key },
    };
    try {
      return await this.store.commit(plan, (tx) => {
        const again = tx.findCommand(keyScope, request.key);
        if (again) return replayOf(again, requestHash);
        // Decide again under the locks: setup may have changed since.
        const d = decide(tx, request.command);
        if ("errors" in d) return { status: "refused", errors: d.errors } as const;
        for (const c of d.changes) tx.applySetup(c);
        const entry = this.auditEntry(tx, scope, principal.id, request, keyScope, requestHash, d);
        tx.appendAudit(entry);
        return { status: "done", auditId: entry.id, replay: false } as const;
      });
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Unique violation")) {
        const winner = await this.store.loadCommand(keyScope, request.key);
        if (winner) return replayOf(winner, requestHash);
      }
      throw e;
    }
  }

  private auditEntry(
    tx: CommitTx, scope: Id | undefined, principalId: Id, request: CommandRequest, keyScope: string,
    requestHash: string, d: Decision,
  ): AuditEntry {
    const head = tx.auditHead(scope);
    const unhashed: Omit<AuditEntry, "hash"> = {
      id: uuidv7(), scopeEntityId: scope, sequenceNo: head.sequenceNo + 1, principalId,
      command: request.command.type, targetType: d.targetType, targetId: d.targetId,
      oldValue: d.oldValue, newValue: d.newValue, recordedAt: this.now(),
      keyScope, key: request.key, requestHash, hashVersion: 1, prevHash: head.hash,
    };
    return { ...unhashed, hash: auditHash(unhashed) };
  }
}

/** SHA-256 over the canonical JSON of an audit entry, including the previous hash (LED-2, CTL-6). */
export function auditHash(a: Omit<AuditEntry, "hash">): string {
  return sha256Hex(canonicalJson({
    v: a.hashVersion, prevHash: a.prevHash, id: a.id, scopeEntityId: a.scopeEntityId, sequenceNo: a.sequenceNo,
    principalId: a.principalId, command: a.command, targetType: a.targetType, targetId: a.targetId,
    oldValue: a.oldValue, newValue: a.newValue, recordedAt: a.recordedAt,
    keyScope: a.keyScope, key: a.key, requestHash: a.requestHash,
  }));
}

// ---------------------------------------------------------------------------

function refused(error: CommandError): CommandResult {
  return { status: "refused", errors: [error] };
}

function replayOf(prior: AuditEntry, requestHash: string): CommandResult {
  if (prior.requestHash !== requestHash) {
    return refused({ code: "IDEMPOTENCY_CONFLICT", message: "This request key was used for a different command" });
  }
  return { status: "done", auditId: prior.id, replay: true };
}

/** Period status sits on the entity's chain; everything else on the organization's. */
function auditScope(c: SetupCommand): Id | undefined {
  return c.type === "period.setStatus" ? c.entityId : undefined;
}

function authorize(principal: Principal, c: SetupCommand): CommandError[] {
  if (principal.kind === "ai_agent") {
    // Setup changes by AI arrive as proposals with M3's approvals (AI-4).
    return [{ code: "AI_PROPOSE_ONLY", message: "AI agents can't change setup directly" }];
  }
  const role = ROLE_FOR[c.type];
  if (!principal.roles.includes(role) && !principal.roles.includes("admin")) {
    return [{ code: "NOT_AUTHORIZED", message: `Changing this needs the ${role} role` }];
  }
  return [];
}

/** Checks a command against setup and works out the rows it writes. */
function decide(s: LedgerSetup, c: SetupCommand): Decision | { errors: CommandError[] } {
  const errors: CommandError[] = [];
  const fail = (code: CommandError["code"], message: string, field?: string) => errors.push({ code, message, field });

  switch (c.type) {
    case "account.create": {
      const a = c.account;
      if (s.account(a.id)) fail("ACCOUNT_EXISTS", "An account with this ID exists", "id");
      if (s.codeOwner(a.code)) fail("CODE_IN_USE", `Code ${a.code} belongs, or once belonged, to another account`, "code");
      checkAccountRefs(s, a.id, a, fail);
      if (errors.length) return { errors };
      const account: Account = { ...a, version: 1 };
      return {
        changes: [
          { kind: "account", account },
          { kind: "accountCode", code: a.code, accountId: a.id, validFrom: a.activeFrom },
        ],
        targetType: "account", targetId: a.id, newValue: account,
      };
    }

    case "account.update": {
      const old = s.account(c.accountId);
      if (!old) return { errors: [{ code: "ACCOUNT_UNKNOWN", message: "No such account", field: "accountId" }] };
      checkAccountRefs(s, old.id, c.changes, fail);
      if (errors.length) return { errors };
      const account: Account = { ...old, ...c.changes, version: old.version + 1 };
      return {
        changes: [{ kind: "account", account }],
        targetType: "account", targetId: old.id,
        oldValue: pick(old, Object.keys(c.changes)), newValue: pick(account, Object.keys(c.changes)),
      };
    }

    case "account.changeCode": {
      const old = s.account(c.accountId);
      if (!old) return { errors: [{ code: "ACCOUNT_UNKNOWN", message: "No such account", field: "accountId" }] };
      const owner = s.codeOwner(c.code);
      if (owner) fail("CODE_IN_USE", `Code ${c.code} belongs, or once belonged, to ${owner === old.id ? "this" : "another"} account`, "code");
      if (errors.length) return { errors };
      const account: Account = { ...old, code: c.code, version: old.version + 1 };
      return {
        changes: [
          { kind: "account", account },
          { kind: "accountCode", code: old.code, accountId: old.id, validFrom: old.activeFrom, validTo: dayBefore(c.effectiveDate) },
          { kind: "accountCode", code: c.code, accountId: old.id, validFrom: c.effectiveDate },
        ],
        targetType: "account", targetId: old.id, oldValue: { code: old.code }, newValue: { code: c.code, effectiveDate: c.effectiveDate },
      };
    }

    case "dimension.create": {
      const d = c.dimension;
      if (s.dimension(d.id) || s.dimensions().some((x) => x.code === d.code)) fail("DIMENSION_EXISTS", `Dimension ${d.code} exists`, "code");
      if (d.balancing && (!d.balancingFrom || !d.dueFromAccountId || !d.dueToAccountId
          || !s.account(d.dueFromAccountId) || !s.account(d.dueToAccountId))) {
        fail("BALANCING_ACCOUNTS_MISSING", "A balancing dimension needs a start date and existing due-from and due-to accounts");
      }
      if (errors.length) return { errors };
      return { changes: [{ kind: "dimension", dimension: d }], targetType: "dimension", targetId: d.id, newValue: d };
    }

    case "dimensionValue.create": {
      const v = c.value;
      if (!s.dimension(v.dimensionId)) fail("DIMENSION_UNKNOWN", "No such dimension", "dimensionId");
      if (s.dimensionValue(v.id)) fail("DIMENSION_VALUE_EXISTS", "A value with this ID exists", "id");
      if (errors.length) return { errors };
      const value = { ...v, version: 1 };
      return { changes: [{ kind: "dimensionValue", value }], targetType: "dimensionValue", targetId: v.id, newValue: value };
    }

    case "dimensionValue.update": {
      const old = s.dimensionValue(c.valueId);
      if (!old) return { errors: [{ code: "DIMENSION_VALUE_UNKNOWN", message: "No such value", field: "valueId" }] };
      const value = { ...old, ...c.changes, version: old.version + 1 };
      return {
        changes: [{ kind: "dimensionValue", value }], targetType: "dimensionValue", targetId: old.id,
        oldValue: pick(old, Object.keys(c.changes)), newValue: pick(value, Object.keys(c.changes)),
      };
    }

    case "period.setStatus": {
      const entity = s.entity(c.entityId);
      if (!entity) return { errors: [{ code: "ENTITY_UNKNOWN", message: "No such entity", field: "entityId" }] };
      const layerId = c.layerId ?? s.baseLayerId();
      if (!s.layer(layerId)) return { errors: [{ code: "LAYER_UNKNOWN", message: "No such book layer", field: "layerId" }] };
      const period = s.period(c.periodId);
      if (!period || period.calendarId !== entity.calendarId) {
        return { errors: [{ code: "PERIOD_NOT_FOUND", message: "That period isn't on this entity's calendar", field: "periodId" }] };
      }
      const old = s.periodStatus(c.entityId, c.periodId, c.module, layerId);
      // The general ledger closes last, and no module reopens under a closed general ledger (CLS-1).
      const others = s.periodStatuses(c.entityId, c.periodId, layerId).filter((x) => x.module !== c.module);
      if (c.module === "gl") {
        const stillOpen = others.filter((x) => rank(x.status) < rank(c.status) && x.status !== "not_yet_open");
        if (rank(c.status) >= rank("soft_closed") && stillOpen.length > 0) {
          fail("GL_CLOSES_LAST", `Close ${stillOpen.map((x) => x.module).join(", ")} first; the general ledger closes last`, "status");
        }
      } else {
        const gl = s.periodStatus(c.entityId, c.periodId, "gl", layerId);
        if (rank(gl) > rank(c.status) && gl !== "not_yet_open") {
          fail("MODULE_UNDER_CLOSED_GL", `The general ledger is ${gl.replace("_", "-")} for this period; reopen it first`, "status");
        }
      }
      if (errors.length) return { errors };
      return {
        changes: [{ kind: "periodStatus", entityId: c.entityId, periodId: c.periodId, module: c.module, layerId, status: c.status }],
        targetType: "periodStatus", targetId: `${c.entityId}/${c.periodId}/${c.module}/${layerId}`,
        oldValue: { status: old }, newValue: { status: c.status },
      };
    }

    case "rate.add": {
      const r = c.rate;
      if (!s.currency(r.from)) fail("CURRENCY_UNKNOWN", `Unknown currency ${r.from}`, "from");
      if (!s.currency(r.to)) fail("CURRENCY_UNKNOWN", `Unknown currency ${r.to}`, "to");
      let positive = false;
      try { positive = parseDecimal(r.rate).digits > 0n; } catch { positive = false; }
      if (!positive) fail("RATE_INVALID", "A rate is a positive exact decimal, such as 0.8350", "rate");
      const existing = s.rate(r.from, r.to, r.date);
      if (existing && existing.date === r.date && existing.type === r.type) fail("RATE_EXISTS", "A rate of this type already exists for that day", "date");
      if (errors.length) return { errors };
      return { changes: [{ kind: "rate", rate: r }], targetType: "rate", targetId: `${r.from}/${r.to}/${r.date}/${r.type}`, newValue: r };
    }

    case "taxCode.create": {
      if (s.taxCodeExists(c.code)) return { errors: [{ code: "TAX_CODE_EXISTS", message: `Tax code ${c.code} exists`, field: "code" }] };
      return { changes: [{ kind: "taxCode", code: c.code, name: c.name }], targetType: "taxCode", targetId: c.code, newValue: { code: c.code, name: c.name } };
    }
  }
}

function checkAccountRefs(
  s: LedgerSetup, accountId: Id, a: Partial<Account>,
  fail: (code: CommandError["code"], message: string, field?: string) => void,
): void {
  if (a.parentId !== undefined) {
    let p: string | undefined = a.parentId;
    if (!s.account(p)) fail("PARENT_UNKNOWN", "No such parent account", "parentId");
    for (let i = 0; p && i < 1000; i++) {
      if (p === accountId) { fail("PARENT_CYCLE", "An account can't sit under itself", "parentId"); break; }
      p = s.account(p)?.parentId;
    }
  }
  if (a.fixedCurrency !== undefined && !s.currency(a.fixedCurrency)) fail("CURRENCY_UNKNOWN", `Unknown currency ${a.fixedCurrency}`, "fixedCurrency");
  for (const dimId of Object.keys(a.dimensionRules ?? {})) {
    if (!s.dimension(dimId)) fail("DIMENSION_UNKNOWN", "A dimension rule names an unknown dimension", "dimensionRules");
  }
  for (const e of a.entityIds ?? []) {
    if (!s.entity(e)) fail("ENTITY_UNKNOWN", "An allowed entity doesn't exist", "entityIds");
  }
}

const RANK: Record<PeriodStatus, number> = { not_yet_open: 0, open: 1, soft_closed: 2, closed: 3 };
function rank(s: PeriodStatus): number {
  return RANK[s];
}

function pick<T extends object>(o: T, keys: string[]): Partial<T> {
  return Object.fromEntries(keys.map((k) => [k, (o as Record<string, unknown>)[k]])) as Partial<T>;
}

function dayBefore(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
