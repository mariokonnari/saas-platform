// Deliberate violations: a skipped test in a file under a test/ folder that is not named *.test.ts.
// Linted by tools/test/lint-boundaries.test.ts as "apps/api/test/skip-in-test-folder.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-syntax tests:no-skip skip
it.skip("a", () => {});
