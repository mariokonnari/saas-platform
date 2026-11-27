// The API's auth module may use the auth functions, but not the invitation token's hash (N355): only the worker's token file may.
// Linted as "apps/api/src/auth/store-hash-violation.ts".

// expect: no-restricted-syntax auth:sensitive-callers auth-store-hash
scope.invitations.storeTokenHash(invitationId, hash);
