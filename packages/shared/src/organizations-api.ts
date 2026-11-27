import { z } from "zod";
import {
  authorize,
  countOwners,
  mayChangeRole,
  mayInvite,
  mayRemoveMember,
  mayRevokeInvitation,
  PERMISSIONS,
  removesLastOwner,
  type Actor,
  type Permission,
} from "./authorization.js";
import { INVITATION_ROLES, ROLE_LABELS, ROLES, roleSchema, type Role } from "./roles.js";

// The wire contract of the organizations and invitations API (orgs-and-invites stop 5; ADR 0014 "Flows, routes and what a stranger learns").
// Pure Zod, constants and the VIEW BUILDERS. The builders are here, not in the API, on purpose (the owner's decision at stop 5, note N365):
// a role travels through them as data, and the one decision about it, whether a member's address is shown (D13), is `authorize` on the
// permission `member:read_email`, never a comparison of role names. So no file of apps/*/src reads a role (the guard of
// tools/src/policy/authorization-reach.ts) and the response is built from the permission (ADR 0002 rule 4 as D13 made it).
//
// Orgs-and-invites stop 6b (the owner's decision N380, option A; the ADR 0014 amendment of 2026-11-26): the web never reads, compares or
// branches on a role, so the builders also send what a screen SHOWS and what it OFFERS, computed here by the shared rules and nowhere else:
//   every role sent         gets `roleLabel` beside it, from the one map ROLE_LABELS (roles.ts);
//   each member row         `selectedRoleId` (the role, an id the web hands to a Select untouched), `assignableRoles` (exactly the roles
//                           `mayChangeRole` lets the viewer give that member, as {id, label}; empty when the viewer can act on nobody there),
//                           `canRemove` (`mayRemoveMember`, never on the viewer's own row: removing oneself is leaving), and on the viewer's
//                           own row only, `leave`: "allowed", or "last_owner" when `removesLastOwner` refuses it;
//   each invitation row     `canRevoke` (`mayRevokeInvitation` on the invitation's role);
//   the membership          `invitableRoles` (the INVITATION_ROLES `mayInvite` allows, as {id, label}; never owner, D4).
// These are DISPLAY: they are computed when the list is read, and the data layer decides again under the organization lock (403, 409).
/** Control characters are refused in a name or an address (the auth API's rule). */
const NO_CONTROL_CHARACTERS = /^\P{Cc}*$/u;
const NAME = z.string().trim().min(1).max(200).regex(NO_CONTROL_CHARACTERS);

// ---- The fixed error codes (each body names the rule, never a value) -------------------------------------------------------------------

/** 409: the change would leave the organization with no owner (ADR 0002 rule 9). */
export const LAST_OWNER_CODE = "last_owner";
/** 409: the address belongs to a member of this organization (invite), or the person is already one (accept). */
export const ALREADY_MEMBER_CODE = "already_member";
/** 409: a live invitation to this address exists in this organization. */
export const INVITATION_PENDING_CODE = "invitation_pending";
/** 409: register from a link whose address has a verified account: log in, then accept. */
export const LOG_IN_TO_ACCEPT_CODE = "log_in_to_accept";
/** 400: every bad, expired, revoked, used or malformed invitation token, the same body (ADR 0014). */
export const INVALID_INVITATION_CODE = "invalid_or_expired_invitation";
/** 403: accept with a session whose address is not the invited one (D3). The invited address is never named. */
export const INVITATION_FOR_ANOTHER_ACCOUNT_CODE = "invitation_for_another_account";

// ---- Requests ----------------------------------------------------------------------------------------------------------------------------

/** `POST /organizations`: a name and nothing else. */
export const createOrganizationBodySchema = z.object({ name: NAME }).strict();
/** `PATCH …/settings`: the name, the one setting today. */
export const renameOrganizationBodySchema = z.object({ name: NAME }).strict();
/** `PATCH …/members/:userId`: a role, handed whole to the data layer. */
export const changeRoleBodySchema = z.object({ role: roleSchema }).strict();
/** `POST …/invitations`: an address and an invitable role (never owner, D4), handed whole to the data layer. */
export const createInvitationBodySchema = z
  .object({
    email: z.string().trim().min(3).max(254).regex(NO_CONTROL_CHARACTERS),
    role: z.enum(INVITATION_ROLES),
  })
  .strict();
