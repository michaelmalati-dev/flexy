// Setup commands (CTL-6). The design: "Other writes, such as a supplier's bank
// details or a period's status, take steps 1, 6, 7 and 8 of the same path."
// Each command is identified and keyed (1), authorized (6), decided (7) and
// committed under locks with a hash-chained audit entry holding the old and
// new values (8). Nothing here touches a journal.

import { canonicalJson, hashOf, sha256Hex, uuidv7 } from "./canonical";
import type {
  Account, AuditEntry, Entity, Party, PartyRole, FiscalCalendar, FiscalPeriod, ReopenRequest, CommandError, CommandRequest, CommandResult, FilingFrequency, Id, IsoDate, MileageRate, MileageUnit, PeriodStatus, Principal,
  SetupChange, SetupCommand, TaxAuthority, TaxAuthorityLevel, TaxCode, TaxComponent, TaxExemption, TaxRegistration,
} from "./model";
import { EMPLOYEE_CLAIMS_SUBLEDGER } from "./model";
import { standingMileageRates } from "./mileage";
import { isFraction, normalizeDecimal, parseDecimal, RATE_MAX_SCALE, rateProblem } from "./money";
import { checkPartyDetails } from "./party-contacts";
import { buildMonthlyCalendar, buildWeekCalendar } from "./setup";
import { authorityLineage, withdrawn } from "./tax-setup";
import { isStorableText } from "./text";
import type { CommitPlan, CommitTx, LedgerSetup, LedgerStore } from "./store";

/** Who may change setup in M1. Full permission keys arrive with M3 (CTL-1). */
const ROLE_FOR: Record<SetupCommand["type"], string | null> = {
  "account.create": "manage_chart",
  "account.update": "manage_chart",
  "account.changeCode": "manage_chart",
  "dimension.create": "manage_chart",
  "dimensionValue.create": "manage_chart",
  "dimensionValue.update": "manage_chart",
  "period.setStatus": "close_periods",
  "period.requestReopen": "close_periods",
  // The lock holder decides, and must still hold the role when they do (CLS-2).
  "period.decideReopen": "close_periods",
  // Taking a lock from its holder is for admins only, and only for people (CLS-2).
  "period.reassignLock": "admin",
  "rate.add": "manage_rates",
  "mileageRate.add": "manage_rates",
  "mileageRate.withdraw": "manage_rates",
  "taxCode.create": "manage_chart",
  "taxCode.addRate": "manage_chart",
  // Tax authorities and registrations are tax setup, like the codes that name them (LED-15).
  "taxAuthority.create": "manage_chart",
  "taxAuthority.update": "manage_chart",
  "taxRegistration.create": "manage_chart",
  "taxRegistration.update": "manage_chart",
  // An exemption takes a party's sales out of an authority's tax: tax setup, not party setup (DOC-22).
  "taxExemption.create": "manage_chart",
  "taxExemption.update": "manage_chart",
  "calendar.create": "manage_organization",
  "calendar.addYear": "manage_organization",
  "entity.create": "manage_organization",
  "entity.update": "manage_organization",
  "layer.create": "manage_organization",
  "book.create": "manage_organization",
  "principal.create": "manage_access",
  "principal.setRoles": "manage_access",
  "party.create": "manage_parties",
  "party.update": "manage_parties",
  // Who signs in as an employee is access, not party setup: an organization can keep the two apart (CTL-4).
  "party.setSignIn": "manage_access",
  "item.create": "manage_items",
  "item.update": "manage_items",
};

