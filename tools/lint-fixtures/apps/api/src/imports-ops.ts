// Deliberate violations: importing apps/ops (ADR 0007 amendment: nothing imports it).
// Linted by tools/test/lint-boundaries.test.ts as "apps/api/src/imports-ops.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:ops static
import a from "@saas/ops";
// expect: no-restricted-imports boundary:ops type-only
import type { B } from "@saas/ops";
// expect: no-restricted-imports boundary:ops inline-type
import { type C } from "@saas/ops";
// expect: no-restricted-imports boundary:ops reexport
export * from "@saas/ops";
// expect: no-restricted-imports boundary:ops reexport
export { D } from "@saas/ops";
// expect: no-restricted-imports boundary:ops reexport
export type { E } from "@saas/ops";
// expect: no-restricted-syntax boundary:ops dynamic
export const f = await import("@saas/ops");
// expect: no-restricted-syntax boundary:ops dynamic-template
export const g = await import(`@saas/ops`);
// expect: no-restricted-syntax boundary:ops require
export const h = require("@saas/ops");
// expect: no-restricted-imports boundary:ops import-equals
import i = require("@saas/ops");
// expect: no-restricted-syntax boundary:ops import-type
export type J = import("@saas/ops").K;
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
// expect: no-restricted-imports boundary:ops relative
import l from "../../../apps/ops/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-dynamic
// expect: no-restricted-syntax boundary:ops relative-dynamic
export const m = await import("../../../apps/ops/src/index.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-require
// expect: no-restricted-syntax boundary:ops relative-require
export const n = require("../../../apps/ops/src/index.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-reexport
// expect: no-restricted-imports boundary:ops relative-reexport
export * from "../../../apps/ops/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-import-type
// expect: no-restricted-syntax boundary:ops relative-import-type
export type O = import("../../../apps/ops/src/index.js").P;