/** Preview and accept: a token, checked for its shape by the route, so every malformed token is the one 400. */
export const invitationTokenBodySchema = z.object({ token: z.unknown().optional() }).strict();
/** Register: the token, the name typed and the password (the policy and the gate are the route's, as verify's). */
export const registerByInvitationBodySchema = z
  .object({
    token: z.unknown().optional(),
    name: z.string().trim().min(1).max(100).regex(NO_CONTROL_CHARACTERS),
    password: z.string(),
  })
  .strict();
/** Path parameters. A value that is not a uuid is the one 404, like an unknown member. */
export const userIdParamsSchema = z
  .object({ organizationId: z.string(), userId: z.string() })
  .strict();
export const invitationIdParamsSchema = z
  .object({ organizationId: z.string(), invitationId: z.string() })
  .strict();

// ---- Responses ---------------------------------------------------------------------------------------------------------------------------

const ISO = z.iso.datetime();

/** A role as a screen offers it: the id it sends back, and the words it shows. */
const roleOptionSchema = z.object({ id: roleSchema, label: z.string() }).strict();
const invitationRoleOptionSchema = z
  .object({ id: z.enum(INVITATION_ROLES), label: z.string() })
  .strict();
export type RoleOption = z.infer<typeof roleOptionSchema>;
/** Leaving, on the viewer's own row: allowed, or refused because they are the organization's only owner (ADR 0002 rule 9). */
export const LEAVE_STATES = ["allowed", "last_owner"] as const;

export const organizationResponseSchema = z
  .object({ id: z.uuid(), name: z.string(), createdAt: ISO, updatedAt: ISO })
  .strict();
export const myOrganizationsResponseSchema = z
  .object({
    organizations: z.array(
      z.object({ id: z.uuid(), name: z.string(), role: roleSchema, joinedAt: ISO }).strict(),
    ),
  })
  .strict();
export const membershipResponseSchema = z
  .object({
    organizationId: z.uuid(),
    role: roleSchema,
    permissions: z.array(z.enum(PERMISSIONS)),
    invitableRoles: z.array(invitationRoleOptionSchema),
  })
  .strict();
const memberSchema = z
  .object({
    userId: z.uuid(),
    name: z.string(),
    role: roleSchema,
    roleLabel: z.string(),
    joinedAt: ISO,
    email: z.string().optional(),
    selectedRoleId: roleSchema,
    assignableRoles: z.array(roleOptionSchema),
    canRemove: z.boolean(),
    leave: z.enum(LEAVE_STATES).optional(),
  })
  .strict();
export const membersResponseSchema = z.object({ members: z.array(memberSchema) }).strict();
const invitationSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    role: z.enum(INVITATION_ROLES),
    roleLabel: z.string(),
    invitedByUserId: z.uuid(),
    createdAt: ISO,
    expiresAt: ISO,
    sent: z.boolean(),
    expired: z.boolean(),
    canRevoke: z.boolean(),
  })
  .strict();
export const invitationResponseSchema = invitationSchema;
export const invitationsResponseSchema = z
  .object({ invitations: z.array(invitationSchema) })
  .strict();
export const settingsResponseSchema = z.object({ name: z.string() }).strict();
/** Preview: the organization's name and the role, and nothing about the invitee or the inviter (ADR 0014). */
export const invitationPreviewResponseSchema = z
  .object({ organizationName: z.string(), role: z.enum(INVITATION_ROLES), roleLabel: z.string() })
  .strict();
export const acceptInvitationResponseSchema = z.object({ organizationId: z.uuid() }).strict();
export const registerByInvitationResponseSchema = z
  .object({ status: z.literal("registered") })
  .strict();

export type MembershipResponse = z.infer<typeof membershipResponseSchema>;
export type Member = z.infer<typeof memberSchema>;

// ---- View builders -----------------------------------------------------------------------------------------------------------------------