/** What party.update may change. */
const PARTY_LISTS = ["contacts", "addresses", "defaultRecipients"];
const PARTY_CHANGEABLE = ["name", "roles", "taxId", "email", "parentId", "archived", ...PARTY_LISTS];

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
    // The day the command runs, in UTC: mileage rates dated on or before it are in force.
    const today = this.now().slice(0, 10);
    const early = decide(setup, request.command, principal.id, today);
    if ("errors" in early) return { status: "refused", errors: early.errors };

    // ---- 8. Commit -------------------------------------------------------
    const scope = auditScope(request.command, setup);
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
        // Authorize and decide again under the locks: roles and setup may have changed since.
        const actor = tx.principal(principal.id);
        if (!actor) return refused({ code: "PRINCIPAL_UNKNOWN", message: "Unknown principal" });
        const authNow = authorize(actor, request.command);
        if (authNow.length > 0) return { status: "refused", errors: authNow } as const;
        const d = decide(tx, request.command, principal.id, today);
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
      // A caller-chosen ID that another organization already uses: nothing was written.
      if (e instanceof Error && e.message.startsWith("ID_IN_USE")) {
        return refused({ code: "ID_IN_USE", message: "That ID is already in use; choose another" });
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
function auditScope(c: SetupCommand, s: LedgerSetup): Id | undefined {
  if (c.type === "period.setStatus" || c.type === "period.requestReopen" || c.type === "period.reassignLock") return c.entityId;
  // A decision changes the period's status, so it takes that entity's lock and chain.
  if (c.type === "period.decideReopen") return s.reopenRequest(c.requestId)?.entityId;
  return undefined;
}

function authorize(principal: Principal, c: SetupCommand): CommandError[] {
  if (principal.kind === "ai_agent") {
    // Setup changes by AI arrive as proposals with M3's approvals (AI-4).
    return [{ code: "AI_PROPOSE_ONLY", message: "AI agents can't change setup directly" }];
  }
  const role = ROLE_FOR[c.type];
  const isAdmin = principal.roles.includes("admin");
  if (role !== null && !principal.roles.includes(role) && !isAdmin) {
    return [{ code: "NOT_AUTHORIZED", message: `Changing this needs the ${role} role` }];
  }
  if (c.type === "period.reassignLock" && principal.kind !== "person") {
    return [{ code: "NOT_AUTHORIZED", message: "Only a person with the admin role can reassign a period's lock" }];
  }
  // Only an admin can make another admin.
  const grants = c.type === "principal.create" ? c.principal.roles : c.type === "principal.setRoles" ? c.roles : [];
  if (grants.includes("admin") && !isAdmin) {
    return [{ code: "NOT_AUTHORIZED", message: "Only an admin can grant the admin role" }];
  }
  return [];
}

/** Checks a command against setup and works out the rows it writes. */
function decide(s: LedgerSetup, c: SetupCommand, actorId: Id, today: IsoDate): Decision | { errors: CommandError[] } {
  const errors: CommandError[] = [];
  const fail = (code: CommandError["code"], message: string, field?: string) => errors.push({ code, message, field });

  switch (c.type) {
    case "account.create": {
      const a = c.account;
      if (s.account(a.id)) fail("ACCOUNT_EXISTS", "An account with this ID exists", "id");
      if (s.codeOwner(a.code)) fail("CODE_IN_USE", `Code ${a.code} belongs, or once belonged, to another account`, "code");
      checkAccountRefs(s, a.id, a, fail);
      if (errors.length) return { errors };
      // The monetary flag stays unset unless given: unset, the account's kind decides (isMonetary), so a
      // later change of the defaults never overrides a choice someone made on purpose (LED-9).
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
      checkCloseOrder(s, c.entityId, c.periodId, c.module, layerId, c.status, fail);

      // A closed period with a lock holder changes only by its holder (CLS-2):
      // reopening, and re-closing too, since a re-close sets the holder and
      // would otherwise let anyone take the lock and then reopen.
      const holder = s.periodLockHolder(c.entityId, c.periodId, c.module, layerId);
      if (old === "closed" && holder && holder !== actorId) {
        fail("LOCK_HOLDER_APPROVAL_REQUIRED", c.status === "closed"
          ? "Only the lock holder can re-close this period or hand its lock to someone else"
          : "Only the lock holder can reopen this period; send them a reopen request", "status");
      }
      const lockHolderId = c.status === "closed" ? (c.lockHolderId ?? actorId) : undefined;
      // A holder that is given but empty is refused too: a closed period always has a holder.
      const named = lockHolderId !== undefined ? s.principal(lockHolderId) : undefined;
      if (lockHolderId !== undefined && !named) {
        fail("PRINCIPAL_UNKNOWN", "No one with that ID can hold the lock: the lock holder must be a person", "lockHolderId");
      } else if (named && named.kind !== "person") {
        fail("LOCK_HOLDER_NOT_PERSON", LOCK_HOLDER_NOT_PERSON, "lockHolderId");
      } else if (named && !CAN_HOLD_LOCK.some((role) => named.roles.includes(role))) {
        // A holder who can't reopen or decide requests would lock the period for good.
        fail("NOT_AUTHORIZED", "The lock holder needs the close_periods role, to reopen the period or decide requests", "lockHolderId");
      }
      if (errors.length) return { errors };
      // Any change of status or holder starts a new lock epoch: requests made against the old one go stale.
      const epoch = s.periodLockEpoch(c.entityId, c.periodId, c.module, layerId);
      const lockEpoch = old !== c.status || holder !== lockHolderId ? epoch + 1 : epoch;
      return {
        changes: [{ kind: "periodStatus", entityId: c.entityId, periodId: c.periodId, module: c.module, layerId, status: c.status, lockHolderId, lockEpoch }],
        targetType: "periodStatus", targetId: statusTarget(c.entityId, c.periodId, c.module, layerId),
        oldValue: { status: old, lockHolderId: holder }, newValue: { status: c.status, lockHolderId },
      };
    }

    case "period.requestReopen": {
      const layerId = c.layerId ?? s.baseLayerId();
      if (s.reopenRequest(c.requestId)) return { errors: [{ code: "REOPEN_REQUEST_EXISTS", message: "A request with this ID exists", field: "requestId" }] };
      const status = s.periodStatus(c.entityId, c.periodId, c.module, layerId);
      const holder = s.periodLockHolder(c.entityId, c.periodId, c.module, layerId);
      if (status !== "closed" || !holder) {
        return { errors: [{ code: "PERIOD_NOT_CLOSED", message: "Only a closed period with a lock holder can be asked to reopen", field: "periodId" }] };
      }
      const request: ReopenRequest = {
        id: c.requestId, entityId: c.entityId, periodId: c.periodId, module: c.module, layerId,
        status: c.status, reason: c.reason, requestedBy: actorId, lockHolderId: holder,
        lockEpoch: s.periodLockEpoch(c.entityId, c.periodId, c.module, layerId), state: "waiting",
      };
      return { changes: [{ kind: "reopenRequest", request }], targetType: "reopenRequest", targetId: request.id, newValue: request };
    }

    case "period.decideReopen": {
      const r = s.reopenRequest(c.requestId);
      if (!r) return { errors: [{ code: "REOPEN_REQUEST_UNKNOWN", message: "No such reopen request", field: "requestId" }] };
      if (r.state !== "waiting") return { errors: [{ code: "REOPEN_NOT_WAITING", message: `This request was already ${r.state}`, field: "requestId" }] };
      // The request was made against one lock: the holder and the lock epoch
      // when it was filed. Any change of the period's status or holder since
      // (a hand-off, a hand-back, a reopen and re-close) makes it stale. Nobody
      // decides a stale request; the requester asks the current holder (CLS-2).
      const holderNow = s.periodLockHolder(r.entityId, r.periodId, r.module, r.layerId);
      if (holderNow !== r.lockHolderId || s.periodLockEpoch(r.entityId, r.periodId, r.module, r.layerId) !== r.lockEpoch) {
        return { errors: [{ code: "REOPEN_REQUEST_STALE", message: "The period's status or lock holder has changed since this request was made; ask the current lock holder", field: "requestId" }] };
      }
      if (actorId !== holderNow) return { errors: [{ code: "NOT_LOCK_HOLDER", message: "Only the period's lock holder decides this request" }] };
      if (actorId === r.requestedBy) return { errors: [{ code: "SELF_APPROVAL", message: "The lock holder can reopen directly instead of approving their own request" }] };
      const decided: ReopenRequest = { ...r, state: c.decision === "approve" ? "approved" : "rejected", decidedBy: actorId };
      if (c.decision === "reject") {
        return { changes: [{ kind: "reopenRequest", request: decided }], targetType: "reopenRequest", targetId: r.id, oldValue: { state: "waiting" }, newValue: { state: "rejected" } };
      }
      const current = s.periodStatus(r.entityId, r.periodId, r.module, r.layerId);
      if (current !== "closed") return { errors: [{ code: "PERIOD_NOT_CLOSED", message: "The period is no longer closed", field: "requestId" }] };
      checkCloseOrder(s, r.entityId, r.periodId, r.module, r.layerId, r.status, fail);
      if (errors.length) return { errors };
      return {
        // The decision is written first, while the period still stands at the request's epoch.
        changes: [
          { kind: "reopenRequest", request: decided },
          { kind: "periodStatus", entityId: r.entityId, periodId: r.periodId, module: r.module, layerId: r.layerId, status: r.status, lockEpoch: r.lockEpoch + 1 },
        ],
        targetType: "periodStatus", targetId: statusTarget(r.entityId, r.periodId, r.module, r.layerId),
        oldValue: { status: "closed", lockHolderId: r.lockHolderId }, newValue: { status: r.status, reopenRequestId: r.id },
      };
    }

    case "period.reassignLock": {
      const entity = s.entity(c.entityId);
      if (!entity) return { errors: [{ code: "ENTITY_UNKNOWN", message: "No such entity", field: "entityId" }] };
      const layerId = c.layerId ?? s.baseLayerId();
      if (!s.layer(layerId)) return { errors: [{ code: "LAYER_UNKNOWN", message: "No such book layer", field: "layerId" }] };
      const period = s.period(c.periodId);
      if (!period || period.calendarId !== entity.calendarId) {
        return { errors: [{ code: "PERIOD_NOT_FOUND", message: "That period isn't on this entity's calendar", field: "periodId" }] };
      }
      if (typeof c.reason !== "string" || !hasVisibleText(c.reason)) fail("REASON_REQUIRED", "Say why the lock is being reassigned; the reason is kept in the audit log", "reason");
      // Only the holder changes. A period that isn't closed has no lock to move.
      if (s.periodStatus(c.entityId, c.periodId, c.module, layerId) !== "closed") {
        fail("PERIOD_NOT_CLOSED", "Only a closed period has a lock to reassign", "periodId");
      }
      const holder = s.periodLockHolder(c.entityId, c.periodId, c.module, layerId);
      const named = s.principal(c.lockHolderId);
      if (!named) {
        fail("PRINCIPAL_UNKNOWN", "No one with that ID can hold the lock: the lock holder must be a person", "lockHolderId");
      } else if (named.kind !== "person") {
        fail("LOCK_HOLDER_NOT_PERSON", LOCK_HOLDER_NOT_PERSON, "lockHolderId");
      } else if (!CAN_HOLD_LOCK.some((role) => named.roles.includes(role))) {
        fail("NOT_AUTHORIZED", "The lock holder needs the close_periods or admin role, to reopen the period or decide requests", "lockHolderId");
      } else if (named.id === holder) {
        fail("LOCK_HOLDER_UNCHANGED", "That person already holds this period's lock", "lockHolderId");
      }
      if (errors.length) return { errors };
      // A new lock epoch: requests made against the old holder go stale.
      const lockEpoch = s.periodLockEpoch(c.entityId, c.periodId, c.module, layerId) + 1;
      return {
        changes: [{ kind: "periodStatus", entityId: c.entityId, periodId: c.periodId, module: c.module, layerId, status: "closed", lockHolderId: c.lockHolderId, lockEpoch }],
        targetType: "periodStatus", targetId: statusTarget(c.entityId, c.periodId, c.module, layerId),
        oldValue: { status: "closed", lockHolderId: holder }, newValue: { status: "closed", lockHolderId: c.lockHolderId, reason: c.reason.trim() },
      };
    }

    case "rate.add": {
      let r = c.rate;
      if (!s.currency(r.from)) fail("CURRENCY_UNKNOWN", `Unknown currency ${r.from}`, "from");
      if (!s.currency(r.to)) fail("CURRENCY_UNKNOWN", `Unknown currency ${r.to}`, "to");
      // The same limits as stated rates, so memory and Postgres store the same rate (LED-9).
      const problem = rateProblem(r.rate);
      if (problem) fail("RATE_INVALID", problem, "rate");
      // Stored as Postgres reads it back, so both stores hold the same text (LED-9).
      else r = { ...r, rate: normalizeDecimal(r.rate) };
      const existing = s.rate(r.from, r.to, r.date);
      if (existing && existing.date === r.date && existing.type === r.type) fail("RATE_EXISTS", "A rate of this type already exists for that day", "date");
      if (errors.length) return { errors };
      return { changes: [{ kind: "rate", rate: r }], targetType: "rate", targetId: `${r.from}/${r.to}/${r.date}/${r.type}`, newValue: r };
    }

    case "mileageRate.add": {
      const r = c.rate;
      if (!s.entity(r.entityId)) fail("ENTITY_UNKNOWN", "No such entity", "entityId");
      if (!MILEAGE_UNITS.includes(r.unit)) fail("MILEAGE_RATE_INVALID", "A mileage rate is per mile (mi) or per kilometre (km)", "unit");
      if (!s.currency(r.currency)) fail("CURRENCY_UNKNOWN", `Unknown currency ${r.currency}`, "currency");
      if (!isIsoDate(r.from)) fail("MILEAGE_RATE_INVALID", "A mileage rate starts on a calendar date, such as 2027-01-01", "from");
      // The same limits as currency rates, and stored as Postgres reads it back, so both stores hold the same text (LED-9).
      const problem = typeof r.rate === "string" ? rateProblem(r.rate) : "A rate is a positive exact decimal, such as 0.70";
      if (problem) fail("MILEAGE_RATE_INVALID", problem, "rate");
      const given = reasonText(c.reason);
      if (given === null) fail("REASON_INVALID", REASON_INVALID, "reason");
      if (errors.length) return { errors };
      const reason = given ?? "";
      const series = mileageSeries(s, r.entityId, r.unit, r.currency);
      // A rate in force is never changed: claims may have used it (DOC-15). A new rate is dated after the last
      // one in force today. Rates not yet in force don't hold it back, so a mistyped future date blocks nothing.
      const inForce = series.standing.filter((x) => x.from <= today).at(-1);
      if (inForce && r.from <= inForce.from) {
        return { errors: [{ code: "MILEAGE_RATE_DATE", message: `Mileage rates in force are never changed; add one dated after ${inForce.from}`, field: "from" }] };
      }
      // On the date of a rate not yet in force, it replaces that rate, and says why, as the date's next revision.
      const revision = series.revisionOn(r.from) + 1;
      if (revision > 1 && !reason) {
        return { errors: [{ code: "REASON_REQUIRED", message: `A rate dated ${r.from} was recorded before; say why this one replaces it`, field: "reason" }] };
      }
      const rate: MileageRate = {
        entityId: r.entityId, unit: r.unit, currency: r.currency, rate: normalizeDecimal(r.rate), from: r.from, revision,
        ...(revision > 1 ? { reason } : {}),
      };
      return { changes: [{ kind: "mileageRate", rate }], targetType: "mileageRate", targetId: mileageTarget(rate), newValue: rate };
    }

    case "mileageRate.withdraw": {
      const reason = reasonText(c.reason);
      if (reason === null) return { errors: [{ code: "REASON_INVALID", message: REASON_INVALID, field: "reason" }] };
      const standing = mileageSeries(s, c.entityId, c.unit, c.currency).standing.find((x) => x.from === c.from);
      if (!standing) return { errors: [{ code: "MILEAGE_RATE_UNKNOWN", message: `No mileage rate from ${c.from} stands for that entity, unit and currency`, field: "from" }] };
      // Only one not yet in force: a trip is approved once it has happened, so no posted claim has used it (DOC-15).
      if (standing.from <= today) {
        return { errors: [{ code: "MILEAGE_RATE_IN_FORCE", message: "A rate in force is never withdrawn, since claims may have used it; add a new rate from a later date instead", field: "from" }] };
      }
      if (!reason) return { errors: [{ code: "REASON_REQUIRED", message: "Say why the rate is withdrawn; the reason is kept with it", field: "reason" }] };
      const rate: MileageRate = { entityId: c.entityId, unit: c.unit, currency: c.currency, from: c.from, revision: standing.revision + 1, reason };
      return { changes: [{ kind: "mileageRate", rate }], targetType: "mileageRate", targetId: mileageTarget(rate), newValue: rate };
    }

    case "calendar.create": {
      const cal = c.calendar;
      if (s.calendar(cal.id)) return { errors: [{ code: "CALENDAR_EXISTS", message: "A calendar with this ID exists", field: "id" }] };
      if (!(cal.startMonth >= 1 && cal.startMonth <= 12)) fail("CALENDAR_INVALID", "The start month is 1 to 12", "startMonth");
      let periods: FiscalPeriod[] = [];
      if (cal.kind === "monthly") {
        if (!c.fiscalYears?.length || c.weekYears?.length) fail("CALENDAR_INVALID", "A monthly calendar takes fiscalYears", "fiscalYears");
        periods = (c.fiscalYears ?? []).flatMap((fy) => periodsFor(cal, { fiscalYear: fy }));
      } else {
        if (!c.weekYears?.length || c.fiscalYears?.length) fail("CALENDAR_INVALID", "A week-based calendar takes weekYears: each year's start date and 52 or 53 weeks", "weekYears");
        const years = [...(c.weekYears ?? [])].sort((a, b) => a.fiscalYear - b.fiscalYear);
        for (let i = 0; i < years.length; i++) {
          const y = years[i]!;
          if (y.weeks !== 52 && y.weeks !== 53) fail("CALENDAR_INVALID", "A week-based year has 52 or 53 weeks", "weekYears");
          const prev = years[i - 1];
          if (prev && y.start !== addDays(prev.start, prev.weeks * 7)) {
            fail("CALENDAR_INVALID", `Fiscal year ${y.fiscalYear} must start the day after ${prev.fiscalYear} ends`, "weekYears");
          }
        }
        if (!errors.length) periods = years.flatMap((y) => periodsFor(cal, y));
      }
      if (errors.length) return { errors };
      return {
        changes: [{ kind: "calendar", calendar: cal }, ...periods.map((period) => ({ kind: "period" as const, period }))],
        targetType: "calendar", targetId: cal.id, newValue: { calendar: cal, fiscalYears: c.fiscalYears, weekYears: c.weekYears },
      };
    }

    case "calendar.addYear": {
      const cal = s.calendar(c.calendarId);
      if (!cal) return { errors: [{ code: "CALENDAR_UNKNOWN", message: "No such calendar", field: "calendarId" }] };
      const existing = s.periods(cal.id);
      if (existing.some((p) => p.fiscalYear === c.fiscalYear)) {
        return { errors: [{ code: "PERIODS_EXIST", message: `Fiscal year ${c.fiscalYear} already has periods`, field: "fiscalYear" }] };
      }
      let year: { fiscalYear: number; start?: string; weeks?: 52 | 53 } = { fiscalYear: c.fiscalYear };
      if (cal.kind !== "monthly") {
        const lastEnd = existing.filter((p) => p.kind === "normal").map((p) => p.end).sort().at(-1);
        const start = c.start ?? (lastEnd ? addDays(lastEnd, 1) : undefined);
        if (!start) return { errors: [{ code: "CALENDAR_INVALID", message: "Give the year's start date", field: "start" }] };
        if (lastEnd && start <= lastEnd) return { errors: [{ code: "CALENDAR_INVALID", message: "The year overlaps existing periods", field: "start" }] };
        year = { fiscalYear: c.fiscalYear, start, weeks: c.weeks ?? 52 };
      }
      const periods = periodsFor(cal, year);
      return {
        changes: periods.map((period) => ({ kind: "period" as const, period })),
        targetType: "calendar", targetId: cal.id, newValue: { ...year, periods: periods.length },
      };
    }

    case "entity.create": {
      const e = c.entity;
      if (s.entity(e.id) || s.entities().some((x) => x.code === e.code)) fail("ENTITY_EXISTS", `Entity ${e.code} exists`, "code");
      if (!s.currency(e.functionalCurrency)) fail("CURRENCY_UNKNOWN", `Unknown currency ${e.functionalCurrency}`, "functionalCurrency");
      if (!s.calendar(e.calendarId)) fail("CALENDAR_UNKNOWN", "No such calendar", "calendarId");
      checkEngineAccount(s, e, e.roundingAccountId, "roundingAccountId", fail);
      checkEngineAccount(s, e, e.realizedFxAccountId, "realizedFxAccountId", fail);
      checkEngineAccount(s, e, e.unrealizedFxAccountId, "unrealizedFxAccountId", fail);
      if (errors.length) return { errors };
      return { changes: [{ kind: "entity", entity: e }], targetType: "entity", targetId: e.id, newValue: e };
    }

    case "entity.update": {
      const old = s.entity(c.entityId);
      if (!old) return { errors: [{ code: "ENTITY_UNKNOWN", message: "No such entity", field: "entityId" }] };
      // Only these change; code, kind, home currency and calendar are fixed when the entity is created.
      const keys = Object.keys(c.changes);
      const fixed = keys.filter((k) => !ENTITY_CHANGES.includes(k as never));
      if (fixed.length) fail("ENTITY_FIELD_FIXED", `An entity's ${fixed.join(", ")} can't be changed; only its name, rounding account and realized and unrealized currency accounts can`, fixed[0]);
      if (!keys.length) fail("ENTITY_INVALID", "Name what to change", "changes");
      const { name, roundingAccountId, realizedFxAccountId, unrealizedFxAccountId } = c.changes;
      if ("name" in c.changes && (typeof name !== "string" || !name.trim())) fail("ENTITY_INVALID", "An entity needs a name", "name");
      if ("roundingAccountId" in c.changes) {
        if (roundingAccountId === undefined) fail("ACCOUNT_UNKNOWN", "An entity needs a rounding account", "roundingAccountId");
        else checkEngineAccount(s, old, roundingAccountId, "roundingAccountId", fail);
      }
      if ("realizedFxAccountId" in c.changes) checkEngineAccount(s, old, realizedFxAccountId, "realizedFxAccountId", fail);
      if ("unrealizedFxAccountId" in c.changes) checkEngineAccount(s, old, unrealizedFxAccountId, "unrealizedFxAccountId", fail);
      if (errors.length) return { errors };
      const entity: Entity = {
        ...old,
        ...("name" in c.changes ? { name: name! } : {}),
        ...("roundingAccountId" in c.changes ? { roundingAccountId: roundingAccountId! } : {}),
        ...("realizedFxAccountId" in c.changes ? { realizedFxAccountId } : {}),
        ...("unrealizedFxAccountId" in c.changes ? { unrealizedFxAccountId } : {}),
      };
      return {
        changes: [{
          kind: "entitySettings", entityId: old.id, name: entity.name, roundingAccountId: entity.roundingAccountId,
          realizedFxAccountId: entity.realizedFxAccountId, unrealizedFxAccountId: entity.unrealizedFxAccountId,
        }],
        targetType: "entity", targetId: old.id, oldValue: pick(old, keys), newValue: pick(entity, keys),
      };
    }

    case "layer.create": {
      const l = c.layer;
      if (s.layer(l.id) || s.layers().some((x) => x.code === l.code)) fail("LAYER_EXISTS", `Layer ${l.code} exists`, "code");
      // Translation layers belong to consolidation (M6); an organization has one base layer.
      if (l.kind === "translation") fail("LAYER_KIND_UNSUPPORTED", "Translation layers arrive with consolidation", "kind");
      if (l.kind === "base" && s.layers().some((x) => x.kind === "base")) fail("LAYER_KIND_UNSUPPORTED", "The organization already has its base layer", "kind");
      if (errors.length) return { errors };
      return { changes: [{ kind: "layer", layer: l }], targetType: "layer", targetId: l.id, newValue: l };
    }

    case "book.create": {
      const b = c.book;
      if (s.book(b.id) || s.books().some((x) => x.code === b.code)) fail("BOOK_EXISTS", `Book ${b.code} exists`, "code");
      for (const id of b.layerIds) if (!s.layer(id)) fail("LAYER_UNKNOWN", "A book names an unknown layer", "layerIds");
      if (errors.length) return { errors };
      return { changes: [{ kind: "book", book: b }], targetType: "book", targetId: b.id, newValue: b };
    }

    case "principal.create": {
      const p = c.principal;
      if (s.principal(p.id)) fail("PRINCIPAL_EXISTS", "A principal with this ID exists", "id");
      // An AI agent has a human owner (AI-6).
      const owner = p.ownerPrincipalId ? s.principal(p.ownerPrincipalId) : undefined;
      if (p.kind === "ai_agent" && (!owner || owner.kind !== "person")) {
        fail("PRINCIPAL_UNKNOWN_OWNER", "An AI agent needs an existing person as its owner", "ownerPrincipalId");
      }
      if (errors.length) return { errors };
      return { changes: [{ kind: "principal", principal: p }], targetType: "principal", targetId: p.id, newValue: p };
    }

    case "principal.setRoles": {
      const old = s.principal(c.principalId);
      if (!old) return { errors: [{ code: "PRINCIPAL_UNKNOWN", message: "No such principal", field: "principalId" }] };
      const admins = s.principals().filter((p) => p.kind === "person" && p.roles.includes("admin"));
      if (old.roles.includes("admin") && !c.roles.includes("admin") && admins.length <= 1) {
        return { errors: [{ code: "LAST_ADMIN", message: "An organization keeps at least one admin", field: "roles" }] };
      }
      const principal = { ...old, roles: [...c.roles] };
      return {
        changes: [{ kind: "principal", principal }], targetType: "principal", targetId: old.id,
        oldValue: { roles: old.roles }, newValue: { roles: principal.roles },
      };
    }

    case "party.create":
    case "party.update": {
      const old = c.type === "party.update" ? s.party(c.partyId) : undefined;
      if (c.type === "party.update" && !old) return { errors: [{ code: "PARTY_UNKNOWN", message: "No such party", field: "partyId" }] };
      if (c.type === "party.create" && s.party(c.party.id)) return { errors: [{ code: "PARTY_EXISTS", message: "A party with this ID exists", field: "id" }] };
      // An update changes only what a party may change: never its ID or version (review #66).
      const changes: Record<string, unknown> = c.type === "party.update" ? { ...c.changes } : {};
      for (const k of Object.keys(changes)) {
        if (!PARTY_CHANGEABLE.includes(k)) fail("PARTY_INVALID", k === "id" || k === "version" ? `A party's ${k} can't be changed` : `A party has no ${k} to change`, k);
        // A list left undefined is left alone, not cleared.
        else if (PARTY_LISTS.includes(k) && changes[k] === undefined) delete changes[k];
      }
      if (c.type === "party.update") {
        // Lists are replaced whole, so a change built on an old version would drop someone else's edit.
        if (c.expectedVersion === undefined && PARTY_LISTS.some((k) => k in changes)) {
          fail("VERSION_REQUIRED", "Say which version of the party this change started from", "expectedVersion");
        } else if (c.expectedVersion !== undefined && c.expectedVersion !== old!.version) {
          fail("VERSION_STALE", "Someone changed this party since you opened it; reopen it to see their changes", "expectedVersion");
        }
        if (errors.length) return { errors };
      }
      const party = c.type === "party.create"
        ? { ...c.party, archived: false, version: 1 }
        : { ...old!, ...(changes as Partial<Party>), version: old!.version + 1 };
      if (!party.name.trim()) fail("PARTY_INVALID", "A party needs a name", "name");
      // Contacts, addresses and default recipients are checked together: a recipient must be one of the contacts (DOC-25).
      const checked = checkPartyDetails(party);
      Object.assign(party, checked.details);
      for (const e of checked.errors) fail(e.code, e.message, e.field);
      const seen = new Set<string>();
      for (const r of party.roles) {
        if (seen.has(r.role)) fail("PARTY_INVALID", `The ${r.role} role is listed twice`, "roles");
        seen.add(r.role);
        const ctl = s.account(r.controlAccountId);
        if (!ctl?.controlSubledger) fail("PARTY_INVALID", `The ${r.role} role needs a control account, such as receivables or payables`, "roles");
        // What is owed to employees has its own control account (DOC-15): an employee role posts there, and nothing else does.
        else if (r.role === "employee" && ctl.controlSubledger !== EMPLOYEE_CLAIMS_SUBLEDGER) {
          fail("PARTY_INVALID", "The employee role needs an employee claims control account", "roles");
        } else if (r.role !== "employee" && ctl.controlSubledger === EMPLOYEE_CLAIMS_SUBLEDGER) {
          fail("PARTY_INVALID", `The employee claims account is for employees; the ${r.role} role needs its own control account`, "roles");
        }
        // Whether the employee signs in, and as whom, so nobody approves their own records (CTL-4).
        for (const e of signInRoleProblems(s, r, true)) fail(e.code, e.message, e.field);
        if (r.defaultAccountId && !s.account(r.defaultAccountId)) fail("ACCOUNT_UNKNOWN", "A default account doesn't exist", "roles");
        if (r.defaultTaxCode && !s.taxCodeExists(r.defaultTaxCode)) fail("PARTY_INVALID", `Unknown tax code ${r.defaultTaxCode}`, "roles");
        if (r.currency && !s.currency(r.currency)) fail("CURRENCY_UNKNOWN", `Unknown currency ${r.currency}`, "roles");
        if (!(r.termsDays >= 0 && r.termsDays <= 3650)) fail("PARTY_INVALID", "Terms are 0 to 3,650 days", "roles");
      }
      for (const e of signInChangeProblems(s, old, party, actorId)) fail(e.code, e.message, e.field);
      if (party.parentId) {
        let p: string | undefined = party.parentId;
        if (!s.party(p)) fail("PARTY_UNKNOWN", "No such parent party", "parentId");
        for (let i = 0; p && i < 1000; i++) {
          if (p === party.id) { fail("PARTY_INVALID", "A party can't sit under itself", "parentId"); break; }
          p = s.party(p)?.parentId;
        }
      }
      if (errors.length) return { errors };
      return {
        changes: [{ kind: "party", party }], targetType: "party", targetId: party.id,
        oldValue: old ? pick(old, Object.keys(changes)) : undefined,
        newValue: c.type === "party.update" ? pick(party, Object.keys(changes)) : party,
      };
    }

    case "party.setSignIn": {
      const old = s.party(c.partyId);
      if (!old) return { errors: [{ code: "PARTY_UNKNOWN", message: "No such party", field: "partyId" }] };
      if (c.expectedVersion !== undefined && c.expectedVersion !== old.version) {
        return { errors: [{ code: "VERSION_STALE", message: "Someone changed this party since you opened it; reopen it to see their changes", field: "expectedVersion" }] };
      }
      const at = old.roles.findIndex((r) => r.role === "employee");
      if (at < 0) return { errors: [{ code: "PARTY_INVALID", message: `${old.name} has no employee role; add one before recording whether they sign in`, field: "partyId" }] };
      // Only the sign-in changes: the rest of the role, and of the party, is party setup's.
      const role: PartyRole = { ...old.roles[at]! };
      delete role.principalId;
      delete role.noSignIn;
      if (c.principalId !== undefined) role.principalId = c.principalId;
      if (c.noSignIn !== undefined) role.noSignIn = c.noSignIn;
      const invalid = signInRoleProblems(s, role, false);
      if (invalid.length) return { errors: invalid };
      const party: Party = { ...old, roles: old.roles.map((r, i) => (i === at ? role : r)), version: old.version + 1 };
      if (signInOf(old) === signInOf(party)) {
        return { errors: [{ code: "SIGN_IN_UNCHANGED", message: `${old.name}'s sign-in is already recorded that way`, field: "partyId" }] };
      }
      const who = signInChangeProblems(s, old, party, actorId);
      if (who.length) return { errors: who };
      return {
        changes: [{ kind: "party", party }], targetType: "party", targetId: party.id,
        oldValue: signInValue(old.roles[at]!), newValue: signInValue(role),
      };
    }

    case "item.create":
    case "item.update": {
      const old = c.type === "item.update" ? s.item(c.itemId) : undefined;
      if (c.type === "item.update" && !old) return { errors: [{ code: "ITEM_UNKNOWN", message: "No such item", field: "itemId" }] };
      const item = c.type === "item.create"
        ? { ...c.item, archived: false, version: 1 }
        : { ...old!, ...c.changes, version: old!.version + 1 };
      if (c.type === "item.create" && s.item(item.id)) fail("ITEM_EXISTS", "An item with this ID exists", "id");
      if (s.items().some((x) => x.code === item.code && x.id !== item.id)) fail("ITEM_EXISTS", `Item code ${item.code} is taken`, "code");
      if (!s.currency(item.currency)) fail("CURRENCY_UNKNOWN", `Unknown currency ${item.currency}`, "currency");
      for (const [field, v] of [["salePrice", item.salePrice], ["purchasePrice", item.purchasePrice]] as const) {
        if (v === undefined) continue;
        let ok = false;
        try { ok = parseDecimal(v).digits >= 0n; } catch { ok = false; }
        if (!ok) fail("ITEM_INVALID", "A price is an exact decimal of zero or more, such as 125.00", field);
      }
      for (const [field, id] of [["incomeAccountId", item.incomeAccountId], ["expenseAccountId", item.expenseAccountId]] as const) {
        if (id && !s.account(id)) fail("ACCOUNT_UNKNOWN", "The account doesn't exist", field);
        if (id && s.account(id)?.controlSubledger) fail("ITEM_INVALID", "An item can't code to a control account", field);
      }
      for (const [field, code] of [["salesTaxCode", item.salesTaxCode], ["purchaseTaxCode", item.purchaseTaxCode]] as const) {
        if (code && !s.taxCodeExists(code)) fail("ITEM_INVALID", `Unknown tax code ${code}`, field);
      }
      if (errors.length) return { errors };
      return {
        changes: [{ kind: "item", item }], targetType: "item", targetId: item.id,
        oldValue: old ? pick(old, Object.keys(c.type === "item.update" ? c.changes : {})) : undefined,
        newValue: c.type === "item.update" ? pick(item, Object.keys(c.changes)) : item,
      };
    }

    case "taxCode.create": {
      if (s.taxCodeExists(c.code)) return { errors: [{ code: "TAX_CODE_EXISTS", message: `Tax code ${c.code} exists`, field: "code" }] };
      const kind = c.kind ?? (c.code === "EXEMPT" ? "exempt" : "out_of_scope");
      const components = c.components ?? [];
      const errors = checkComponents(s, kind, components);
      if (errors.length) return { errors };
      const taxCode: TaxCode = { code: c.code, name: c.name, kind, components: normalizeTaxComponents(components), version: 1 };
      return { changes: [{ kind: "taxCode", code: c.code, name: c.name, taxCode }], targetType: "taxCode", targetId: c.code, newValue: taxCode };
    }

    case "taxCode.addRate": {
      const old = s.taxCode(c.code);
      if (!old) return { errors: [{ code: "TAX_CODE_UNKNOWN", message: `Unknown tax code ${c.code}`, field: "code" }] };
      const comp = old.components.find((x) => x.id === c.componentId);
      if (!comp) return { errors: [{ code: "TAX_COMPONENT_UNKNOWN", message: "No such component in this tax code", field: "componentId" }] };
      const last = comp.rates.at(-1);
      if (last && c.from <= last.from) {
        return { errors: [{ code: "TAX_RATE_DATE", message: `Rates are never edited; add one dated after ${last.from}`, field: "from" }] };
      }
      if (!isFraction(c.rate)) return { errors: [{ code: "TAX_RATE_INVALID", message: `A rate is a decimal fraction with at most ${RATE_MAX_SCALE} decimals, such as 0.0625`, field: "rate" }] };
      const rate = normalizeDecimal(c.rate);
      const taxCode: TaxCode = {
        ...old, version: old.version + 1,
        components: old.components.map((x) => (x.id === comp.id ? { ...x, rates: [...x.rates, { from: c.from, rate }] } : x)),
      };
      return {
        changes: [{ kind: "taxCode", code: c.code, name: old.name, taxCode }], targetType: "taxCode", targetId: c.code,
        oldValue: { componentId: comp.id, rates: comp.rates }, newValue: { componentId: comp.id, from: c.from, rate: c.rate },
      };
    }

    case "taxAuthority.create": {
      const a = c.authority ?? ({} as Partial<TaxAuthority>);
      const bad = (message: string, field: string) => fail("TAX_AUTHORITY_INVALID", message, field);
      if (!isStorableText(a.code, TAX_CODE_MAX)) bad(`An authority's code is plain text on one line, up to ${TAX_CODE_MAX} characters, such as TX or HMRC`, "code");
      else if (s.taxAuthority(a.code)) fail("TAX_AUTHORITY_EXISTS", `Authority ${a.code} exists`, "code");
      if (!isStorableText(a.name, TAX_NAME_MAX)) bad(`An authority needs a name: plain text on one line, up to ${TAX_NAME_MAX} characters`, "name");
      if (!TAX_LEVELS.includes(a.level as TaxAuthorityLevel)) bad(`An authority is a ${TAX_LEVELS.join(", ")}`, "level");
      if (a.currency === undefined) bad("Give the currency its tax is owed in", "currency");
      else if (!s.currency(a.currency)) fail("CURRENCY_UNKNOWN", `Unknown currency ${a.currency}`, "currency");
      // Left undefined or null, it sits under no other.
      const parent = (a.parent as string | null | undefined) ?? undefined;
      if (parent !== undefined) {
        if (parent === a.code) bad("An authority can't sit under itself", "parent");
        else if (!s.taxAuthority(parent)) fail("TAX_AUTHORITY_UNKNOWN", `No authority ${parent} to sit under`, "parent");
      }
      if (errors.length) return { errors };
      const authority = compact<TaxAuthority>({ code: a.code!, name: a.name!, level: a.level, parent, currency: a.currency, version: 1 });
      return { changes: [{ kind: "taxAuthority", authority }], targetType: "taxAuthority", targetId: authority.code, newValue: authority };
    }

    case "taxAuthority.update": {
      const old = s.taxAuthority(c.code);
      if (!old) return { errors: [{ code: "TAX_AUTHORITY_UNKNOWN", message: `No authority ${c.code}`, field: "code" }] };
      const changes = (c.changes ?? {}) as Record<string, unknown>;
      const keys = Object.keys(changes);
      const bad = (message: string, field: string) => fail("TAX_AUTHORITY_INVALID", message, field);
      for (const k of keys) if (!AUTHORITY_CHANGEABLE.includes(k)) bad(`An authority's ${k} can't be changed; only its name, level, parent and a missing currency can`, k);
      if (!keys.length) bad("Name what to change", "changes");
      const next: TaxAuthority = { ...old, version: old.version + 1 };
      if ("name" in changes) {
        if (!isStorableText(changes.name, TAX_NAME_MAX)) bad(`An authority needs a name: plain text on one line, up to ${TAX_NAME_MAX} characters`, "name");
        else next.name = changes.name;
      }
      if ("level" in changes) {
        if (!TAX_LEVELS.includes(changes.level as TaxAuthorityLevel)) bad(`An authority is a ${TAX_LEVELS.join(", ")}`, "level");
        else next.level = changes.level as TaxAuthorityLevel;
      }
      if ("parent" in changes) {
        const parent = changes.parent ?? undefined;
        if (parent === undefined) delete next.parent;
        else if (typeof parent !== "string" || !s.taxAuthority(parent)) fail("TAX_AUTHORITY_UNKNOWN", `No authority ${String(parent)} to sit under`, "parent");
        // Under itself, or under an authority that sits under it.
        else if (authorityLineage(s, parent).includes(old.code)) bad("An authority can't sit under itself, or under one that sits under it", "parent");
        else next.parent = parent;
      }
      if ("currency" in changes && changes.currency !== old.currency) {
        // Tax owed to it is kept in its currency, so the currency never changes once set (#105).
        if (old.currency !== undefined) bad(`${old.name}'s currency is fixed once set`, "currency");
        else if (typeof changes.currency !== "string" || !s.currency(changes.currency)) fail("CURRENCY_UNKNOWN", `Unknown currency ${String(changes.currency)}`, "currency");
        else next.currency = changes.currency;
      }
      if (errors.length) return { errors };
      const authority = compact(next);
      return {
        changes: [{ kind: "taxAuthority", authority }], targetType: "taxAuthority", targetId: old.code,
        oldValue: recorded(old, keys), newValue: recorded(authority, keys),
      };
    }

    case "taxRegistration.create": {
      const r = (c.registration ?? {}) as Partial<TaxRegistration>;
      if (typeof r.id !== "string" || !r.id) return { errors: [{ code: "TAX_REGISTRATION_INVALID", message: "A registration needs an ID", field: "id" }] };
      if (s.taxRegistration(r.id)) return { errors: [{ code: "TAX_REGISTRATION_EXISTS", message: "A registration with this ID exists", field: "id" }] };
      if (!s.entity(r.entityId ?? "")) fail("ENTITY_UNKNOWN", "No such entity", "entityId");
      if (!s.taxAuthority(r.authority ?? "")) fail("TAX_AUTHORITY_UNKNOWN", `No authority ${String(r.authority)}; add it first`, "authority");
      if (r.dueOn !== "invoice" && r.dueOn !== "payment") fail("TAX_REGISTRATION_INVALID", "Tax falls due on the invoice or on payment", "dueOn");
      if (!FILING_FREQUENCIES.includes(r.filingFrequency as FilingFrequency)) fail("TAX_REGISTRATION_INVALID", `A registration files ${FILING_FREQUENCIES.join(", ")}`, "filingFrequency");
      const registration = compact<TaxRegistration>({
        id: r.id, entityId: r.entityId!, authority: r.authority!, number: r.number ?? undefined, validFrom: r.validFrom!, validTo: r.validTo ?? undefined,
        filingFrequency: r.filingFrequency, dueOn: r.dueOn!, notYetDueAccountId: r.notYetDueAccountId ?? undefined, version: 1,
      });
      if (errors.length) return { errors };
      for (const e of registrationProblems(s, registration)) fail(e.code, e.message, e.field);
      if (errors.length) return { errors };
      return { changes: [{ kind: "taxRegistration", registration }], targetType: "taxRegistration", targetId: registration.id, newValue: registration };
    }

    case "taxRegistration.update": {
      const old = s.taxRegistration(c.registrationId);
      if (!old) return { errors: [{ code: "TAX_REGISTRATION_UNKNOWN", message: "No such registration", field: "registrationId" }] };
      const changes = (c.changes ?? {}) as Record<string, unknown>;
      const keys = Object.keys(changes);
      for (const k of keys) {
        if (REGISTRATION_CHANGEABLE.includes(k)) continue;
        fail("TAX_REGISTRATION_INVALID", k === "dueOn"
          ? "A registration's basis is fixed: end it, and register again from the day tax falls due the other way"
          // Tax already waiting is moved out of the account it waits in, and revaluation leaves alone the accounts registrations name (LED-9).
          : k === "notYetDueAccountId" ? "A registration's not-yet-due account is fixed: tax waiting in it is moved out of it when paid. End it, and register again with another account"
          : `A registration's ${k} is fixed; only its number, dates and filing frequency change`, k);
      }
      if (!keys.length) fail("TAX_REGISTRATION_INVALID", "Name what to change", "changes");
      if ("filingFrequency" in changes && !FILING_FREQUENCIES.includes(changes.filingFrequency as FilingFrequency)) {
        fail("TAX_REGISTRATION_INVALID", `A registration files ${FILING_FREQUENCIES.join(", ")}`, "filingFrequency");
      }
      if (errors.length) return { errors };
      const next: Record<string, unknown> = { ...old, version: old.version + 1 };
      // Left undefined or null, a number or an end date is removed.
      for (const k of keys) next[k] = changes[k] ?? undefined;
      const registration = compact(next as unknown as TaxRegistration);
      const problems = registrationProblems(s, registration);
      if (problems.length) return { errors: problems };
      return {
        changes: [{ kind: "taxRegistration", registration }], targetType: "taxRegistration", targetId: old.id,
        oldValue: recorded(old, keys), newValue: recorded(registration, keys),
      };
    }

    case "taxExemption.create": {
      const x = (c.exemption ?? {}) as Partial<TaxExemption>;
      if (typeof x.id !== "string" || !x.id) return { errors: [{ code: "TAX_EXEMPTION_INVALID", message: "An exemption needs an ID", field: "id" }] };
      if (s.taxExemption(x.id)) return { errors: [{ code: "TAX_EXEMPTION_EXISTS", message: "An exemption with this ID exists", field: "id" }] };
      if (!s.party(x.partyId ?? "")) fail("PARTY_UNKNOWN", "No such party", "partyId");
      if (!s.taxAuthority(x.authority ?? "")) fail("TAX_AUTHORITY_UNKNOWN", `No authority ${String(x.authority)}; add it first`, "authority");
      if (errors.length) return { errors };
      const exemption = compact<TaxExemption>({
        id: x.id, partyId: x.partyId!, authority: x.authority!, certificateNumber: x.certificateNumber!, validFrom: x.validFrom!, validTo: x.validTo ?? undefined, version: 1,
      });
      const problems = exemptionProblems(s, exemption);
      if (problems.length) return { errors: problems };
      return { changes: [{ kind: "taxExemption", exemption }], targetType: "taxExemption", targetId: exemption.id, newValue: exemption };
    }

    case "taxExemption.update": {
      const old = s.taxExemption(c.exemptionId);
      if (!old) return { errors: [{ code: "TAX_EXEMPTION_UNKNOWN", message: "No such exemption", field: "exemptionId" }] };
      const changes = (c.changes ?? {}) as Record<string, unknown>;
      const keys = Object.keys(changes);
      for (const k of keys) {
        if (!EXEMPTION_CHANGEABLE.includes(k)) fail("TAX_EXEMPTION_INVALID", `An exemption's ${k} is fixed; only its certificate number and dates change`, k);
      }
      if (!keys.length) fail("TAX_EXEMPTION_INVALID", "Name what to change", "changes");
      if (errors.length) return { errors };
      const next: Record<string, unknown> = { ...old, version: old.version + 1 };
      // Left undefined or null, the end is removed: it lasts.
      for (const k of keys) next[k] = changes[k] ?? undefined;
      const exemption = compact(next as unknown as TaxExemption);
      const problems = exemptionProblems(s, exemption);
      if (problems.length) return { errors: problems };
      return {
        changes: [{ kind: "taxExemption", exemption }], targetType: "taxExemption", targetId: old.id,
        oldValue: recorded(old, keys), newValue: recorded(exemption, keys),
      };
    }
  }
}

/** What taxExemption.update may change. */
const EXEMPTION_CHANGEABLE = ["certificateNumber", "validFrom", "validTo"];

/**
 * What an exemption must be, made or changed (DOC-22): a certificate number,
 * whole dates, an end no earlier than the day before it starts (that day
 * withdraws it), and no other exemption of its party from its authority in
 * force on any of its days.
 */
function exemptionProblems(s: LedgerSetup, x: TaxExemption): CommandError[] {
  const errors: CommandError[] = [];
  const bad = (message: string, field: string) => errors.push({ code: "TAX_EXEMPTION_INVALID", message, field });
  if (!isStorableText(x.certificateNumber, TAX_NAME_MAX)) bad(`An exemption names its certificate: plain text on one line, up to ${TAX_NAME_MAX} characters`, "certificateNumber");
  if (!isIsoDate(x.validFrom)) bad("An exemption starts on a calendar date, such as 2027-01-01", "validFrom");
  else if (x.validTo !== undefined && (!isIsoDate(x.validTo) || x.validTo < dayBefore(x.validFrom))) {
    bad(`An exemption lapses on a calendar date from ${dayBefore(x.validFrom)}, the day before it starts, which withdraws it`, "validTo");
  }
  if (errors.length) return errors;
  const clash = s.taxExemptions(x.partyId).find((y) => y.id !== x.id && y.authority === x.authority && !withdrawn(y) && !withdrawn(x)
    && y.validFrom <= (x.validTo ?? "9999-12-31") && x.validFrom <= (y.validTo ?? "9999-12-31"));
  if (clash) {
    errors.push({
      code: "TAX_EXEMPTION_OVERLAP", field: "validFrom",
      message: `The party is already exempt from ${x.authority} from ${clash.validFrom}${clash.validTo ? ` to ${clash.validTo}` : ""}; one exemption is in force on any day`,
    });
  }
  return errors;
}

/** The longest authority code and name kept. */
const TAX_CODE_MAX = 64;
const TAX_NAME_MAX = 200;
const TAX_LEVELS: readonly TaxAuthorityLevel[] = ["country", "state", "county", "city", "district"];
const FILING_FREQUENCIES: readonly FilingFrequency[] = ["monthly", "quarterly", "semiannual", "annual"];
/** What taxAuthority.update and taxRegistration.update may change. */
const AUTHORITY_CHANGEABLE = ["name", "level", "parent", "currency"];
const REGISTRATION_CHANGEABLE = ["number", "validFrom", "validTo", "filingFrequency"];

/**
 * What a registration must be, made or changed (LED-15): whole dates, an end
 * no earlier than the day before it starts (that day withdraws it), no other
 * registration of its entity and authority in force on any of its days, and
 * for tax due on payment an account of its own for the tax to wait in.
 */
function registrationProblems(s: LedgerSetup, r: TaxRegistration): CommandError[] {
  const errors: CommandError[] = [];
  const bad = (message: string, field: string) => errors.push({ code: "TAX_REGISTRATION_INVALID", message, field });
  if (r.number !== undefined && !isStorableText(r.number, TAX_NAME_MAX)) bad(`A registration number is plain text on one line, up to ${TAX_NAME_MAX} characters`, "number");
  if (!isIsoDate(r.validFrom)) bad("A registration starts on a calendar date, such as 2027-01-01", "validFrom");
  else if (r.validTo !== undefined && (!isIsoDate(r.validTo) || r.validTo < dayBefore(r.validFrom))) {
    bad(`A registration ends on a calendar date from ${dayBefore(r.validFrom)}, the day before it starts, which withdraws it`, "validTo");
  }
  if (r.dueOn === "payment") {
    const a = r.notYetDueAccountId === undefined ? undefined : s.account(r.notYetDueAccountId);
    if (!a || a.controlSubledger || a.statistical) bad("Tax due on payment waits in a not-yet-due account of its own, not a control account", "notYetDueAccountId");
    else {
      // Never an account a component it covers posts its due tax to: moving the tax would move nothing.
      const clash = componentsCovered(s, r.authority).find((x) => x.notYetDueAccountId === undefined && x.accountId === a.id);
      if (clash) bad(`${clash.name}'s tax posts to ${a.name}; tax not yet due waits in an account of its own`, "notYetDueAccountId");
    }
  } else if (r.notYetDueAccountId !== undefined) {
    bad("Only tax due on payment waits in a not-yet-due account", "notYetDueAccountId");
  }
  if (errors.length) return errors;
  const clash = s.taxRegistrations(r.entityId).find((x) => x.id !== r.id && x.authority === r.authority && !withdrawn(x) && !withdrawn(r)
    && x.validFrom <= (r.validTo ?? "9999-12-31") && r.validFrom <= (x.validTo ?? "9999-12-31"));
  if (clash) {
    errors.push({
      code: "TAX_REGISTRATION_OVERLAP", field: "validFrom",
      message: `The entity is already registered with ${r.authority} from ${clash.validFrom}${clash.validTo ? ` to ${clash.validTo}` : ""}; one registration is in force on any day`,
    });
  }
  return errors;
}

/** The taxable components whose tax a registration with an authority covers: the authority's own and those under it. */
function componentsCovered(s: LedgerSetup, authority: string): TaxComponent[] {
  return s.allTaxCodes().filter((t) => t.kind === "taxable").flatMap((t) => t.components)
    .filter((x) => authorityLineage(s, x.authority).includes(authority));
}

/** A record's fields as the audit log keeps them: one left out reads as null, so both stores keep the same value. */
function recorded(o: object, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((k) => [k, (o as Record<string, unknown>)[k] ?? null]));
}

