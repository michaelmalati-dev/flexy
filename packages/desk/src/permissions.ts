// What each role may do, and which records a login may see. The screens and the
// API both ask here, so there is one list. A client login is always limited to
// its own company (the party it was created for); the team's internal notes are
// never visible to a client.

export const STAFF_ROLES = ["owner", "partner", "member", "viewer"] as const;
export const CLIENT_ROLES = ["client_admin", "client_user", "client_viewer"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
export type ClientRole = (typeof CLIENT_ROLES)[number];
export type DeskRole = StaffRole | ClientRole;

export type Action =
  | "work:view" | "work:edit"
  | "tickets:view_all" | "tickets:reply" | "tickets:internal_notes"
  | "time:track" | "time:approve"
  | "plan:view" | "plan:edit" | "updates:publish" | "ideas:decide" | "customers:edit"
  | "books:view" | "books:draft" | "books:post" | "books:approve_bill"
  | "access:manage"
  | "portal:view_own" | "portal:create_ticket" | "portal:reply" | "portal:manage_users";

const STAFF_VIEW: Action[] = ["work:view", "tickets:view_all", "plan:view", "books:view"];
const STAFF_MEMBER: Action[] = [...STAFF_VIEW, "work:edit", "tickets:reply", "tickets:internal_notes", "time:track", "plan:edit", "books:draft"];
const STAFF_PARTNER: Action[] = [...STAFF_MEMBER, "time:approve", "updates:publish", "ideas:decide", "books:post", "books:approve_bill", "customers:edit"];

const GRANTS: Record<DeskRole, readonly Action[]> = {
  viewer: STAFF_VIEW,
  member: STAFF_MEMBER,
  partner: STAFF_PARTNER,
  owner: [...STAFF_PARTNER, "access:manage"],
  client_viewer: ["portal:view_own"],
  client_user: ["portal:view_own", "portal:create_ticket", "portal:reply"],
  client_admin: ["portal:view_own", "portal:create_ticket", "portal:reply", "portal:manage_users"],
};

/** Every action a role may take, for the screens to show or hide menus. */
export function actionsOf(actor: Actor): Action[] {
  return [...GRANTS[actor.role]];
}

/** Every role with what it may do, for the Roles and security screen. */
export function roleMatrix(): { role: DeskRole; kind: "staff" | "client"; actions: Action[] }[] {
  return ([...STAFF_ROLES, ...CLIENT_ROLES] as DeskRole[]).map((role) => ({
    role, kind: (STAFF_ROLES as readonly string[]).includes(role) ? "staff" : "client", actions: [...GRANTS[role]],
  }));
}

export interface Actor {
  kind: "staff" | "client";
  role: DeskRole;
  partyId: string | null;
}

export function can(actor: Actor, action: Action): boolean {
  return GRANTS[actor.role].includes(action);
}

/** Which customer companies' records the actor may see. */
export type Scope = { kind: "all" } | { kind: "party"; partyId: string };

export function scopeOf(actor: Actor): Scope {
  if (actor.kind === "staff") return { kind: "all" };
  if (!actor.partyId) throw new Error("A client login has no company");
  return { kind: "party", partyId: actor.partyId };
}

export function canSeeParty(actor: Actor, partyId: string): boolean {
  const scope = scopeOf(actor);
  return scope.kind === "all" || scope.partyId === partyId;
}

/** Roles a person holding `actor` may hand out. Nobody grants more than they hold. */
export function grantableRoles(actor: Actor): DeskRole[] {
  if (actor.kind === "staff" && can(actor, "access:manage")) return [...STAFF_ROLES, ...CLIENT_ROLES];
  if (actor.kind === "client" && can(actor, "portal:manage_users")) return [...CLIENT_ROLES];
  return [];
}
