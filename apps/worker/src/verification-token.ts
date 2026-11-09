import { emailTokenDigest, newEmailToken } from "@saas/core";
import type { UnscopedScope } from "@saas/db";
import { EMAIL_VERIFICATION_TTL_SECONDS } from "@saas/shared";

// The ONE file of the worker that may call `authTokens.issue` (the owner's decision, note N221): ADR 0005 and ADR 0013 have the handler make
// the token, because a job payload may not hold a secret. The lint rule `auth:sensitive-callers` and the scan in tools/ allow exactly this
// file and this function; every other sensitive function stays banned here, and every other worker file stays banned from this one.

/**
 * Makes a token, stores only its hash in the caller's transaction, and returns the raw token for the link. `issue` replaces the user's live
 * token, so a retry of the job invalidates the link of the earlier attempt (ADR 0005). The token is never logged or put in a payload.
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
