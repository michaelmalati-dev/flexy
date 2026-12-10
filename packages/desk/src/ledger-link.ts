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
import type { CommandEngine, Id, LedgerStore } from "@flexy/ledger";
import { DeskAuthError } from "./auth";

export const DESK_APP_NAME = "Taper Desk";
/** What the app principal may do: create people, and manage customers. */
export const DESK_APP_ROLES = ["manage_access", "manage_parties"];
/** What a desk team login may do in the ledger today. Customers only. */
export const DESK_PERSON_ROLES = ["manage_parties"];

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

/** Makes sure this login has its ledger person, so a command can run as them. */
export async function ensurePerson(link: LedgerLink, user: { id: string; name: string }): Promise<void> {
  const setup = await link.store.setup();
  const have = setup.principal(user.id);
  if (have) {
    if (have.kind !== "person") throw new DeskAuthError("NOT_CONFIGURED", "This login's ledger identity isn't a person.");
    return;
  }
  const app = await appPrincipalId(link.store);
  if (!app) throw new DeskAuthError("NOT_CONFIGURED", "Desk isn't linked to the ledger yet. Run server/link-ledger.ts once for this organization.");
  const r = await link.commands.execute({
    key: `desk-person-${user.id}`, keyScope: "natural", principalId: app,
    command: { type: "principal.create", principal: { id: user.id, kind: "person", name: user.name, roles: DESK_PERSON_ROLES } },
  });
  if (r.status !== "done") throw new DeskAuthError("NOT_CONFIGURED", "Couldn't set up this login in the ledger.");
}
