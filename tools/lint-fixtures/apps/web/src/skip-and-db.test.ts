// Deliberate violations: in apps/web tests the @saas/db boundary and the skipped-test rule both still apply.
// Linted by tools/test/lint-boundaries.test.ts as "apps/web/src/skip-and-db.test.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-syntax tests:no-skip only
it.only("a", () => {});
// expect: no-restricted-imports boundary:web-db static
import a from "@saas/db";
// expect: no-restricted-syntax boundary:web-db dynamic
export const b = await import("@saas/db");
