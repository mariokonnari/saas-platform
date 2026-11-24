// The worker may not use the five functions either. Linted as "apps/worker/src/auth-callers-violations.ts".

// expect: no-restricted-syntax auth:sensitive-callers worker
scope.sessions.create({ userId });
// expect: no-restricted-syntax auth:sensitive-callers worker-mark-verified
scope.users.markEmailVerified({ userId });
// authTokens.issue is banned here too: only verification-token.ts may use it (note N221).
// expect: no-restricted-syntax auth:sensitive-callers worker-issue
scope.authTokens.issue({ userId });
// The compare-and-set of change password (stop 5b, note N226) is banned here too.
// expect: no-restricted-syntax auth:sensitive-callers worker-replace
scope.credentials.replaceIfUnchanged(userId, expected, next);
// The invitation token's hash (N355): not in the handler or any other worker file, only in email-tokens.ts.
// expect: no-restricted-syntax auth:sensitive-callers worker-store-hash
scope.invitations.storeTokenHash(invitationId, hash);
