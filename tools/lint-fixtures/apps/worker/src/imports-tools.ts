// Deliberate violations: importing tools/ (decision note N16: nothing imports it).
// Linted by tools/test/lint-boundaries.test.ts as "apps/worker/src/imports-tools.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:tools static
import a from "@saas/tools";
// expect: no-restricted-imports boundary:tools type-only
import type { B } from "@saas/tools";
// expect: no-restricted-imports boundary:tools inline-type
import { type C } from "@saas/tools";
// expect: no-restricted-imports boundary:tools reexport
export * from "@saas/tools";
// expect: no-restricted-imports boundary:tools reexport
export { D } from "@saas/tools";
// expect: no-restricted-imports boundary:tools reexport
export type { E } from "@saas/tools";
// expect: no-restricted-syntax boundary:tools dynamic
export const f = await import("@saas/tools");
// expect: no-restricted-syntax boundary:tools dynamic-template
export const g = await import(`@saas/tools`);
// expect: no-restricted-syntax boundary:tools require
export const h = require("@saas/tools");
// expect: no-restricted-imports boundary:tools import-equals
import i = require("@saas/tools");
// expect: no-restricted-syntax boundary:tools import-type
export type J = import("@saas/tools").K;
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
// expect: no-restricted-imports boundary:tools relative
import l from "../../../tools/src/skipped-test-guard/check.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-dynamic
// expect: no-restricted-syntax boundary:tools relative-dynamic
export const m = await import("../../../tools/src/skipped-test-guard/check.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-require
// expect: no-restricted-syntax boundary:tools relative-require
export const n = require("../../../tools/src/skipped-test-guard/check.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-reexport
// expect: no-restricted-imports boundary:tools relative-reexport
export * from "../../../tools/src/skipped-test-guard/check.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-import-type
// expect: no-restricted-syntax boundary:tools relative-import-type
export type O = import("../../../tools/src/skipped-test-guard/check.js").P;
