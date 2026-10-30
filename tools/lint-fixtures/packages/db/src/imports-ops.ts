// Deliberate violations: packages/db importing apps/ops. It may import the driver, never apps/ops.
// Linted by tools/test/lint-boundaries.test.ts as "packages/db/src/imports-ops.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:ops static
import a from "@saas/ops";
// expect: no-restricted-syntax boundary:ops dynamic
export const b = await import("@saas/ops");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
// expect: no-restricted-imports boundary:ops relative
import c from "../../../apps/ops/src/index.js";
