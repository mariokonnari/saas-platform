// A test of apps/api is under the same rule: a child logger there would hide a leak the redaction tests are meant to find. Linted as
// "apps/api/test/no-child-logger-in-test.ts".

// expect: no-restricted-syntax server:no-child-logger test-folder
app.log.child({ part: "y" });
