import { z } from "zod";
import { authorize, PERMISSIONS, type Actor, type Permission } from "./authorization.js";
import { INVITATION_ROLES, roleSchema, type Role } from "./roles.js";

// The wire contract of the organizations and invitations API (orgs-and-invites stop 5; ADR 0014 "Flows, routes and what a stranger learns").
// Pure Zod, constants and the VIEW BUILDERS. The builders are here, not in the API, on purpose (the owner's decision at stop 5, note N365):
// a role travels through them as data, and the one decision about it, whether a member's address is shown (D13), is `authorize` on the
// permission `member:read_email`, never a comparison of role names. So no file of apps/*/src reads a role (the guard of
// tools/src/policy/authorization-reach.ts) and the response is built from the permission (ADR 0002 rule 4 as D13 made it).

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
  })
  .strict();
const memberSchema = z
  .object({
    userId: z.uuid(),
    name: z.string(),
    role: roleSchema,
    joinedAt: ISO,
    email: z.string().optional(),
  })
  .strict();
export const membersResponseSchema = z.object({ members: z.array(memberSchema) }).strict();
const invitationSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    role: z.enum(INVITATION_ROLES),
    invitedByUserId: z.uuid(),
    createdAt: ISO,
    expiresAt: ISO,
    sent: z.boolean(),
    expired: z.boolean(),
  })
  .strict();
export const invitationResponseSchema = invitationSchema;
export const invitationsResponseSchema = z
  .object({ invitations: z.array(invitationSchema) })
  .strict();
export const settingsResponseSchema = z.object({ name: z.string() }).strict();
/** Preview: the organization's name and the role, and nothing about the invitee or the inviter (ADR 0014). */
export const invitationPreviewResponseSchema = z
  .object({ organizationName: z.string(), role: z.enum(INVITATION_ROLES) })
  .strict();
export const acceptInvitationResponseSchema = z.object({ organizationId: z.uuid() }).strict();
export const registerByInvitationResponseSchema = z
  .object({ status: z.literal("registered") })
  .strict();

export type MembershipResponse = z.infer<typeof membershipResponseSchema>;
export type Member = z.infer<typeof memberSchema>;

// ---- View builders -----------------------------------------------------------------------------------------------------------------------

/** The caller's membership: the role from the context, and the permissions `authorize` grants it, in the matrix's order (D10). */
export function membershipView(
  context: Readonly<{ organizationId: string } & Actor>,
): MembershipResponse {
  return {
    organizationId: context.organizationId,
    role: context.role,
    permissions: PERMISSIONS.filter((permission: Permission) => authorize(context, permission)),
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
 * The member list (ADR 0002 rule 4 as D13 made it): every viewer gets the user id, the name, the role and the joined date; the address only
 * when `authorize(viewer, "member:read_email")`. The key is absent, not empty, otherwise.
 */
export function memberListView(members: readonly MemberRow[], viewer: Actor): Member[] {
  const withEmail = authorize(viewer, "member:read_email");
  return members.map((member) => ({
    userId: member.userId,
    name: member.user.name,
    role: member.role,
    joinedAt: member.createdAt.toISOString(),
    ...(withEmail ? { email: member.user.email } : {}),
  }));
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

/** One invitation of the list or of create's answer. `sent` and `expired`, never a token or its hash. */
export function invitationView(row: {
  id: string;
  email: string;
  role: (typeof INVITATION_ROLES)[number];
  invitedByUserId: string;
  createdAt: Date;
  expiresAt: Date;
  sent: boolean;
  expired: boolean;
}): z.infer<typeof invitationSchema> {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    invitedByUserId: row.invitedByUserId,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    sent: row.sent,
    expired: row.expired,
  };
}

/** Preview's answer: the organization's name and the role, nothing else. */
export function invitationPreviewView(row: {
  organizationName: string;
  role: (typeof INVITATION_ROLES)[number];
}): z.infer<typeof invitationPreviewResponseSchema> {
  return { organizationName: row.organizationName, role: row.role };
}
