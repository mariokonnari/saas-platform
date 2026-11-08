// The worker may not use the five functions either. Linted as "apps/worker/src/auth-callers-violations.ts".

// expect: no-restricted-syntax auth:sensitive-callers worker
scope.sessions.create({ userId });
// expect: no-restricted-syntax auth:sensitive-callers worker-mark-verified
scope.users.markEmailVerified({ userId });
