// Deliberate violations: apps/web importing @saas/db (ADR 0007 rule 1).
// Linted by tools/test/lint-boundaries.test.ts as "apps/web/src/web-imports-db.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:web-db static
import a from "@saas/db";
// expect: no-restricted-imports boundary:web-db type-only
import type { B } from "@saas/db";
// expect: no-restricted-imports boundary:web-db inline-type
import { type C } from "@saas/db";
// expect: no-restricted-imports boundary:web-db reexport
export * from "@saas/db";
// expect: no-restricted-imports boundary:web-db reexport
export { D } from "@saas/db";
// expect: no-restricted-imports boundary:web-db reexport
export type { E } from "@saas/db";
// expect: no-restricted-syntax boundary:web-db dynamic
export const f = await import("@saas/db");
// expect: no-restricted-syntax boundary:web-db dynamic-template
export const g = await import(`@saas/db`);
// expect: no-restricted-syntax boundary:web-db require
export const h = require("@saas/db");
// expect: no-restricted-imports boundary:web-db import-equals
import i = require("@saas/db");
// expect: no-restricted-syntax boundary:web-db import-type
export type J = import("@saas/db").K;
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
// expect: no-restricted-imports boundary:web-db relative
import l from "../../../packages/db/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-dynamic
// expect: no-restricted-syntax boundary:web-db relative-dynamic
export const m = await import("../../../packages/db/src/index.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-require
// expect: no-restricted-syntax boundary:web-db relative-require
export const n = require("../../../packages/db/src/index.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-reexport
// expect: no-restricted-imports boundary:web-db relative-reexport
export * from "../../../packages/db/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-import-type
// expect: no-restricted-syntax boundary:web-db relative-import-type
export type O = import("../../../packages/db/src/index.js").P;
