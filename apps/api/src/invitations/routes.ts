import {
  emailTokenDigest,
  hashPassword,
  isWellFormedEmailToken,
  PasswordBusyError,
  validatePassword,
  type PasswordPolicyReason,
} from "@saas/core";
import { previewInvitation, registerByInvitation, withUser, type Database } from "@saas/db";
import {
  acceptInvitationResponseSchema,
  invitationPreviewResponseSchema,
  invitationPreviewView,
  invitationTokenBodySchema,
  PASSWORD_BUSY_RETRY_SECONDS,
  registerByInvitationBodySchema,
  registerByInvitationResponseSchema,
  type PasswordRejectedCode,
} from "@saas/shared";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { errorBody, passwordRejectedBody, temporarilyUnavailableBody } from "../errors.js";
import { badInputOrThrow, refuse } from "../organizations/answers.js";

// The invitation link's routes (orgs-and-invites stop 5; ADR 0014 D2, D3 and "Flows, routes and what a stranger learns"; register row 12;
// ADR 0011 rule 7 as amended on 2026-11-24). All three share ONE bucket, 30 per 15 minutes per client address (ADR 0014 "Rate limits").
//
//   preview   public. The organization's name and the role, or the one 400. Nothing about the invitee, the inviter or the expiry.
//   accept    session. Bound to the session's user and to the invited address (D3: another account gets 403, which never names it).
//   register  public. The password policy and the hashing gate exactly as verify uses them: the rules that need no account first, then the
//             token's shape, then the hash OUTSIDE any transaction (a full gate: 503 with Retry-After); the rule that needs the address
//             runs inside the data layer's transaction, once the invitation is found, before any write. 201, the same for a new person and
//             an adopted unverified account; 409 log_in_to_accept for a verified one. NO session is created: the person logs in next.
// Every bad, expired, revoked, used or malformed token gets the one 400 `invalid_or_expired_invitation`, and no answer names the invited
// address. The token itself is hashed here and never logged (the logger redacts `token`; tests read the child's log for it).

const REJECTION_CODES: Readonly<Partial<Record<PasswordPolicyReason, PasswordRejectedCode>>> = {
  too_short: "password_too_short",
  too_long: "password_too_long",
  common: "password_too_common",
  invalid_characters: "password_invalid_characters",
};
const rejectionCode = (reasons: readonly PasswordPolicyReason[]): PasswordRejectedCode =>
  REJECTION_CODES[reasons[0] ?? "invalid_type"] ?? "password_rejected";

const passwordBusy = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
  reply
    .code(503)
    .header("retry-after", String(PASSWORD_BUSY_RETRY_SECONDS))
    .send(temporarilyUnavailableBody(request.id));

const userOf = (identity: { userId: string } | null): string => {
  if (identity === null) throw new Error("a session route ran without its identity");
  return identity.userId;
};

export function invitationLinkRoutes(database: Database): FastifyPluginAsync {
  return async (app) => {
    app.post(
      "/invitations/preview",
      { config: { policy: "public", rateLimit: ["invitation-link-address"] } },
      async (request, reply) => {
        const body = invitationTokenBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        if (!isWellFormedEmailToken(body.data.token))
          return refuse(request, reply, "invalid_invitation");
        const found = await previewInvitation(database, emailTokenDigest(body.data.token));
        if (found === null) return refuse(request, reply, "invalid_invitation");
        return invitationPreviewResponseSchema.parse(invitationPreviewView(found));
      },
    );

    app.post(
      "/invitations/accept",
      { config: { policy: "session", rateLimit: ["invitation-link-address"] } },
      async (request, reply) => {
        const body = invitationTokenBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        if (!isWellFormedEmailToken(body.data.token))
          return refuse(request, reply, "invalid_invitation");
        const result = await withUser(database, userOf(request.identity), (scope) =>
          scope.invitations.accept(emailTokenDigest(body.data.token as string), {
            correlationId: request.id,
          }),
        );
        if (!result.ok) return refuse(request, reply, result.reason);
        return acceptInvitationResponseSchema.parse({ organizationId: result.organizationId });
      },
    );

    app.post(
      "/invitations/register",
      { config: { policy: "public", rateLimit: ["invitation-link-address"] } },
      async (request, reply) => {
        const body = registerByInvitationBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        const { token, name, password } = body.data;
        // 1. The rules that need no account, as verify.
        const policy = validatePassword(password);
        if (!policy.ok) {
          return reply
            .code(400)
            .send(passwordRejectedBody(rejectionCode(policy.reasons), request.id));
        }
        // 2. The token's shape: a malformed token is the one 400, before any hash or statement.
        if (!isWellFormedEmailToken(token)) return refuse(request, reply, "invalid_invitation");
        // 3. The hash, outside any transaction, through the gate.
        let passwordHash: string;
        try {
          passwordHash = await hashPassword(password);
        } catch (error) {
          if (error instanceof PasswordBusyError) return passwordBusy(request, reply);
          throw error;
        }
        // 4. One transaction: the rule that needs the address runs there, before any write (verify's order, N221).
        try {
          const result = await registerByInvitation(
            database,
            {
              tokenHash: emailTokenDigest(token),
              name,
              passwordHash,
              passwordAllowedFor: (email) => validatePassword(password, { email }).ok,
            },
            { correlationId: request.id },
          );
          if (result.ok) {
            return reply
              .code(201)
              .send(registerByInvitationResponseSchema.parse({ status: "registered" }));
          }
          if (result.reason === "password_rejected") {
            return reply.code(400).send(passwordRejectedBody("password_rejected", request.id));
          }
          return refuse(request, reply, result.reason);
        } catch (error) {
          return badInputOrThrow(error, request, reply);
        }
      },
    );
  };
}
