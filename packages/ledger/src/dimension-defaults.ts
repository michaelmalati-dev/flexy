// Dimension defaults (DIM-3, DIM-5): values a new document line starts from
// when nothing earlier in the order fills them. An account carries defaults
// for every entity, and may carry its own for one entity, which come first. A
// person carries their own, after the account's (documents design, "Where a
// value comes from", source 4). Each set is replaced whole by an audited
// command (CTL-6); setting a set to no values removes it.

import type { CommandError, Id, SetupChange } from "./model";
import type { LedgerSetup } from "./store";

/** One set of defaults: an account's (for every entity, or for one), or a person's. */
export interface DimensionDefaults {
  accountId?: Id | undefined;
  /** With an account only: these defaults are for this entity, and come before the account's own. */
  entityId?: Id | undefined;
  principalId?: Id | undefined;
  /** Dimension ID → value ID. */
  values: Readonly<Record<Id, Id>>;
}

export type DimensionDefaultsCommand = {
  type: "dimensionDefaults.set";
  accountId?: Id | undefined;
  entityId?: Id | undefined;
  principalId?: Id | undefined;
  /** The whole set: dimensions left out have no default here. Empty removes the set. */
  values: Readonly<Record<Id, Id>>;
};

export type DimensionDefaultsChange = { kind: "dimensionDefaults"; defaults: DimensionDefaults };

export type DimensionDefaultsErrorCode = "DIMENSION_DEFAULTS_INVALID" | "DIMENSION_NOT_ALLOWED";

/** Who may set a person's own defaults, besides that person. An account's need manage_chart, as its rules do. */
const PERSON_DEFAULT_ROLES: readonly string[] = ["manage_access", "admin"];

/** The defaults for a line on this account in this entity: the entity's own first, then the account's for every entity. */
export function accountDimensionDefaults(s: Pick<LedgerSetup, "dimensionDefaults">, accountId: Id, entityId: Id): Record<Id, Id> {
  const sets = s.dimensionDefaults().filter((d) => d.accountId === accountId && (d.entityId === undefined || d.entityId === entityId));
  const out: Record<Id, Id> = {};
  for (const d of [...sets].sort((a, b) => (a.entityId === undefined ? 1 : 0) - (b.entityId === undefined ? 1 : 0))) {
    for (const [dim, value] of Object.entries(d.values)) if (!(dim in out)) out[dim] = value;
  }
  return out;
}

/** A person's own defaults. */
export function personDimensionDefaults(s: Pick<LedgerSetup, "dimensionDefaults">, principalId: Id): Record<Id, Id> {
  return { ...(s.dimensionDefaults().find((d) => d.principalId === principalId)?.values ?? {}) };
}

/** Checks a set of defaults against setup and works out the row it writes. */
export function decideDimensionDefaults(s: LedgerSetup, c: DimensionDefaultsCommand, actorId: Id): {
  changes: SetupChange[]; targetType: string; targetId: string; oldValue?: unknown; newValue?: unknown;
} | { errors: CommandError[] } {
  const errors: CommandError[] = [];
  const fail = (code: CommandError["code"], message: string, field?: string) => errors.push({ code, message, field });
  const actor = s.principal(actorId);
  const forAccount = c.accountId !== undefined;
  if (forAccount === (c.principalId !== undefined)) {
    return { errors: [{ code: "DIMENSION_DEFAULTS_INVALID", message: "Defaults belong to an account or to a person: name one", field: "accountId" }] };
  }
  if (!forAccount && c.entityId !== undefined) fail("DIMENSION_DEFAULTS_INVALID", "A person's defaults are for every entity", "entityId");
  const account = forAccount ? s.account(c.accountId!) : undefined;
  if (forAccount) {
    if (!account) fail("ACCOUNT_UNKNOWN", "No such account", "accountId");
    // An account's defaults are chart setup, as its dimension rules are (DIM-3).
    else if (!actor?.roles.some((r) => r === "manage_chart" || r === "admin")) fail("NOT_AUTHORIZED", "Changing an account's defaults needs the manage_chart role");
    if (c.entityId !== undefined && !s.entity(c.entityId)) fail("ENTITY_UNKNOWN", "No such entity", "entityId");
  } else {
    const person = s.principal(c.principalId!);
    if (person?.kind !== "person") fail("PRINCIPAL_UNKNOWN", "Defaults belong to a person of this organization", "principalId");
    // People set their own; someone who manages access sets anyone's.
    else if (person.id !== actorId && !actor?.roles.some((r) => PERSON_DEFAULT_ROLES.includes(r))) {
      fail("NOT_AUTHORIZED", `Setting someone else's defaults needs the ${PERSON_DEFAULT_ROLES.join(" or ")} role`);
    }
  }
  const values = c.values && typeof c.values === "object" && !Array.isArray(c.values) ? c.values : undefined;
  if (!values) fail("DIMENSION_DEFAULTS_INVALID", "Defaults are dimension IDs with a value each", "values");
  for (const [dim, valueId] of Object.entries(values ?? {})) {
    const value = typeof valueId === "string" ? s.dimensionValue(valueId) : undefined;
    if (!s.dimension(dim)) fail("DIMENSION_UNKNOWN", "A default names an unknown dimension", `values.${dim}`);
    else if (!value || value.dimensionId !== dim) fail("DIMENSION_VALUE_UNKNOWN", "A default's value isn't one of its dimension's", `values.${dim}`);
    else if (!value.acceptsPostings) fail("DIMENSION_DEFAULTS_INVALID", `${value.name} takes no postings, so it can't be a default`, `values.${dim}`);
    else if (account?.dimensionRules[dim] === "not_allowed") fail("DIMENSION_NOT_ALLOWED", `Account ${account.code} takes no ${s.dimension(dim)!.name}`, `values.${dim}`);
  }
  if (errors.length) return { errors };
  const defaults: DimensionDefaults = {
    ...(forAccount ? { accountId: c.accountId } : { principalId: c.principalId }),
    ...(c.entityId !== undefined ? { entityId: c.entityId } : {}),
    values: { ...values },
  };
  const old = s.dimensionDefaults().find((d) => d.accountId === defaults.accountId && d.entityId === defaults.entityId && d.principalId === defaults.principalId);
  const targetId = forAccount ? `account/${c.accountId}${c.entityId !== undefined ? `/${c.entityId}` : ""}` : `person/${c.principalId}`;
  return {
    changes: [{ kind: "dimensionDefaults", defaults }],
    targetType: "dimensionDefaults", targetId, oldValue: old?.values ?? {}, newValue: defaults.values,
  };
}
