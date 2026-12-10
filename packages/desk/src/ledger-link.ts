// How Desk writes to the ledger. A customer is a ledger party, so creating or
// changing one is a ledger command (party.create, party.update), never an
// insert from here. Each command runs as the person who asked: every desk team
// login has a ledger principal with the same ID, made the first time they write,
// so the ledger's audit chain names who changed what.
//
// Making those principals takes one ledger principal for Desk itself ("Taper
// Desk", kind app), which holds the roles to create people and nothing else of
// consequence. `ensureDeskApp` makes it, run once per organization from the
// setup scripts by someone with the admin role.

import { randomUUID } from "node:crypto";
import { appTransaction, type SqlPool } from "@flexy/db";
import type { CommandEngine, Id, LedgerStore } from "@flexy/ledger";
import { DeskAuthError } from "./auth";
import { can, type DeskRole } from "./permissions";

export const DESK_APP_NAME = "Taper Desk";
/** What the app principal may do: create people, and manage customers. */
export const DESK_APP_ROLES = ["manage_access", "manage_parties"];
/**
 * What a partner's or owner's ledger person may do: customers and suppliers,
 * and the mileage rate (Settings). Members and viewers hold nothing.
 */
export const DESK_PERSON_ROLES = ["manage_parties", "manage_rates", "close_periods"];

/** Who a desk login is, as far as its ledger roles go. Without a role, its roles are left as they are. */
export interface LedgerPersonOf { id: string; name: string; kind?: "staff" | "client"; role?: DeskRole; status?: string }

/**
 * The ledger roles a desk login's person should hold (decision 30 in the
 * status doc): customers and suppliers for an active partner or owner, nothing
 * for anyone else. A demoted or disabled login loses them when it changes.
 */
export function ledgerRolesFor(user: LedgerPersonOf): string[] {
  if (user.kind !== "staff" || !user.role || (user.status ?? "active") !== "active") return [];
  const actor = { kind: "staff" as const, role: user.role, partyId: null };
  return can(actor, "customers:edit") || can(actor, "books:post") ? [...DESK_PERSON_ROLES] : [];
}
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

export interface LedgerLink {
  store: LedgerStore;
  commands: CommandEngine;
}

export async function appPrincipalId(store: LedgerStore): Promise<Id | undefined> {
  return (await store.setup()).principals().find((p) => p.kind === "app" && p.name === DESK_APP_NAME)?.id;
}

/** Makes the Desk app principal if the organization lacks one; returns its ID. Needs an admin person to exist. */
export async function ensureDeskApp(link: LedgerLink): Promise<Id> {
  const existing = await appPrincipalId(link.store);
  if (existing) return existing;
  const admin = (await link.store.setup()).principals().find((p) => p.kind === "person" && p.roles.includes("admin"));
  if (!admin) throw new Error("This organization has no admin person to create the Desk app principal.");
  const result = await link.commands.execute({
    key: "desk-app-principal", keyScope: "natural", principalId: admin.id,
    command: { type: "principal.create", principal: { id: randomUUID(), kind: "app", name: DESK_APP_NAME, roles: DESK_APP_ROLES } },
  });
  if (result.status !== "done") throw new Error(`Could not create the Desk app principal: ${JSON.stringify(result.errors)}`);
  const made = await appPrincipalId(link.store);
  if (!made) throw new Error("The Desk app principal was not created.");
  return made;
}

/**
 * Makes sure this login has its ledger person, so a command can run as them,
 * and, when its role is known, that the person holds the roles that role gets.
 */
export async function ensurePerson(link: LedgerLink, user: LedgerPersonOf): Promise<void> {
  const setup = await link.store.setup();
  const have = setup.principal(user.id);
  if (have) {
    if (have.kind !== "person") throw new DeskAuthError("NOT_CONFIGURED", "This login's ledger identity isn't a person.");
    if (user.role) await syncPersonRoles(link, user);
    return;
  }
  const app = await appPrincipalId(link.store);
  if (!app) throw new DeskAuthError("NOT_CONFIGURED", "Desk isn't linked to the ledger yet. Run server/link-ledger.ts once for this organization.");
  const r = await link.commands.execute({
    key: `desk-person-${user.id}`, keyScope: "natural", principalId: app,
    command: { type: "principal.create", principal: { id: user.id, kind: "person", name: user.name, roles: user.role ? ledgerRolesFor(user) : [] } },
  });
  if (r.status !== "done") throw new DeskAuthError("NOT_CONFIGURED", "Couldn't set up this login in the ledger.");
  if (user.role) await syncPersonRoles(link, user); // a person made earlier with other roles under the same key
}

/**
 * Sets a login's ledger person to the roles its desk role gets, as the Desk
 * app principal, when they differ. A login with no ledger person yet is left
 * alone; it gets one, with the right roles, the first time it writes.
 */
export async function syncPersonRoles(link: LedgerLink, user: LedgerPersonOf): Promise<void> {
  const setup = await link.store.setup();
  const have = setup.principal(user.id);
  if (!have || have.kind !== "person") return;
  const want = ledgerRolesFor(user);
  if (same(have.roles, want)) return;
  const app = await appPrincipalId(link.store);
  if (!app) throw new DeskAuthError("NOT_CONFIGURED", "Desk isn't linked to the ledger yet. Run server/link-ledger.ts once for this organization.");
  // Each change has its own key: the same login can lose and regain a role more than once.
  const r = await link.commands.execute({
    key: `desk-person-roles-${user.id}-${randomUUID()}`, keyScope: "natural", principalId: app,
    command: { type: "principal.setRoles", principalId: user.id, roles: want },
  });
  if (r.status !== "done") throw new DeskAuthError("NOT_CONFIGURED", "Couldn't update this login's roles in the ledger.");
}

/** Brings every team login's ledger person in line with its desk role. Run by link-ledger.ts. */
export async function syncAllPeople(link: LedgerLink, pool: SqlPool, orgId: string): Promise<number> {
  const users = await appTransaction(pool, orgId, async (c) => {
    await c.query("select set_config('app.desk_scope', 'staff', true)");
    return (await c.query("select id, name, kind, role, status from desk_user where kind = 'staff'")).rows;
  }, { readOnly: true });
  let changed = 0;
  for (const u of users) {
    const before = (await link.store.setup()).principal(String(u.id))?.roles ?? null;
    await syncPersonRoles(link, { id: String(u.id), name: String(u.name), kind: "staff", role: u.role as DeskRole, status: String(u.status) });
    const after = (await link.store.setup()).principal(String(u.id))?.roles ?? null;
    if (before && after && !same(before, after)) changed++;
  }
  return changed;
}
