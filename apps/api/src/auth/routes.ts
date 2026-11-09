import {
  checkPassword,
  describeError,
  emailTokenDigest,
  hashPassword,
  isPlainAddress,
  isWellFormedEmailToken,
  PasswordBusyError,
  validatePassword,
  type PasswordPolicyReason,
} from "@saas/core";
import { withUnscoped, type Database } from "@saas/db";
import {
  authMeQuerySchema,
  authMeResponseSchema,
  loginBodySchema,
  PASSWORD_BUSY_RETRY_SECONDS,
  signUpBodySchema,
  signUpResponseSchema,
  verifyBodySchema,
  verifyResponseSchema,
  type PasswordRejectedCode,
  type SessionSettings,
} from "@saas/shared";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import {
  errorBody,
  invalidCredentialsBody,
  invalidTokenBody,
  passwordRejectedBody,
  temporarilyUnavailableBody,
} from "../errors.js";
import { refuseSession } from "./guards.js";
import {
  clearSessionCookie,
  createSessionIn,
  isWellFormedSessionId,
  sessionDigest,
  setSessionCookie,
} from "./session.js";

// The auth routes (ADR 0013, the flow table and its amendments; diagram 0013-auth-flows-sequence.mmd). An `async` plugin, as the route policy
// requires (note N67). Stop 5a: sign-up, verify, login and logout. Forgot, reset, resend, change-password and logout-all are stop 5b.
//
// Every failure body is fixed and the same for known and unknown accounts, except the random request id (the amendment of stop 4).

/** The first refusal that does not depend on the account (note N221), in the order the policy reports them. */
const REJECTION_CODES: Readonly<Partial<Record<PasswordPolicyReason, PasswordRejectedCode>>> = {
  too_short: "password_too_short",
  too_long: "password_too_long",
  common: "password_too_common",
  invalid_characters: "password_invalid_characters",
};

const rejectionCode = (reasons: readonly PasswordPolicyReason[]): PasswordRejectedCode =>
  REJECTION_CODES[reasons[0] ?? "invalid_type"] ?? "password_rejected";

/** The password equals the account's address or its local part. Thrown inside the transaction, so the consumed token rolls back. */
class PasswordMatchesEmail extends Error {}

const passwordBusy = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
  reply
    .code(503)
    .header("retry-after", String(PASSWORD_BUSY_RETRY_SECONDS))
    .send(temporarilyUnavailableBody(request.id));

