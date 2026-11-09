// The ONE worker file that may call authTokens.issue (note N221). Linted as "apps/worker/src/verification-token.ts". The other four stay banned.
scope.authTokens.issue({ userId });

// expect: no-restricted-syntax auth:sensitive-callers token-file-session
scope.sessions.create({ userId });
// expect: no-restricted-syntax auth:sensitive-callers token-file-consume
scope.authTokens.consume({ tokenHash });
