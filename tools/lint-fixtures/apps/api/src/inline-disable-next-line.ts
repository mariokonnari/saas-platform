// Deliberate violations: a next-line disable comment must not hide the violation (noInlineConfig).
// Linted by tools/test/lint-boundaries.test.ts as "apps/api/src/inline-disable-next-line.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:driver static
// eslint-disable-next-line no-restricted-imports
import a from "pg";
