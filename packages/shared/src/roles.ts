import { z } from "zod";

/**
 * The four roles of an organization member, from the most to the least powerful (ADR 0004). The role lives
 * on the membership, never on the user (ADR 0002 rule 3). This list is the single source: the database
 * CHECK constraint `memberships_role_check` is built from it by packages/db and a test compares the two, so
 * a fifth role cannot exist in the code and not in the database, or the other way round (ADR 0004 rule 7).
 * The permission matrix, `authorize` and the role-assignment rules are in authorization.ts (authorization foundation,
 * stop 1); eslint-rules/role-name.js keeps a copy of this list for the role-name lint ban, and a test compares the two.
 */
export const ROLES = ["owner", "admin", "member", "viewer"] as const;

export type Role = (typeof ROLES)[number];

/**
 * The roles an invitation may grant (ADR 0014 D4): every role but the owner. A leaked or forwarded link must never make
 * anyone an owner; an owner is made by promoting an existing member. The single source of the database CHECK
 * `invitations_role_check` (packages/db builds it from this list and a test compares the two). Written as a list, not
 * filtered from ROLES by name: a role is compared by name only inside authorization.ts (the role-name lint ban).
 */
export const INVITATION_ROLES = ["admin", "member", "viewer"] as const satisfies readonly Role[];

export type InvitationRole = (typeof INVITATION_ROLES)[number];

export const roleSchema = z.enum(ROLES);

/**
 * The words a person reads for each role (orgs-and-invites stop 6b; the owner's decision N380, option A). THE ONE MAP: the view builders of
 * organizations-api.ts put a label beside every role they send, so the web shows a role without reading one (the guard of
 * tools/src/policy/authorization-reach.ts). A label is display only: nothing compares or branches on it.
 */
export const ROLE_LABELS: Readonly<Record<Role, string>> = Object.freeze({
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  viewer: "Viewer",
});
