import {
  accountExists,
  invitationEmail,
  MailerError,
  messageIdFor,
  passwordChanged,
  passwordReset,
  testEmail,
  verifyEmail,
  buildLink,
  type Mailer,
  type RenderedEmail,
} from "@saas/core";
import {
  cleanupExpiredAuth,
  PermanentJobError,
  type JobHandlers,
  type UnscopedScope,
} from "@saas/db";
import {
  AUTH_CLEANUP_BATCH_SIZE,
  RATE_LIMIT_CLEANUP_AFTER_SECONDS,
  type EmailTemplate,
} from "@saas/shared";
import {
  issueInvitationToken,
  issuePasswordResetToken,
  issueVerificationToken,
} from "./email-tokens.js";

/** The part of a logger the handlers need. @saas/core's logger fits. */
export interface HandlerLog {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface HandlerDeps {
  log: HandlerLog;
  mailer: Mailer;
  /** `APP_BASE_URL`: every link in a message starts here. */
  baseUrl: string;
  /** Whether the base URL must be https (`NODE_ENV=production`). */
  production: boolean;
  /** The domain of `MAIL_FROM`: the right-hand side of the Message-ID. */
  messageIdDomain: string;
}

/** The user of the job no longer exists (deleted or erased between the enqueue and the send). Retrying cannot bring it back. */
export class RecipientGoneError extends PermanentJobError {
  override name = "RecipientGoneError";
  readonly code = "RECIPIENT_GONE";
}

/** The mail server refused the message for good (an SMTP 5xx, or a message the guard refused). `code` is the mailer's code and reply code. */
export class MailRejectedError extends PermanentJobError {
  override name = "MailRejectedError";
  readonly code: string;
  constructor(cause: MailerError) {
    super("the mail was rejected");
    this.code =
      cause.responseCode === undefined ? cause.code : `${cause.code}:${cause.responseCode}`;
  }
}

/** Builds a link from the configured base; a secret travels only in `fragment` (ADR 0013 D1 rule 1). */
type MakeLink = (path: string, fragment?: Readonly<Record<string, string>>) => string;

/**
 * Runs inside the handler's one transaction: `verify-email` and `password-reset` store the token's hash here, so nothing is sent for a token
 * that was not saved. The template decides the purpose: each case calls the function of email-tokens.ts that fixes it.
 */
async function prepareMessage(
  template: EmailTemplate,
  user: { id: string; name: string },
  scope: UnscopedScope,
  link: MakeLink,
): Promise<RenderedEmail> {
  const { name } = user;
  switch (template) {
    case "test-email":
      return testEmail({ name, link });
    case "verify-email": {
      const token = await issueVerificationToken(scope, user.id);
      return verifyEmail({ name, link: link("/verify", { token }) });
    }
    case "account-exists":
      return accountExists({
        name,
        loginLink: link("/login"),
        resetLink: link("/forgot-password"),
      });
    case "password-reset": {
      const token = await issuePasswordResetToken(scope, user.id);
      // `/reset#token=...`, the path of ADR 0013 D1 rule 1 (the owner's decision (3), note N226).
      return passwordReset({ name, link: link("/reset", { token }) });
    }
    case "password-changed":
      // No token and no link that changes anything (note N226).
      return passwordChanged({
        name,
        loginLink: link("/login"),
        resetLink: link("/forgot-password"),
      });
  }
}

/**
 * The job handlers of the worker, one per system queue of the registry (a missing one is a compile error).
 *
 * `email.send` (sub-step 6, replacing the TEMPORARY handler of 5a). The payload holds a user id and a template NAME, never an
 * address (ADR 0005 rule 3): the address is read here, through the unscoped scope, and lives only in memory for the send.
 *
 *   1. Read the user and, for `verify-email`, store the hash of a new token that replaces any live one (ADR 0005: the retry of a job
 *      invalidates the link of the earlier attempt). The scope's transaction CLOSES before the send, so a slow mail server never holds a
 *      database connection. A user that is gone is a `RecipientGoneError` (permanent, a distinct class): a dead-letter entry that support can find.
 *   2. Send what was rendered, with a Message-ID made from the JOB id. A retry of the same job sends the same Message-ID.
 *   3. A permanent `MailerError` becomes a `MailRejectedError` (a `PermanentJobError`: dead-letter queue, no retries). A transient
 *      one is rethrown and the policy retries it with backoff (5 retries).
 *
 * THE DUPLICATE WINDOW, as ADR 0005 accepted it and decision D6 kept it (no send ledger, note N144): if this process sends and
 * then dies, or the connection to the database fails, before pg-boss records the job as completed, the job runs again and the
 * message is sent twice. The two copies carry the SAME Message-ID, so a person or a mail client can recognize the duplicate; nothing
 * suppresses it. Two jobs enqueued with the same dedupe key after the first completed are two jobs, with two Message-IDs.
 *
 * Logging: ids, the template name, the attempt and, on a failure, the kind, the error class, the code and the reply code. Never an
 * address, a subject, a body, a link or an SMTP error message (those echo `RCPT TO:<address>`).
 */
export function createHandlers({
  log,
  mailer,
  baseUrl,
  production,
  messageIdDomain,
}: HandlerDeps): JobHandlers {
  const link: MakeLink = (path, fragment) =>
    buildLink(baseUrl, path, {}, { production, ...(fragment === undefined ? {} : { fragment }) });

  /** Sends one rendered message with the job's Message-ID. A permanent failure is a MailRejectedError; a transient one is rethrown. */
  async function deliver(
    ids: Record<string, unknown>,
    jobId: string,
    to: string,
    message: RenderedEmail,
  ): Promise<void> {
    try {
      await mailer.send({ to, ...message, messageId: messageIdFor(jobId, messageIdDomain) });
    } catch (error) {
      if (!(error instanceof MailerError)) throw error;
      log.warn(
        {
          ...ids,
          kind: error.kind,
          errorClass: error.name,
          errorCode: error.code,
          ...(error.responseCode === undefined ? {} : { responseCode: error.responseCode }),
        },
        "email send failed",
      );
      throw error.kind === "permanent" ? new MailRejectedError(error) : error;
    }
  }

  return {
    "email.send": async ({ payload, jobId, attempt, correlationId, signal }, context) => {
      const ids = {
        jobId,
        userId: payload.userId,
        template: payload.template,
        correlationId,
        attempt,
      };

      const prepared = await context.unscoped(async (scope) => {
        const user = await scope.users.findById(payload.userId);
        if (user === null) return null;
        return {
          to: user.email,
          message: await prepareMessage(payload.template, user, scope, link),
        };
      });
      if (prepared === null) {
        log.warn(ids, "email recipient no longer exists");
        throw new RecipientGoneError("the recipient no longer exists");
      }

      signal.throwIfAborted();
      await deliver(ids, jobId, prepared.to, prepared.message);
      log.info(ids, "email sent");
    },

    // The invitation email, the first TENANT job (ADR 0014, orgs-and-invites stop 4a; register row 24). The payload holds the invitation's
    // id and nothing else; the job layer gave this handler its organization (a JobContext it keeps to itself).
    //
    //   1. In ONE short transaction of the job scope: `findForSend` loads the LIVE invitation in this organization, locking its row (gone,
    //      revoked or expired: nothing is sent, the job completes), and decides in the data layer whether the inviter STILL may invite
    //      this role (D15: removed, demoted below invitation:create, or below the role assignment rule: nothing is sent; this file reads
    //      no role, the guard of tools/src/policy/authorization-reach.ts); make a token and store only its hash, replacing any
    //      earlier one (a retry makes the earlier link stop working). The transaction CLOSES before the send (the owner's choice B at
    //      stop 4a, the rule of email.send: a slow mail server never holds a connection or the row).
    //   2. Send `/invitations/accept#token=...` (the token in the fragment, ADR 0013 D1 rule 1) with a Message-ID made from the job id.
    //   STATED LIMIT of choice B: a revoke that commits after step 1 and before step 2 does not stop the email; its link is then dead
    //   (the row and its hash are gone), so it opens the one 400. A revoke that commits before step 1 leaves nothing to send.
    //
    // Logging: ids, the attempt and the outcome. Never the address, the organization's name, the token or the link. The email names no role.
    "invitation.send": async ({ payload, jobId, attempt, correlationId, signal }, context) => {
      const ids = {
        jobId,
        organizationId: context.organizationId,
        invitationId: payload.invitationId,
        correlationId,
        attempt,
      };
      const prepared = await context.scoped(async (scope) => {
        // The data layer decides "gone" and D15 (the inviter's fresh role), so this file reads no role.
        const check = await scope.invitations.findForSend(payload.invitationId);
        if (check.status === "gone") return { outcome: "gone" } as const;
        if (check.status === "inviter_refused") return { outcome: "inviter_refused" } as const;
        const organization = await scope.organization.get();
        if (organization === null) return { outcome: "gone" } as const;
        const token = await issueInvitationToken(scope, check.invitation.id);
        if (token === null) return { outcome: "gone" } as const;
        return {
          outcome: "send",
          to: check.invitation.email,
          message: invitationEmail({
            organizationName: organization.name,
            link: link("/invitations/accept", { token }),
            expiresAt: check.invitation.expiresAt,
          }),
        } as const;
      });
      if (prepared.outcome === "gone") {
        log.info(ids, "invitation no longer pending, nothing sent");
        return;
      }
      if (prepared.outcome === "inviter_refused") {
        log.warn(ids, "inviter may no longer invite, nothing sent");
        return;
      }
      signal.throwIfAborted();
      await deliver(ids, jobId, prepared.to, prepared.message);
      log.info(ids, "invitation email sent");
    },

    // The auth cleanup (stop 6, note N229): bounded batches through the unscoped scope (`cleanupExpiredAuth` in packages/db says how it
    // holds locks). The one line it writes holds the job's ids and COUNTS only: no row is read into this process, so there is no address,
    // token or hash to leak. The job's signal (its expiry, or a graceful stop) ends the pass between two batches.
    "auth.cleanup": async ({ jobId, attempt, correlationId, signal }, context) => {
      const counts = await cleanupExpiredAuth(context.unscoped, {
        batchSize: AUTH_CLEANUP_BATCH_SIZE,
        rateLimitRetainSeconds: RATE_LIMIT_CLEANUP_AFTER_SECONDS,
        signal,
      });
      // The field names avoid the logger's redaction words on purpose ("session" is a whole word, "token" a substring, note N206), so
      // that a COUNT is not replaced by [REDACTED]: logins are rows of sessions, one-time codes rows of auth_tokens, counters rows of
      // rate_limits. The redaction stays as it is; these are numbers.
      log.info(
        {
          jobId,
          correlationId,
          attempt,
          deletedLogins: counts.sessions,
          deletedOneTimeCodes: counts.authTokens,
          deletedCounters: counts.rateLimits,
          batches: counts.batches,
        },
        "auth cleanup finished",
      );
    },
  };
}
