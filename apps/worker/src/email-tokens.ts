import { emailTokenDigest, newEmailToken } from "@saas/core";
import type { JobScope, UnscopedScope } from "@saas/db";
import { EMAIL_VERIFICATION_TTL_SECONDS, PASSWORD_RESET_TTL_SECONDS } from "@saas/shared";

// The ONE file of the worker that may call `authTokens.issue` (the owner's decisions, notes N221 and N226): ADR 0005 and ADR 0013 have the
// handler make the token, because a job payload may not hold a secret. The lint rule `auth:sensitive-callers` and the scan in tools/ allow
// exactly this file and this function; every other sensitive function stays banned here, and every other worker file stays banned from this
// one. Each function FIXES its purpose and its lifetime: neither takes a purpose, so the template that calls it decides which token it gets,
// and a scan in tools/ holds that the `issue` calls of this file name exactly `email_verification` and `password_reset`, as literals.

/**
 * Makes a token, stores only its hash in the caller's transaction, and returns the raw token for the link. `issue` replaces the user's live
 * token of the same purpose, so a retry of the job, or a second request, invalidates the link of the earlier one (ADR 0005). The token is
 * never logged or put in a payload.
 */
export async function issueVerificationToken(
  scope: Pick<UnscopedScope, "authTokens">,
  userId: string,
): Promise<string> {
  const token = newEmailToken();
  await scope.authTokens.issue({
    userId,
    purpose: "email_verification",
    tokenHash: emailTokenDigest(token),
    ttlSeconds: EMAIL_VERIFICATION_TTL_SECONDS,
  });
  return token;
}

/** The same for a password reset: 1 hour (ADR 0013 D1 rule 4). */
export async function issuePasswordResetToken(
  scope: Pick<UnscopedScope, "authTokens">,
  userId: string,
): Promise<string> {
  const token = newEmailToken();
  await scope.authTokens.issue({
    userId,
    purpose: "password_reset",
    tokenHash: emailTokenDigest(token),
    ttlSeconds: PASSWORD_RESET_TTL_SECONDS,
  });
  return token;
}

/**
 * The invitation token (ADR 0014, orgs-and-invites stop 4a): 32 random bytes, of which only the SHA-256 is stored, in the job's
 * transaction, replacing any earlier hash, so a retry of the job makes the link of the earlier attempt stop working. Null when the
 * invitation is gone or expired (nothing must be sent). Like the two above, the raw token is never logged or put in a payload.
 */
export async function issueInvitationToken(
  scope: Pick<JobScope, "invitations">,
  invitationId: string,
): Promise<string | null> {
  const token = newEmailToken();
  const stored = await scope.invitations.storeTokenHash(invitationId, emailTokenDigest(token));
  return stored ? token : null;
}
