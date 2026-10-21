// Deliberate violations: apps/web importing the ORM.
// Linted by tools/test/lint-boundaries.test.ts as "apps/web/src/web-imports-driver.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:driver static
import a from "drizzle-orm/pg-core";
// expect: no-restricted-imports boundary:driver type-only
import type { B } from "drizzle-orm/pg-core";
// expect: no-restricted-imports boundary:driver inline-type
import { type C } from "drizzle-orm/pg-core";
// expect: no-restricted-imports boundary:driver reexport
export * from "drizzle-orm/pg-core";
// expect: no-restricted-imports boundary:driver reexport
export { D } from "drizzle-orm/pg-core";
// expect: no-restricted-imports boundary:driver reexport
export type { E } from "drizzle-orm/pg-core";
// expect: no-restricted-syntax boundary:driver dynamic
export const f = await import("drizzle-orm/pg-core");
// expect: no-restricted-syntax boundary:driver dynamic-template
export const g = await import(`drizzle-orm/pg-core`);
// expect: no-restricted-syntax boundary:driver require
export const h = require("drizzle-orm/pg-core");
// expect: no-restricted-imports boundary:driver import-equals
import i = require("drizzle-orm/pg-core");
// expect: no-restricted-syntax boundary:driver import-type
export type J = import("drizzle-orm/pg-core").K;
// expect: no-restricted-imports boundary:driver relative
import l from "../../../node_modules/.pnpm/drizzle-orm@0.45.4/node_modules/drizzle-orm/index.js";
// expect: no-restricted-syntax boundary:driver relative-dynamic
export const m = await import("../../../node_modules/.pnpm/drizzle-orm@0.45.4/node_modules/drizzle-orm/index.js");
// expect: no-restricted-syntax boundary:driver relative-require
export const n = require("../../../node_modules/.pnpm/drizzle-orm@0.45.4/node_modules/drizzle-orm/index.js");
// expect: no-restricted-imports boundary:driver relative-reexport
export * from "../../../node_modules/.pnpm/drizzle-orm@0.45.4/node_modules/drizzle-orm/index.js";
// expect: no-restricted-syntax boundary:driver relative-import-type
export type O = import("../../../node_modules/.pnpm/drizzle-orm@0.45.4/node_modules/drizzle-orm/index.js").P;
