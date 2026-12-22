import { DataError } from "@saas/db";
import {
  ALREADY_MEMBER_CODE,
  DEMO_ADDRESS_DOMAIN_CODE,
  INVALID_INVITATION_CODE,
  INVITATION_FOR_ANOTHER_ACCOUNT_CODE,
  INVITATION_PENDING_CODE,
  LAST_OWNER_CODE,
  LOG_IN_TO_ACCEPT_CODE,
  PROJECT_NAME_TAKEN_CODE,
} from "@saas/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { errorBody, type ErrorBody } from "../errors.js";

// THE ONE MAPPING from the data layer's answers to HTTP (orgs-and-invites stop 5; ADR 0014 "Flows, routes and what a stranger learns").
// Every refusal of the data layer is a result, not an error (stops 3, 4a and 4b), and this table is the only place that turns one into a
// status and a body. Each body is fixed: a code that names the rule and one sentence; never an id, an address, a name or a role.
//
//   not_member, not_found          404, the generic body: the same as a stranger's and an unknown route's (a member removed since the
//                                  hook ran, a target that is not a member, an invitation of another organization or of nobody)
//   forbidden, self                403, the generic body (`self` is removing oneself through member:remove: that is leave)
//   last_owner                     409 last_owner
//   already_member                 409 already_member (invite: the address is a member; accept: the person already is one)
//   invitation_pending             409 invitation_pending
//   log_in_to_accept               409 log_in_to_accept
//   invalid_invitation             400 invalid_or_expired_invitation: every bad, expired, revoked, used or malformed token, one body
//   invitation_for_another_account 403 invitation_for_another_account (D3), which never names the invited address
//   project_name_taken             409 project_name_taken (ADR 0015): another project of this organization has the exact name; the body
//                                  never repeats the name
//   address_domain                 400 address_domain_refused (going-public stop 6.2, M9): outside the demo domain in a demo
//                                  organization, inside it in a real one; the body never repeats the address
//   DataError INVALID_INPUT        400, the generic body (a value only the data layer refuses)

export type Refusal =
  | "not_member"
  | "not_found"
  | "forbidden"
  | "self"
  | "last_owner"
  | "already_member"
  | "invitation_pending"
  | "log_in_to_accept"
  | "invalid_invitation"
  | "invitation_for_another_account"
  | "project_name_taken"
  | "address_domain";

const fixed =
  (code: string, message: string) =>
  (requestId: string): ErrorBody => ({
    error: { code, message },
    requestId,
  });

const ANSWERS: Readonly<
  Record<Refusal, { status: number; body: (requestId: string) => ErrorBody }>
> = {
  not_member: { status: 404, body: (id) => errorBody(404, id) },
  not_found: { status: 404, body: (id) => errorBody(404, id) },
  forbidden: { status: 403, body: (id) => errorBody(403, id) },
  self: { status: 403, body: (id) => errorBody(403, id) },
  last_owner: {
    status: 409,
    body: fixed(LAST_OWNER_CODE, "The organization must keep at least one owner"),
  },
  already_member: { status: 409, body: fixed(ALREADY_MEMBER_CODE, "Already a member") },
  invitation_pending: {
    status: 409,
    body: fixed(INVITATION_PENDING_CODE, "An invitation to this address is pending"),
  },
  log_in_to_accept: {
    status: 409,
    body: fixed(LOG_IN_TO_ACCEPT_CODE, "Log in to accept the invitation"),
  },
  invalid_invitation: {
    status: 400,
    body: fixed(INVALID_INVITATION_CODE, "Invalid or expired invitation"),
  },
  invitation_for_another_account: {
    status: 403,
    body: fixed(INVITATION_FOR_ANOTHER_ACCOUNT_CODE, "This invitation is for another account"),
  },
  project_name_taken: {
    status: 409,
    body: fixed(PROJECT_NAME_TAKEN_CODE, "A project with this name already exists"),
  },
  address_domain: {
    status: 400,
    body: fixed(DEMO_ADDRESS_DOMAIN_CODE, "This address cannot be invited here"),
  },
};

/** The status and body of one refusal. */
export function refusalStatus(reason: Refusal): number {
  return ANSWERS[reason].status;
}

/** Sends the fixed answer of a data-layer refusal. */
export function refuse(
  request: FastifyRequest,
  reply: FastifyReply,
  reason: Refusal,
): FastifyReply {
  const answer = ANSWERS[reason];
  return reply.code(answer.status).send(answer.body(request.id));
}

/** The generic 400 of a value only the data layer refuses (`DataError INVALID_INPUT`); anything else is rethrown (a 500). */
export function badInputOrThrow(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  if (error instanceof DataError && error.code === "INVALID_INPUT") {
    return reply.code(400).send(errorBody(400, request.id));
  }
  throw error;
}

/** The context the group's hook set. Reaching a handler without one is a bug in the hooks. */
export function contextOf<T>(value: T | null): T {
  if (value === null) throw new Error("an organization route ran without its context");
  return value;
}