const option = (role: Role): RoleOption => ({ id: role, label: ROLE_LABELS[role] });

/**
 * The caller's membership: the role from the context, the permissions `authorize` grants it, in the matrix's order (D10), and the roles
 * it may invite (`mayInvite` over INVITATION_ROLES: never owner, D4), in the roles' order.
 */
export function membershipView(
  context: Readonly<{ organizationId: string } & Actor>,
): MembershipResponse {
  return {
    organizationId: context.organizationId,
    role: context.role,
    permissions: PERMISSIONS.filter((permission: Permission) => authorize(context, permission)),
    invitableRoles: INVITATION_ROLES.filter((role) => mayInvite(context.role, role)).map(
      (role) => ({
        id: role,
        label: ROLE_LABELS[role],
      }),
    ),
  };
}

/** What the data layer gives for one member (structural, so shared needs nothing of packages/db). */
export interface MemberRow {
  userId: string;
  role: Role;
  createdAt: Date;
  user: { name: string; email: string };
}

/**
 * The member list (ADR 0002 rule 4 as D13 made it): every viewer gets the user id, the name, the role and its label, and the joined date;
 * the address only when `authorize(viewer, "member:read_email")`, the key absent, not empty, otherwise. And each row's actions for THIS
 * viewer (stop 6b, see the top of this file): the owners are counted from the list itself, which holds every member.
 */
export function memberListView(members: readonly MemberRow[], viewer: Actor): Member[] {
  const withEmail = authorize(viewer, "member:read_email");
  const owners = countOwners(members.map((member) => member.role));
  return members.map((member) => {
    const own = member.userId === viewer.userId;
    const leave: (typeof LEAVE_STATES)[number] | undefined =
      own && authorize(viewer, "member:leave")
        ? removesLastOwner(member.role, null, owners)
          ? "last_owner"
          : "allowed"
        : undefined;
    return {
      userId: member.userId,
      name: member.user.name,
      role: member.role,
      roleLabel: ROLE_LABELS[member.role],
      joinedAt: member.createdAt.toISOString(),
      ...(withEmail ? { email: member.user.email } : {}),
      selectedRoleId: member.role,
      assignableRoles: ROLES.filter((role) => mayChangeRole(viewer.role, member.role, role)).map(
        option,
      ),
      canRemove: !own && mayRemoveMember(viewer.role, member.role),
      ...(leave === undefined ? {} : { leave }),
    };
  });
}

/** One of the person's own organizations, with the role they hold there (register row 10). */
export function myOrganizationsView(
  rows: readonly { id: string; name: string; role: Role; joinedAt: Date }[],
): z.infer<typeof myOrganizationsResponseSchema> {
  return {
    organizations: rows.map((row) => ({
      id: row.id,
      name: row.name,
      role: row.role,
      joinedAt: row.joinedAt.toISOString(),
    })),
  };
}

/**
 * One invitation of the list or of create's answer, for this viewer. `sent` and `expired`, never a token or its hash; the role's label; and
 * `canRevoke`, `mayRevokeInvitation` on the invitation's role (an admin acts only on member and viewer invitations).
 */
export function invitationView(
  row: {
    id: string;
    email: string;
    role: (typeof INVITATION_ROLES)[number];
    invitedByUserId: string;
    createdAt: Date;
    expiresAt: Date;
    sent: boolean;
    expired: boolean;
  },
  viewer: Actor,
): z.infer<typeof invitationSchema> {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    roleLabel: ROLE_LABELS[row.role],
    invitedByUserId: row.invitedByUserId,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    sent: row.sent,
    expired: row.expired,
    canRevoke: mayRevokeInvitation(viewer.role, row.role),
  };
}

/** Preview's answer: the organization's name and the role with its label (stop 6b, for the page that shows it), nothing else. */
export function invitationPreviewView(row: {
  organizationName: string;
  role: (typeof INVITATION_ROLES)[number];
}): z.infer<typeof invitationPreviewResponseSchema> {
  return {
    organizationName: row.organizationName,
    role: row.role,
    roleLabel: ROLE_LABELS[row.role],
  };
}
