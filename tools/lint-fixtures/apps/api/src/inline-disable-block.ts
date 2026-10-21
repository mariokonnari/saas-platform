// Deliberate violations: a block disable comment must not hide the violation (noInlineConfig).
// Linted by tools/test/lint-boundaries.test.ts as "apps/api/src/inline-disable-block.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

/* eslint-disable no-restricted-imports, no-restricted-syntax */
// expect: no-restricted-imports boundary:driver static
import a from "pg";
// expect: no-restricted-syntax boundary:driver dynamic
export const b = await import("pg");
