// Deliberate violations: packages/core importing the data layer or an app, in every import form. It is server-side
// infrastructure only (ADR 0007 amendment of 2026-11-02, note N145). Linted as "packages/core/src/core-isolation-db.ts".

// expect: no-restricted-imports boundary:core-isolation static
import { a } from "@saas/db";
// expect: no-restricted-imports boundary:core-isolation type-only
import type { T } from "@saas/db";
// expect: no-restricted-imports boundary:core-isolation inline-type
import { type U } from "@saas/db";
// expect: no-restricted-imports boundary:core-isolation reexport
export { V } from "@saas/db";
// expect: no-restricted-imports boundary:core-isolation reexport
export * from "@saas/db";
// expect: no-restricted-syntax boundary:core-isolation dynamic
export const d = await import("@saas/db");
// expect: no-restricted-syntax boundary:core-isolation dynamic-template
export const e = await import(`@saas/db`);
// expect: no-restricted-syntax boundary:core-isolation require
export const f = require("@saas/db");
// expect: no-restricted-imports boundary:core-isolation import-equals
import g = require("@saas/db");
// expect: no-restricted-syntax boundary:core-isolation import-type
export type K = import("@saas/db").Thing;
