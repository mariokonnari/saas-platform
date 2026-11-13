// The auth module (apps/api/src/auth) is the one place the sensitive functions may be used. Linted as
// "apps/api/src/auth/auth-callers-allowed.ts". The child-logger ban still applies there; this file has none. No expectations.
scope.sessions.create({ userId });
scope.credentials.set({ userId, passwordHash });
scope.credentials.replaceIfUnchanged(userId, expected, next);
scope.authTokens.issue({ userId, purpose });
scope.authTokens.consume({ tokenHash });
scope.users.markEmailVerified({ userId });
