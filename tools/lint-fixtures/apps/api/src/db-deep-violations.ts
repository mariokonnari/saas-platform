// Deliberate violations: apps/api importing something other than the public entry of @saas/db
// (ADR 0001 rule 7, ADR 0007 rule 1). Linted by tools/test/lint-boundaries.test.ts as
// "apps/api/src/db-deep-violations.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:db-deep static
import a from "@saas/db/dist/src/migrate.js";
// expect: no-restricted-imports boundary:db-deep type-only
import type { B } from "@saas/db/dist/src/index.js";
// expect: no-restricted-imports boundary:db-deep inline-type
import { type C } from "@saas/db/src/index.js";
// expect: no-restricted-imports boundary:db-deep reexport
export * from "@saas/db/jobs";
// expect: no-restricted-imports boundary:db-deep reexport
export { D } from "@saas/db/jobs";
// expect: no-restricted-imports boundary:db-deep reexport
export type { E } from "@saas/db/jobs";
// expect: no-restricted-syntax boundary:db-deep dynamic
export const f = await import("@saas/db/dist/src/migrate.js");
// expect: no-restricted-syntax boundary:db-deep dynamic-template
export const g = await import(`@saas/db/dist/src/migrate.js`);
// expect: no-restricted-syntax boundary:db-deep require
export const h = require("@saas/db/dist/src/migrate.js");
// expect: no-restricted-imports boundary:db-deep import-equals
import i = require("@saas/db/dist/src/migrate.js");
// expect: no-restricted-syntax boundary:db-deep import-type
export type J = import("@saas/db/dist/src/migrate.js").K;
// expect: no-restricted-imports boundary:db-deep trailing-slash
import j from "@saas/db/";
// expect: no-restricted-imports boundary:db-deep ops-trailing-slash
import jo from "@saas/db/ops/";
// expect: no-restricted-imports boundary:db-deep ops-subpath
import jp from "@saas/db/ops/migrate.js";
// expect: no-restricted-imports boundary:db-deep ops-extension
import jq from "@saas/db/ops.js";
// ESLint matches a pattern case-insensitively, so this is judged by boundary:db-ops, not by db-deep. Either way an app
// cannot import it (and Node refuses the path: package exports are case-sensitive).
// expect: no-restricted-imports boundary:db-ops ops-case
import jr from "@saas/db/OPS";
// expect: no-restricted-imports boundary:db-deep node-modules
import k from "../../node_modules/@saas/db/dist/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
import l from "../../../packages/db/src/migrate.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-package-folder
import m from "../../../packages/db";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-backslash
import n from "..\\..\\..\\packages\\db\\src\\migrate.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-type-only
import type { O } from "../../../packages/db/dist/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-dynamic
export const p = await import("../../../packages/db/src/migrate.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-require
export const q = require("../../../packages/db/src/migrate.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-reexport
export * from "../../../packages/db/src/migrate.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative-import-type
export type R = import("../../../packages/db/src/migrate.js").S;
