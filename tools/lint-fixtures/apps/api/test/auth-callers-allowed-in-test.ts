// A test of apps/api is outside the five-function rule (it is not shipped; it needs fixtures). Linted as
// "apps/api/test/auth-callers-allowed-in-test.ts". No expectations.
scope.sessions.create({ userId });
scope.credentials.set({ userId, passwordHash });
