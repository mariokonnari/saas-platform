// The ONE worker file that may call authTokens.issue (notes N221 and N226). Linted as "apps/worker/src/email-tokens.ts". The others stay banned.
scope.authTokens.issue({ userId, purpose: "email_verification" });
scope.authTokens.issue({ userId, purpose: "password_reset" });

// expect: no-restricted-syntax auth:sensitive-callers token-file-session
scope.sessions.create({ userId });
// expect: no-restricted-syntax auth:sensitive-callers token-file-consume
scope.authTokens.consume({ tokenHash });
// expect: no-restricted-syntax auth:sensitive-callers token-file-replace
scope.credentials.replaceIfUnchanged(userId, expected, next);
