// Inside the auth module only the five-function ban is lifted; the child-logger ban is not. Linted as
// "apps/api/src/auth/child-logger-still-banned.ts".

// expect: no-restricted-syntax server:no-child-logger auth-module
request.log.child({ part: "y" });
