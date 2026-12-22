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
import { withUnscoped, withUser, type Database, type User } from "@saas/db";
import {
  authMeQuerySchema,
  authMeResponseSchema,
  authOptionsResponseSchema,
  changePasswordBodySchema,
  changePasswordResponseSchema,
  checkEmailResponseSchema,
  emailOnlyBodySchema,
  isReservedDemoAddress,
  loginBodySchema,
  PASSWORD_BUSY_RETRY_SECONDS,
  resetPasswordBodySchema,
  resetPasswordResponseSchema,
  signUpBodySchema,
  signUpResponseSchema,
  verifyBodySchema,
  verifyResponseSchema,
  type EmailTemplate,
  type PasswordRejectedCode,
  type SessionSettings,
} from "@saas/shared";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest, RouteHandlerMethod } from "fastify";
import {
  demoAccountBody,
  errorBody,
  invalidCredentialsBody,
  invalidCurrentPasswordBody,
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

// The auth routes (ADR 0013, the flow table and its amendments; diagrams 0013-auth-flows-sequence.mmd and 0013-reset-sequence.mmd). An
// `async` plugin, as the route policy requires (note N67). Stop 5a: sign-up, verify, login and logout. Stop 5b: forgot-password,
// reset-password, resend-verification, change-password and logout-all (notes N226 and N227).
//
// THE LOCK ORDER (note N224) on every path that writes: the users row first, then auth_tokens, user_credentials and sessions rows.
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

/** Change password found its own session already deleted (a logout-all or a reset in between). Thrown so the new credential rolls back. */
class SessionGone extends Error {}

const passwordBusy = (request: FastifyRequest, reply: FastifyReply): FastifyReply =>
  reply
    .code(503)
    .header("retry-after", String(PASSWORD_BUSY_RETRY_SECONDS))
    .send(temporarilyUnavailableBody(request.id));

export function authRoutes({
  database,
  session,
  signUp,
  demo,
}: {
  database: Database;
  session: SessionSettings;
  /** Public sign-up open (SIGNUP_ENABLED, ADR 0016 D4). Off: the sign-up route is not registered at all. */
  signUp: boolean;
  /** The demo offered (DEMO_ENABLED, going-public stop 6.2): only what GET /auth/options says; the demo routes are registered in app.ts. */
  demo: boolean;
}): FastifyPluginAsync {
  /** The caller's demo, or null for a real account (register row 36): one read of demo_members by the session's user. */
  const demoOf = (userId: string) => withUser(database, userId, (scope) => scope.demo.identity());
  // The `demo` field of /auth/me and of a login's answer (going-public stop 6.2): the caller's demo, or null for a real account.
  const demoField = async (userId: string) => {
    const identity = await demoOf(userId);
    return identity === null
      ? null
      : { organizationId: identity.organizationId, expiresAt: identity.expiresAt.toISOString() };
  };

  /**
   * Forgot-password and resend-verification: one transaction, one read of the address, and a job only when an account exists. Every case gets
   * the same 202. THE STATED DIFFERENCE (ADR 0013, "Known residual difference"): an unknown address skips the one enqueue insert, so it does
   * a little less work; the statements of each path are listed in note N227 and the jobs per path are counted by a test.
   */
  const emailForAddress =
    (templateFor: (user: User) => EmailTemplate): RouteHandlerMethod =>
    async (request, reply) => {
      const body = emailOnlyBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send(errorBody(400, request.id));
      await withUnscoped(database, async (unscoped) => {
        const user = await unscoped.users.findByEmail(body.data.email);
        // An address under the reserved demo domain gets nothing (going-public stop 6.2, M13): every demo person has one, no mail can
        // reach `.example` (RFC 2606), and a job would only be work. The same 202 as an unknown address, which also gets nothing.
        if (user === null || isReservedDemoAddress(user.email)) return;
        await unscoped.jobs.enqueue(
          "email.send",
          { userId: user.id, template: templateFor(user) },
          { correlationId: request.id },
        );
      });
      return reply.code(202).send(checkEmailResponseSchema.parse({ status: "check_email" }));
    };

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
      // The caller's demo (going-public stop 6.2): the web shows the demo bar and the time left from it.
      const demo = await demoField(user.id);
      return authMeResponseSchema.parse({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
        },
        csrfToken: identity.csrfToken,
        demo,
      });
    });

    // What the web needs before it shows a link (going-public stop 2, the owner's choice Q2 = A): whether public sign-up is open. Public,
    // read-only, the same answer for everyone, and no database: it reads the setting the process started with. GET, so CSRF layer 1
    // skips it (apps/api/src/auth/guards.ts).
    scope.get("/auth/options", { config: { policy: "public" } }, async () =>
      authOptionsResponseSchema.parse({ signUp, demo }),
    );

    // Public sign-up exists only when SIGNUP_ENABLED says so (ADR 0016 D4, stop 2). Not registered means the generic 404, the same answer
    // as any unknown path: no route, no rate-limit bucket and no statement. Registering through an invitation is a separate route.
    if (signUp) {
      // One transaction: the user and the job commit together or not at all (ADR 0005 rule 1). The template is chosen here and only ids travel.
      // Every case runs the same statements and gets the same 202, so the answer says nothing about whether the address has an account.
      scope.post(
        "/auth/sign-up",
        { config: { policy: "public", rateLimit: ["sign-up-address", "sign-up-account"] } },
        async (request, reply) => {
          const body = signUpBodySchema.safeParse(request.body);
          // The reserved demo domain is refused like any address that cannot be one (going-public stop 6.2, M9): only the demo makes
          // accounts there, so a sign-up can never take a demo person's address. It says nothing about any account.
          if (
            !body.success ||
            !isPlainAddress(body.data.email) ||
            isReservedDemoAddress(body.data.email)
          ) {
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
    }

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
          // The same shape as /auth/me: a demo account has no password, so this is null in practice, but it is read, not assumed.
          demo: await demoField(user.id),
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

    // A verified account gets a reset link, an unverified one a fresh verification link (it has no password to reset), an unknown address
    // nothing. The same 202 for all three (ADR 0013, the flow table).
    scope.post(
      "/auth/forgot-password",
      { config: { policy: "public", rateLimit: ["forgot-address", "forgot-account"] } },
      emailForAddress((user) =>
        user.emailVerifiedAt === null ? "verify-email" : "password-reset",
      ),
    );

    // "As sign-up" (ADR 0013; the owner's decision (2), note N226): an unverified account gets a new verification link, which replaces the
    // earlier one (`issue`), and a verified account the account-exists email with no token. An unknown address gets nothing: resend takes no
    // name, so it creates no account.
    scope.post(
      "/auth/resend-verification",
      { config: { policy: "public", rateLimit: ["resend-address", "resend-account"] } },
      emailForAddress((user) =>
        user.emailVerifiedAt === null ? "verify-email" : "account-exists",
      ),
    );

    // The same order as verify (note N221): the rules that need no account first, then the token, then the hash outside any transaction; the
    // rule that needs the address after consume, with the rollback. Then, in ONE transaction that follows the lock order (consume holds the
    // users row): the new credential, EVERY session of the user deleted, and the password-changed email enqueued. No session is created.
    scope.post(
      "/auth/reset-password",
      { config: { policy: "public", rateLimit: ["reset-address"] } },
      async (request, reply) => {
        const body = resetPasswordBodySchema.safeParse(request.body);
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

        let reset: boolean;
        try {
          reset = await withUnscoped(database, async (unscoped) => {
            const consumed = await unscoped.authTokens.consume(
              "password_reset",
              emailTokenDigest(token),
            );
            if (consumed === null) return false;
            const user = await unscoped.users.findById(consumed.userId);
            if (user === null) return false;
            if (!validatePassword(password, { email: user.email }).ok) {
              throw new PasswordMatchesEmail();
            }
            await unscoped.credentials.set(user.id, passwordHash);
            await unscoped.sessions.deleteAllForUser(user.id);
            await unscoped.jobs.enqueue(
              "email.send",
              { userId: user.id, template: "password-changed" },
              { correlationId: request.id },
            );
            return true;
          });
        } catch (error) {
          if (error instanceof PasswordMatchesEmail) {
            return reply.code(400).send(passwordRejectedBody("password_rejected", request.id));
          }
          throw error;
        }
        if (!reset) return reply.code(400).send(invalidTokenBody(request.id));
        return resetPasswordResponseSchema.parse({ status: "password_reset" });
      },
    );

    // A session route with the CSRF token (the guards). The current password is checked OUTSIDE any transaction (no hash runs inside one), so
    // the write re-checks under the lock order (the owner's decision (8), note N226), and each refusal has one answer:
    //   * the new password fails the policy: 400 with its code, before any hash;
    //   * the current password is wrong: 400 invalid_current_password, the cookie left alone;
    //   * the credential changed between the check and the write (a reset, another change, a rehash): the same 400, nothing written;
    //   * this session was deleted in between (a logout-all, a reset): the one 401 that clears the cookie, and the credential rolls back.
    // On success: every OTHER session deleted, the current one replaced by a new id and a new CSRF token (the old cookie stops working), the
    // password-changed email enqueued, all in one transaction, and the answer carries the new CSRF token.
    scope.post(
      "/auth/change-password",
      { config: { policy: "session", rateLimit: ["change-password-account"] } },
      async (request, reply) => {
        const body = changePasswordBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        const { currentPassword, newPassword } = body.data;
        const identity = request.identity;
        const presented = request.cookies[session.cookieName];
        if (identity === null || presented === undefined) {
          return refuseSession(request, reply, session);
        }
        // A demo account has no password (N449 Q4): a clear refusal, before any read of a credential and before any hash, rather than
        // "the current password is not correct" (going-public stop 6.2).
        if ((await demoOf(identity.userId)) !== null) {
          return reply.code(403).send(demoAccountBody(request.id));
        }

        const account = await withUnscoped(database, async (unscoped) => {
          const user = await unscoped.users.findById(identity.userId);
          if (user === null) return null;
          const credential = await unscoped.credentials.get(user.id);
          return { user, passwordHash: credential?.passwordHash ?? null };
        });
        if (account === null) return refuseSession(request, reply, session);

        const policy = validatePassword(newPassword, { email: account.user.email });
        if (!policy.ok) {
          return reply
            .code(400)
            .send(passwordRejectedBody(rejectionCode(policy.reasons), request.id));
        }

        let newHash: string;
        try {
          const check = await checkPassword(currentPassword, account.passwordHash);
          if (!check.ok || account.passwordHash === null) {
            return reply.code(400).send(invalidCurrentPasswordBody(request.id));
          }
          newHash = await hashPassword(newPassword);
        } catch (error) {
          if (error instanceof PasswordBusyError) return passwordBusy(request, reply);
          throw error;
        }
        const verifiedAgainst = account.passwordHash;

        let issued: { rawId: string; csrfToken: string } | null;
        try {
          issued = await withUnscoped(database, async (unscoped) => {
            // The users row, then the credential row: the compare-and-set re-reads the hash under the lock.
            const replaced = await unscoped.credentials.replaceIfUnchanged(
              identity.userId,
              verifiedAgainst,
              newHash,
            );
            if (!replaced) return null;
            // Then the sessions: the current one must still exist, or the new credential rolls back.
            if (!(await unscoped.sessions.delete(sessionDigest(presented))))
              throw new SessionGone();
            await unscoped.sessions.deleteAllForUser(identity.userId);
            const rotated = await createSessionIn(unscoped, identity.userId, session);
            await unscoped.jobs.enqueue(
              "email.send",
              { userId: identity.userId, template: "password-changed" },
              { correlationId: request.id },
            );
            return rotated;
          });
        } catch (error) {
          if (error instanceof SessionGone) return refuseSession(request, reply, session);
          throw error;
        }
        if (issued === null) return reply.code(400).send(invalidCurrentPasswordBody(request.id));
        setSessionCookie(reply, issued.rawId, session);
        return changePasswordResponseSchema.parse({ csrfToken: issued.csrfToken });
      },
    );

    // A session route, so the guards prove the cookie and the CSRF token. Every session of the user goes, this one included.
    scope.post("/auth/logout-all", { config: { policy: "session" } }, async (request, reply) => {
      const identity = request.identity;
      if (identity === null) return refuseSession(request, reply, session);
      await withUnscoped(database, (unscoped) =>
        unscoped.sessions.deleteAllForUser(identity.userId),
      );
      clearSessionCookie(reply, session);
      return reply.code(204).send();
    });
  };
}
