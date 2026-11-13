// Deliberate violations: the sensitive data functions used outside the auth module, in every spelling the rule reads.
// Linted as "apps/api/src/auth-callers-violations.ts".

// expect: no-restricted-syntax auth:sensitive-callers sessions-create
scope.sessions.create({ userId });
// expect: no-restricted-syntax auth:sensitive-callers credentials-set
scope.credentials.set({ userId, passwordHash });
// expect: no-restricted-syntax auth:sensitive-callers credentials-replace
scope.credentials.replaceIfUnchanged(userId, expected, next);
// expect: no-restricted-syntax auth:sensitive-callers tokens-issue
scope.authTokens.issue({ userId, purpose });
// expect: no-restricted-syntax auth:sensitive-callers tokens-consume
scope.authTokens.consume({ tokenHash });
// expect: no-restricted-syntax auth:sensitive-callers mark-verified
scope.users.markEmailVerified({ userId });
// expect: no-restricted-syntax auth:sensitive-callers computed-function
scope.sessions["create"]({ userId });
// expect: no-restricted-syntax auth:sensitive-callers computed-group
scope["sessions"].create({ userId });
// expect: no-restricted-syntax auth:sensitive-callers computed-both
scope["authTokens"]["consume"]({ tokenHash });
// expect: no-restricted-syntax auth:sensitive-callers optional-chain
scope.sessions?.create({ userId });
// expect: no-restricted-syntax auth:sensitive-callers reference
const create = scope.sessions.create;
// expect: no-restricted-syntax auth:sensitive-callers deep-object
handle.unscoped.users.markEmailVerified({ userId });
