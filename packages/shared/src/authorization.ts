import { ROLES, type Role } from "./roles.js";

// The authorization module of ADR 0004 (authorization foundation, stop 1; the matrix approved as decision D3, note N297).
// Three things live here and nowhere else:
//   1. the permissions and the role-to-permission matrix, as data;
//   2. `authorize`, the one function every permission check goes through (ADR 0004 rule 1);
//   3. the role-assignment rules (ADR 0004 rule 4), as pure functions beside the matrix.
// This is the only file outside the tests where a role may be compared by name: the lint rule `authz:role-name`
// (eslint-rules/role-name.js) bans it everywhere else. Everything here denies by default (ADR 0004 rule 2): an unknown
// role, an unknown permission or a permission the matrix does not list is a "no", never an exception.

/**
 * Every permission, `resource:action` with an optional scope (ADR 0004 rule 3). `project:update:own` is the only scoped
 * pair, and the only resource-dependent rule. A list or bulk endpoint uses an unscoped or `:any` permission only (rule 9).
 */
export const PERMISSIONS = [
  "project:read",
  "project:create",
  "project:update:any",
  "project:update:own",
  "project:delete",
  "member:read",
  // D13 (orgs-and-invites stop 5, the ADR 0004 amendment of 2026-11-24): members' email addresses, for the roles that manage members.
  "member:read_email",
  "member:update_role",
  "member:remove",
  "member:leave",
  "invitation:read",
  "invitation:create",
  "invitation:revoke",
  "settings:read",
  "settings:update",
  // D10 (the same amendment): the caller's own membership and permissions (GET …/membership), for every role.
  "organization:read",
  "organization:delete",
  "billing:manage",
  "audit:read",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export type PermissionMatrix = Readonly<Record<Role, readonly Permission[]>>;

/**
 * The approved matrix (D3, the table in the brief's "Authorization foundation decision notes" and in the ADR 0004
 * amendment of 2026-11-17). A role lists only what it holds directly: the owner and the admin hold
 * `project:update:any`, which satisfies `project:update:own`, so they do not list the `:own` one. Frozen to the last
 * array, so no code can add a permission at run time.
 */
export const PERMISSION_MATRIX: PermissionMatrix = deepFreeze({
  owner: [
    "project:read",
    "project:create",
    "project:update:any",
    "project:delete",
    "member:read",
    "member:read_email",
    "member:update_role",
    "member:remove",
    "member:leave",
    "invitation:read",
    "invitation:create",
    "invitation:revoke",
    "settings:read",
    "settings:update",
    "organization:read",
    "organization:delete",
    "billing:manage",
    "audit:read",
  ],
  admin: [
    "project:read",
    "project:create",
    "project:update:any",
    "project:delete",
    "member:read",
    "member:read_email",
    "member:update_role",
    "member:remove",
    "member:leave",
    "invitation:read",
    "invitation:create",
    "invitation:revoke",
    "settings:read",
    "settings:update",
    "organization:read",
    "audit:read",
  ],
  member: [
    "project:read",
    "project:create",
    "project:update:own",
    "member:read",
    "member:leave",
    "organization:read",
  ],
  viewer: ["project:read", "member:read", "member:leave", "organization:read"],
});

/** Who is asking: the member's user id and the role read from their membership on this request (ADR 0002, 0003). */
export interface Actor {
  readonly userId: string;
  readonly role: Role;
}

/** What an `:own` check compares: the resource's creator (`projects.created_by_user_id`, ADR 0004 rule 8). */
export interface OwnedResource {
  readonly createdByUserId: string;
}

export type Authorize = (actor: Actor, permission: Permission, resource?: OwnedResource) => boolean;

const OWN_SUFFIX = ":own";
const ANY_SUFFIX = ":any";

/**
 * Builds an `authorize` over a matrix. The application uses the one built from `PERMISSION_MATRIX`; a test builds one
 * over a hand-made matrix (an empty permission set). Moving to roles in tables (ADR 0004 option B) would change only
 * where this matrix comes from, not the callers.
 *
 * The rules, in order:
 * - an unknown role or an unknown permission: denied (an own-property check, so `__proto__` or `constructor` is unknown);
 * - an unscoped or `:any` permission: allowed if the role lists it; a resource passed with it is ignored;
 * - an `:own` permission: denied without a resource, **whatever the role** (ADR 0004 rule 3: the caller must load the
 *   resource first); otherwise allowed if the role lists the `:any` twin, or lists the `:own` one and the resource's
 *   creator is the actor (both non-empty strings, compared exactly).
 */
export function createAuthorizer(matrix: PermissionMatrix): Authorize {
  const held = grantsByRole(matrix);
  const known = new Set<string>(PERMISSIONS);

  return (actor, permission, resource) => {
    if (!known.has(permission)) return false;
    const grants = held.get(actor.role);
    if (grants === undefined) return false;

    if (!permission.endsWith(OWN_SUFFIX)) return grants.has(permission);

    if (resource === undefined || resource === null) return false;
    if (grants.has(permission.slice(0, -OWN_SUFFIX.length) + ANY_SUFFIX)) return true;
    return (
      grants.has(permission) &&
      typeof actor.userId === "string" &&
      actor.userId !== "" &&
      typeof resource.createdByUserId === "string" &&
      resource.createdByUserId === actor.userId
    );
  };
}

/** The one authorization function (ADR 0004 rule 1). */
export const authorize: Authorize = createAuthorizer(PERMISSION_MATRIX);

/** What each known role of a matrix lists, read with an own-property check (so `__proto__` lists nothing). */
function grantsByRole(matrix: PermissionMatrix): Map<string, ReadonlySet<string>> {
  const held = new Map<string, ReadonlySet<string>>();
  for (const role of ROLES) {
    if (Object.hasOwn(matrix, role)) held.set(role, new Set(matrix[role]));
  }
  return held;
}

export type HoldsAtSomeScope = (role: Role, permission: Permission) => boolean;

/**
 * "May this role hold this permission at ANY scope?" The organization group asks this, and not `authorize`, on a route
 * that declares `ownership: "resource"` (authorization foundation stop 2, decision D5). `authorize` with no resource
 * denies an `:own` permission to every role (ADR 0004 rule 3), so it cannot be the gate before the resource is loaded:
 * it would refuse the member who created the project. This answers the earlier, weaker question, and the handler then
 * asks `authorize(context, permission, resource)` with the row it loaded.
 *
 * NOT an authorization decision on its own: for an `:own` permission a `true` here means "possibly, depending on the
 * resource". The rules: an unknown role or permission is `false`; a permission the role lists is `true`; an `:own`
 * permission is also `true` when the role lists its `:any` twin. Nothing else.
 */
export function createHoldsAtSomeScope(matrix: PermissionMatrix): HoldsAtSomeScope {
  const held = grantsByRole(matrix);
  const known = new Set<string>(PERMISSIONS);
  return (role, permission) => {
    if (!known.has(permission)) return false;
    const grants = held.get(role);
    if (grants === undefined) return false;
    if (grants.has(permission)) return true;
    return (
      permission.endsWith(OWN_SUFFIX) &&
      grants.has(permission.slice(0, -OWN_SUFFIX.length) + ANY_SUFFIX)
    );
  };
}

/** The scope-free gate of an own-scoped route (see `createHoldsAtSomeScope`). */
export const holdsAtSomeScope: HoldsAtSomeScope = createHoldsAtSomeScope(PERMISSION_MATRIX);

// ---------------------------------------------------------------------------------------------------------------------
// The role-assignment rules (ADR 0004 rule 4 and its confirmed defaults, approved with the matrix):
// - an admin acts only on members and viewers, and grants only `member` or `viewer`;
// - only an owner grants, revokes or changes `owner` (and acts on admins);
// - nobody grants a role above their own.
// Each function first asks the matrix for the permission of the action, so a role without it is refused here too. The
// last-owner rule (ADR 0002) needs the organization's data and is enforced in the orgs-and-invites step, not here.
// ---------------------------------------------------------------------------------------------------------------------

/** What one role may do to others' roles. */
export interface AssignmentReach {
  /** The roles whose holders (or whose pending invitations) this role may act on. */
  readonly actsOn: readonly Role[];
  /** The roles this role may give, by invitation or by a role change. */
  readonly grants: readonly Role[];
}

export type RoleAssignmentTable = Readonly<Record<Role, AssignmentReach>>;

/** The approved reach of each role (the † rows of the matrix). Frozen like the matrix. */
export const ROLE_ASSIGNMENT: RoleAssignmentTable = deepFreeze({
  owner: { actsOn: [...ROLES], grants: [...ROLES] },
  admin: { actsOn: ["member", "viewer"], grants: ["member", "viewer"] },
  member: { actsOn: [], grants: [] },
  viewer: { actsOn: [], grants: [] },
});

export interface RoleAssignmentRules {
  /** Invite someone to join with `invitedRole` (`invitation:create`). */
  mayInvite(actorRole: Role, invitedRole: Role): boolean;
  /** Revoke a pending invitation for `invitedRole` (`invitation:revoke`): only one the actor may act on. */
  mayRevokeInvitation(actorRole: Role, invitedRole: Role): boolean;
  /** Change a member from `currentRole` to `newRole` (`member:update_role`): act on the current role, grant the new one. */
  mayChangeRole(actorRole: Role, currentRole: Role, newRole: Role): boolean;
  /** Remove a member who holds `targetRole` (`member:remove`). Leaving oneself is `member:leave`, a separate action. */
  mayRemoveMember(actorRole: Role, targetRole: Role): boolean;
}

/** 0 is the most powerful (owner), 3 the least (viewer); -1 for an unknown role. */
function rank(role: string): number {
  return (ROLES as readonly string[]).indexOf(role);
}

/**
 * Builds the four rules over a reach table and the matrix. The application uses the ones built from `ROLE_ASSIGNMENT`
 * and `PERMISSION_MATRIX`; a test builds them over an over-granting table to prove the rank check below holds on its
 * own. **The rank check is independent of the table:** nobody acts on, or grants, a role above their own, even if the
 * table says they may (ADR 0004 rule 4).
 */
export function createRoleAssignmentRules(
  table: RoleAssignmentTable,
  matrix: PermissionMatrix = PERMISSION_MATRIX,
): RoleAssignmentRules {
  const reachOf = (role: string): AssignmentReach | undefined =>
    rank(role) !== -1 && Object.hasOwn(table, role) ? table[role as Role] : undefined;
  const holds = (role: string, permission: Permission): boolean =>
    rank(role) !== -1 && Object.hasOwn(matrix, role) && matrix[role as Role].includes(permission);
  const notAbove = (actor: string, other: string): boolean =>
    rank(other) !== -1 && rank(actor) !== -1 && rank(other) >= rank(actor);
  const mayActOn = (actor: string, target: string): boolean =>
    notAbove(actor, target) && (reachOf(actor)?.actsOn.includes(target as Role) ?? false);
  const mayGrant = (actor: string, role: string): boolean =>
    notAbove(actor, role) && (reachOf(actor)?.grants.includes(role as Role) ?? false);

  return {
    mayInvite: (actorRole, invitedRole) =>
      holds(actorRole, "invitation:create") && mayGrant(actorRole, invitedRole),
    mayRevokeInvitation: (actorRole, invitedRole) =>
      holds(actorRole, "invitation:revoke") && mayActOn(actorRole, invitedRole),
    mayChangeRole: (actorRole, currentRole, newRole) =>
      holds(actorRole, "member:update_role") &&
      mayActOn(actorRole, currentRole) &&
      mayGrant(actorRole, newRole),
    mayRemoveMember: (actorRole, targetRole) =>
      holds(actorRole, "member:remove") && mayActOn(actorRole, targetRole),
  };
}

export const { mayInvite, mayRevokeInvitation, mayChangeRole, mayRemoveMember } =
  createRoleAssignmentRules(ROLE_ASSIGNMENT);

// ---------------------------------------------------------------------------------------------------------------------
// The last-owner rule (ADR 0002 rule 9; ADR 0014 D5, orgs-and-invites stop 3). The data layer counts the organization's
// owners under the organization lock and asks this function; it lives here because it compares role names, which only
// this module may do (the role-name lint ban).
// ---------------------------------------------------------------------------------------------------------------------

/** The role the last-owner rule counts. The data layer counts the rows that hold it; it compares nothing itself. */
export const OWNER_ROLE: Role = "owner";

/**
 * True when a change would leave the organization with no owner: the member holds `owner`, there is no other owner
 * (`ownerCount` counts this member too), and the change takes the role away (`newRole` is any other role, or null for a
 * removal or a member leaving). A change that keeps `owner`, or a member who is not an owner, never trips it.
 */
export function removesLastOwner(
  targetRole: Role,
  newRole: Role | null,
  ownerCount: number,
): boolean {
  return targetRole === OWNER_ROLE && newRole !== OWNER_ROLE && ownerCount <= 1;
}

/**
 * How many of these roles are the owner's (orgs-and-invites stop 6b): what the member list view gives `removesLastOwner`, so the
 * comparison of a role name stays in this module (the role-name lint ban).
 */
export function countOwners(roles: readonly Role[]): number {
  return roles.filter((role) => role === OWNER_ROLE).length;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}