/** A copy without the keys whose value is undefined, as both stores read a row back. */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** A year of periods with IDs derived from the calendar, year and number, so a retry builds the same rows. */
function periodsFor(cal: FiscalCalendar, year: { fiscalYear: number; start?: string | undefined; weeks?: 52 | 53 | undefined }): FiscalPeriod[] {
  const built = cal.kind === "monthly"
    ? buildMonthlyCalendar(cal.id, year.fiscalYear, cal.startMonth)
    : buildWeekCalendar(cal.id, cal.kind, { fiscalYear: year.fiscalYear, start: year.start!, weeks: year.weeks ?? 52 });
  return built.map((p) => ({ ...p, id: uuidFromHex(sha256Hex(`${cal.id}:${year.fiscalYear}:${p.number}`)) }));
}

function statusTarget(entityId: Id, periodId: Id, module: string, layerId: Id): string {
  return `${entityId}/${periodId}/${module}/${layerId}`;
}

/** The general ledger closes last, and no module reopens under a closed general ledger (CLS-1). */
function checkCloseOrder(
  s: LedgerSetup, entityId: Id, periodId: Id, module: string, layerId: Id, status: PeriodStatus,
  fail: (code: CommandError["code"], message: string, field?: string) => void,
): void {
  const others = s.periodStatuses(entityId, periodId, layerId).filter((x) => x.module !== module);
  if (module === "gl") {
    const stillOpen = others.filter((x) => rank(x.status) < rank(status) && x.status !== "not_yet_open");
    if (rank(status) >= rank("soft_closed") && stillOpen.length > 0) {
      fail("GL_CLOSES_LAST", `Close ${stillOpen.map((x) => x.module).join(", ")} first; the general ledger closes last`, "status");
    }
  } else {
    const gl = s.periodStatus(entityId, periodId, "gl", layerId);
    if (rank(gl) > rank(status) && gl !== "not_yet_open") {
      fail("MODULE_UNDER_CLOSED_GL", `The general ledger is ${gl.replace("_", "-")} for this period; reopen it first`, "status");
    }
  }
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function uuidFromHex(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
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
  // New lines on the account start from this code, when neither the item nor the party gives one (LED-16).
  if (a.defaultTaxCode !== undefined && !s.taxCodeExists(a.defaultTaxCode)) fail("TAX_CODE_UNKNOWN", `Unknown tax code ${a.defaultTaxCode}`, "defaultTaxCode");
  for (const dimId of Object.keys(a.dimensionRules ?? {})) {
    if (!s.dimension(dimId)) fail("DIMENSION_UNKNOWN", "A dimension rule names an unknown dimension", "dimensionRules");
  }
  for (const e of a.entityIds ?? []) {
    if (!s.entity(e)) fail("ENTITY_UNKNOWN", "An allowed entity doesn't exist", "entityIds");
  }
}

/** What a mileage rate is per (DOC-15). */
const MILEAGE_UNITS: readonly MileageUnit[] = ["mi", "km"];

/** An entity's mileage rates for one unit and currency: those that stand, and the last revision recorded on a date. */
function mileageSeries(s: LedgerSetup, entityId: Id, unit: MileageUnit, currency: string) {
  const rows = s.mileageRates(entityId).filter((x) => x.unit === unit && x.currency === currency);
  return {
    standing: standingMileageRates(rows),
    revisionOn: (from: IsoDate) => rows.filter((x) => x.from === from).reduce((m, x) => Math.max(m, x.revision), 0),
  };
}

function mileageTarget(r: MileageRate): string {
  return `${r.entityId}/${r.unit}/${r.currency}/${r.from}/${r.revision}`;
}

/**
 * Who may say whether an employee signs in (CTL-4, DOC-15). The link is what
 * stops the employee approving their own records, so it is recorded by someone
 * who manages access, and never by the person it names before or after the
 * change, nor by a login that person owns. `party.setSignIn` needs nothing
 * more; in a party command, which needs manage_parties, the same rule holds.
 * Removing the employee role changes it too. Anything else on the record is
 * the parties role's to change.
 */
function signInChangeProblems(s: LedgerSetup, old: Party | undefined, next: Party, actorId: Id): CommandError[] {
  const before = signInOf(old), after = signInOf(next);
  if (before === after) return [];
  const actor = s.principal(actorId);
  const named = [before, after].flatMap((x) => (x.startsWith("login:") ? [x.slice("login:".length)] : []));
  if (actor && named.some((id) => id === actor.id || id === actor.ownerPrincipalId)) {
    return [{ code: "SELF_APPROVAL", message: "Someone else records whether you sign in as an employee, and as which login", field: "roles" }];
  }
  if (!actor || !SIGN_IN_ROLES.some((role) => actor.roles.includes(role))) {
    return [{ code: "NOT_AUTHORIZED", message: `Recording whether an employee signs in needs the ${SIGN_IN_ROLES.join(" or ")} role`, field: "roles" }];
  }
  return [];
}

/** Who may record whether an employee signs in. */
const SIGN_IN_ROLES: readonly string[] = ["manage_access", "admin"];

/**
 * What an employee role's sign-in may be (CTL-4, DOC-15): a person of this
 * organization, or "no login" (true), on an employee role only, never both.
 * In a party command the field is the roles list; otherwise its own.
 */
function signInRoleProblems(s: LedgerSetup, r: PartyRole, inRoles: boolean): CommandError[] {
  const field = (own: string) => (inRoles ? "roles" : own);
  if (r.principalId === undefined && r.noSignIn === undefined) return [];
  if (r.noSignIn !== undefined && r.noSignIn !== true) {
    return [{ code: "PARTY_INVALID", message: "Record that an employee has no login as noSignIn: true, or leave it out", field: field("noSignIn") }];
  }
  if (r.role !== "employee") return [{ code: "PARTY_INVALID", message: "Only an employee role says whether the employee signs in", field: field("role") }];
  if (r.principalId !== undefined && r.noSignIn) return [{ code: "PARTY_INVALID", message: "An employee signs in as a person, or has no login: not both", field: field("noSignIn") }];
  if (r.principalId !== undefined && s.principal(r.principalId)?.kind !== "person") {
    return [{ code: "PRINCIPAL_UNKNOWN", message: "The employee signs in as a person of this organization", field: field("principalId") }];
  }
  return [];
}

/** An employee role's sign-in as the audit log keeps it: the login, and whether "no login" is recorded. Neither: unknown. */
function signInValue(r: PartyRole): { principalId: Id | null; noSignIn: boolean } {
  return { principalId: r.principalId ?? null, noSignIn: r.noSignIn === true };
}

/** The longest reason kept, as for a receipt reference (#99). */
const REASON_MAX = 500;
const REASON_INVALID = `A reason is plain text on one line, up to ${REASON_MAX} characters`;

/** A reason as given, trimmed: "" when none is given, null when it isn't text both stores can keep (CTL-6, #99). */
function reasonText(given: unknown): string | null {
  if (given === undefined || given === null) return "";
  if (typeof given !== "string") return null;
  const t = given.trim();
  return t === "" || isStorableText(t, REASON_MAX) ? t : null;
}

/** An employee role's sign-in, as one string: a login, none, or not yet said (also when there is no employee role). */
function signInOf(p: Party | undefined): string {
  const r = p?.roles.find((x) => x.role === "employee");
  return r?.principalId !== undefined ? `login:${r.principalId}` : r?.noSignIn ? "none" : "unknown";
}

/** A calendar date, such as 2026-12-03, that exists. */
function isIsoDate(d: unknown): d is IsoDate {
  if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = Date.parse(`${d}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().startsWith(d);
}

/** Who can be named a period's lock holder: they must be able to reopen it (CLS-2). */
const CAN_HOLD_LOCK: readonly string[] = ["close_periods", "admin"];

/** An app, API client, rule, system job or AI agent exists, but only a person can hold a period's lock (CLS-2, #98). */
const LOCK_HOLDER_NOT_PERSON = "Only a person can hold a period's lock, not an app, API client, rule, system job or AI agent";

/**
 * Whether text has a character that shows: not only white space, control and
 * format characters, or others that are drawn as nothing, such as a zero-width
 * space or a Hangul filler (#98).
 */
function hasVisibleText(text: string): boolean {
  return text.replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "") !== "";
}

const RANK: Record<PeriodStatus, number> = { not_yet_open: 0, open: 1, soft_closed: 2, closed: 3 };
function rank(s: PeriodStatus): number {
  return RANK[s];
}

/**
 * Tax-code components with their rates and recoverable shares in normalized
 * text ("0.06250" becomes "0.0625"), so every store holds the same strings
 * (LED-9). The commands store them this way, and a store applies it again
 * when it loads setup, for rows written before they did. Text that isn't a
 * decimal is left as it is.
 */
export function normalizeTaxComponents(components: readonly TaxComponent[]): TaxComponent[] {
  const norm = (text: string): string => {
    try { return normalizeDecimal(text); } catch { return text; }
  };
  return components.map((c) => {
    // A component stored before registrations (migration 0044) may still say whether its tax fell due on
    // payment. Its registration says so now, so both stores read it without that (LED-15).
    const { dueOn: _carriedOver, ...x } = c as TaxComponent & { dueOn?: unknown };
    return {
      ...x,
      rates: x.rates.map((r) => ({ ...r, rate: norm(r.rate) })),
      ...(x.recoverable !== undefined ? { recoverable: norm(x.recoverable) } : {}),
    };
  });
}

function checkComponents(s: LedgerSetup, kind: TaxCode["kind"], components: readonly TaxComponent[]): CommandError[] {
  const errors: CommandError[] = [];
  const fail = (message: string) => errors.push({ code: "TAX_CODE_INVALID", message, field: "components" });
  if ((kind === "taxable" || kind === "self_assessed") && components.length === 0) fail("A taxable code needs at least one component");
  if ((kind === "zero_rated" || kind === "exempt" || kind === "out_of_scope") && components.length > 0) fail(`A ${kind.replace("_", "-")} code charges no tax, so it has no components`);
  const ids = new Set<string>();
  for (const x of components) {
    if (!x.id || ids.has(x.id)) fail("Each component needs its own ID");
    ids.add(x.id);
    const a = s.account(x.accountId);
    if (!a) fail(`Component ${x.name}: unknown account`);
    else if (a.controlSubledger) fail(`Component ${x.name}: tax posts to a tax account, not a control account`);
    if (!x.rates.length) fail(`Component ${x.name}: give at least one dated rate`);
    let prev = "";
    for (const r of x.rates) {
      if (!isFraction(r.rate)) fail(`Component ${x.name}: a rate is a decimal fraction, such as 0.0625`);
      if (r.from <= prev) fail(`Component ${x.name}: rates are listed oldest first, one per date`);
      prev = r.from;
    }
    if (x.recoverable !== undefined && !isFraction(x.recoverable)) fail(`Component ${x.name}: the recoverable share is from 0 to 1`);
    // A component names an authority that exists (LED-15).
    if (!s.taxAuthority(x.authority)) {
      errors.push({ code: "TAX_AUTHORITY_UNKNOWN", message: `Component ${x.name}: no authority ${String(x.authority)}; add it first`, field: "components" });
    }
    // Whether tax falls due on payment is the registration's to say, never the component's.
    if ((x as { dueOn?: unknown }).dueOn !== undefined) {
      fail(`Component ${x.name}: whether its tax falls due on the invoice or on payment is set on the registration, not the component`);
    }
    if (x.notYetDueAccountId !== undefined) {
      const n = s.account(x.notYetDueAccountId);
      if (!n || n.controlSubledger || n.statistical || n.id === x.accountId) fail(`Component ${x.name}: tax not yet due waits in an account of its own, not a control account`);
      if (kind === "self_assessed") fail(`Component ${x.name}: self-assessed tax falls due on the invoice, so it has no not-yet-due account`);
    } else if (kind === "taxable" && a && s.taxRegistrations().some((r) => r.dueOn === "payment" && r.notYetDueAccountId === a.id && authorityLineage(s, x.authority).includes(r.authority))) {
      // Its due tax would post to where a registration covering it keeps tax not yet due: moving that tax would move nothing.
      fail(`Component ${x.name}: ${a.name} is where a registration keeps tax not yet due; post the tax elsewhere, or give the component a not-yet-due account of its own`);
    }
  }
  return errors;
}

/** What entity.update may change. */
const ENTITY_CHANGES = ["name", "roundingAccountId", "realizedFxAccountId", "unrealizedFxAccountId"] as const;

/**
 * An account the engine posts an entity's own lines to: its conversion
 * rounding, or its realized or unrealized currency differences (LED-9). Those lines carry
 * the entity's currency and no dimensions, so the account must take exactly
 * that, or every posting that needs it is refused for a reason that names
 * something else: an income or expense account that holds money, open to the
 * entity, not a parent, not retired or locked, needing no dimension, and in
 * the entity's currency if it is fixed to one. At setup any retirement or lock
 * date is refused, since the account must serve every day; at use (`on`, the
 * posting's date) only one that has taken effect.
 */
export function engineAccountProblem(s: LedgerSetup, entity: Pick<Entity, "id" | "functionalCurrency">, a: Account, on?: IsoDate): string | undefined {
  return a.controlSubledger || a.statistical || (a.type !== "revenue" && a.type !== "expense") ? "must be an income or expense account that holds money"
    : s.accountHasChildren(a.id) ? "can't be a parent account"
    : a.entityIds && !a.entityIds.includes(entity.id) ? "must be open to this entity"
    : a.activeTo !== undefined && (on === undefined || on > a.activeTo) ? "can't be an account that is retired or set to retire"
    : a.lockedFrom !== undefined && (on === undefined || on >= a.lockedFrom) ? "can't be a locked account"
    : Object.values(a.dimensionRules).includes("required") ? "can't require a dimension: the engine's line carries none"
    : a.fixedCurrency !== undefined && a.fixedCurrency !== entity.functionalCurrency ? `must take ${entity.functionalCurrency}, the entity's currency`
    : undefined;
}

function checkEngineAccount(
  s: LedgerSetup, entity: Pick<Entity, "id" | "functionalCurrency">, accountId: Id | undefined,
  field: "roundingAccountId" | "realizedFxAccountId" | "unrealizedFxAccountId",
  fail: (code: CommandError["code"], message: string, field?: string) => void,
): void {
  if (accountId === undefined) return;
  const what = field === "roundingAccountId" ? "rounding" : field === "realizedFxAccountId" ? "realized currency gain and loss" : "unrealized currency gain and loss";
  const a = s.account(accountId);
  if (!a) return fail("ACCOUNT_UNKNOWN", `The ${what} account doesn't exist`, field);
  const problem = engineAccountProblem(s, entity, a);
  if (problem) fail("ACCOUNT_INVALID", `The ${what} account ${problem}`, field);
}

function pick<T extends object>(o: T, keys: string[]): Partial<T> {
  return Object.fromEntries(keys.map((k) => [k, (o as Record<string, unknown>)[k]])) as Partial<T>;
}

function dayBefore(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
