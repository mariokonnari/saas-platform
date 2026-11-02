// Deliberate violations: apps/ops importing the driver itself. It may import @saas/db and @saas/shared, never the driver (ADR 0007 amendment).
// Linted by tools/test/lint-boundaries.test.ts as "apps/ops/src/ops-imports-driver.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:driver static
import a from "pg";
// expect: no-restricted-imports boundary:driver type-only
import type { B } from "pg";
// expect: no-restricted-imports boundary:driver inline-type
import { type C } from "pg";
// expect: no-restricted-imports boundary:driver reexport
export * from "pg";
// expect: no-restricted-imports boundary:driver reexport
export { D } from "pg";
// expect: no-restricted-imports boundary:driver reexport
export type { E } from "pg";
// expect: no-restricted-syntax boundary:driver dynamic
export const f = await import("pg");
// expect: no-restricted-syntax boundary:driver dynamic-template
export const g = await import(`pg`);
// expect: no-restricted-syntax boundary:driver require
export const h = require("pg");
// expect: no-restricted-imports boundary:driver import-equals
import i = require("pg");
// expect: no-restricted-syntax boundary:driver import-type
export type J = import("pg").K;
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
// expect: no-restricted-imports boundary:driver relative
import l from "../../../packages/db/node_modules/pg/lib/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-dynamic
// expect: no-restricted-syntax boundary:driver relative-dynamic
export const m = await import("../../../packages/db/node_modules/pg/lib/index.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-require
// expect: no-restricted-syntax boundary:driver relative-require
export const n = require("../../../packages/db/node_modules/pg/lib/index.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-reexport
// expect: no-restricted-imports boundary:driver relative-reexport
export * from "../../../packages/db/node_modules/pg/lib/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-import-type
// expect: no-restricted-syntax boundary:driver relative-import-type
export type O = import("../../../packages/db/node_modules/pg/lib/index.js").P;
