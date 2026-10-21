// Deliberate violations: apps/web importing apps/ops and tools/.
// Linted by tools/test/lint-boundaries.test.ts as "apps/web/src/imports-ops-and-tools.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:ops static
import a from "@saas/ops";
// expect: no-restricted-imports boundary:tools static
import b from "@saas/tools";