export function authRoutes({
  database,
  session,
}: {
  database: Database;
  session: SessionSettings;
}): FastifyPluginAsync {
  return async (scope) => {
    scope.get("/auth/me", { config: { policy: "session" } }, async (request, reply) => {
      if (!authMeQuerySchema.safeParse(request.query).success) {
        return reply.code(400).send(errorBody(400, request.id));
      }
      const identity = request.identity;
      if (identity === null) return refuseSession(request, reply, session);
      const user = await withUnscoped(database, (unscoped) =>
        unscoped.users.findById(identity.userId),
      );
      // The session row cascades with the user, so this is the moment between the two reads.
      if (user === null) return refuseSession(request, reply, session);
      return authMeResponseSchema.parse({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
        },
        csrfToken: identity.csrfToken,
      });
    });

    // One transaction: the user and the job commit together or not at all (ADR 0005 rule 1). The template is chosen here and only ids travel.
    // Every case runs the same statements and gets the same 202, so the answer says nothing about whether the address has an account.
    scope.post(
      "/auth/sign-up",
      { config: { policy: "public", rateLimit: ["sign-up-address", "sign-up-account"] } },
      async (request, reply) => {
        const body = signUpBodySchema.safeParse(request.body);
        if (!body.success || !isPlainAddress(body.data.email)) {
          return reply.code(400).send(errorBody(400, request.id));
        }
        const { email, name } = body.data;
        await withUnscoped(database, async (unscoped) => {
          const user = await unscoped.users.ensureByEmail({ email, name });
          await unscoped.jobs.enqueue(
            "email.send",
            {
              userId: user.id,
              template: user.emailVerifiedAt === null ? "verify-email" : "account-exists",
            },
            { correlationId: request.id },
          );
        });
        return reply.code(202).send(signUpResponseSchema.parse({ status: "check_email" }));
      },
    );

    // The password is checked and hashed BEFORE the transaction, so a connection never waits on a hash and a failed policy consumes nothing.
    // The one rule that needs the address runs after consume, and its failure rolls the token back (note N221).
    scope.post(
      "/auth/verify",
      { config: { policy: "public", rateLimit: ["verify-address"] } },
      async (request, reply) => {
        const body = verifyBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        const { token, password } = body.data;

        const policy = validatePassword(password);
        if (!policy.ok) {
          return reply
            .code(400)
            .send(passwordRejectedBody(rejectionCode(policy.reasons), request.id));
        }
        if (!isWellFormedEmailToken(token)) {
          return reply.code(400).send(invalidTokenBody(request.id));
        }

        let passwordHash: string;
        try {
          passwordHash = await hashPassword(password);
        } catch (error) {
          if (error instanceof PasswordBusyError) return passwordBusy(request, reply);
          throw error;
        }

        let verified: boolean;
        try {
          verified = await withUnscoped(database, async (unscoped) => {
            const consumed = await unscoped.authTokens.consume(
              "email_verification",
              emailTokenDigest(token),
            );
            if (consumed === null) return false;
            const user = await unscoped.users.findById(consumed.userId);
            if (user === null) return false;
            if (!validatePassword(password, { email: user.email }).ok) {
              throw new PasswordMatchesEmail();
            }
            // `consume` already holds the user's row (the lock order, note N224), so a concurrent verification of this user waits there and
            // the read below sees the credential the first one stored. A verification token can never overwrite a password (D1 rule 5).
            await unscoped.users.markEmailVerified(user.id);
            if ((await unscoped.credentials.get(user.id)) !== null) return false;
            await unscoped.credentials.set(user.id, passwordHash);
            return true;
          });
        } catch (error) {
          if (error instanceof PasswordMatchesEmail) {
            return reply.code(400).send(passwordRejectedBody("password_rejected", request.id));
          }
          throw error;
        }
        if (!verified) return reply.code(400).send(invalidTokenBody(request.id));
        return verifyResponseSchema.parse({ status: "verified" });
      },
    );

    // Exactly one password verification on every path, against the dummy hash when there is no stored one (ADR 0013). No hash runs inside a
    // transaction. A presented session is deleted and a new id created, whichever account it belonged to (fixation).
    scope.post(
      "/auth/login",
      { config: { policy: "public", rateLimit: ["login-address", "login-account"] } },
      async (request, reply) => {
        const body = loginBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        const { email, password } = body.data;

        const account = await withUnscoped(database, async (unscoped) => {
          const user = await unscoped.users.findByEmail(email);
          if (user === null) return null;
          const credential = await unscoped.credentials.get(user.id);
          return { user, passwordHash: credential?.passwordHash ?? null };
        });

        let check: Awaited<ReturnType<typeof checkPassword>>;
        try {
          check = await checkPassword(password, account?.passwordHash ?? null);
        } catch (error) {
          if (error instanceof PasswordBusyError) return passwordBusy(request, reply);
          throw error;
        }
        if (account === null || !check.ok) {
          return reply.code(401).send(invalidCredentialsBody(request.id));
        }

        // The person has proved the password, so a failed upgrade must not fail the login: it is tried again at the next one.
        let upgradedHash: string | null = null;
        if (check.needsRehash) {
          try {
            upgradedHash = await hashPassword(password);
          } catch (error) {
            request.log.warn(describeError(error), "the password hash was not upgraded");
          }
        }

        const presented = request.cookies[session.cookieName];
        const issued = await withUnscoped(database, async (unscoped) => {
          // The lock order (note N224): the credential row before the session rows.
          if (upgradedHash !== null) {
            await unscoped.credentials.set(account.user.id, upgradedHash);
          }
          if (presented !== undefined && isWellFormedSessionId(presented)) {
            await unscoped.sessions.delete(sessionDigest(presented));
          }
          return createSessionIn(unscoped, account.user.id, session);
        });
        setSessionCookie(reply, issued.rawId, session);
        const { user } = account;
        return authMeResponseSchema.parse({
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
          },
          csrfToken: issued.csrfToken,
        });
      },
    );

    // A session route, so the guards prove the cookie and the CSRF token first. A repeat with a dead cookie gets the guard's 401, which clears
    // the cookie too: the state is the same, and only the status differs (the owner's decision, note N221).
    scope.post("/auth/logout", { config: { policy: "session" } }, async (request, reply) => {
      const presented = request.cookies[session.cookieName];
      if (presented !== undefined) {
        await withUnscoped(database, (unscoped) =>
          unscoped.sessions.delete(sessionDigest(presented)),
        );
      }
      clearSessionCookie(reply, session);
      return reply.code(204).send();
    });
  };
}
