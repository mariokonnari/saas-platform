// Deliberate violations: in packages/db tests both the ops boundary and the skipped-test rule still apply.
// Linted by tools/test/lint-boundaries.test.ts as "packages/db/src/skip-and-ops.test.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-syntax tests:no-skip skip
it.skip("a", () => {});
// expect: no-restricted-imports boundary:ops static
import a from "@saas/ops";
