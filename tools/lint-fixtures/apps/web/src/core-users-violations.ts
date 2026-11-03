// Deliberate violations: apps/web importing @saas/core. Only the server apps may (ADR 0007 amendment of 2026-11-02, note N145).
// Linted as "apps/web/src/core-users-violations.ts".

// expect: no-restricted-imports boundary:core-users static
import { a } from "@saas/core";
// expect: no-restricted-imports boundary:core-users type-only
import type { T } from "@saas/core";
// expect: no-restricted-imports boundary:core-users inline-type
import { type U } from "@saas/core";
// expect: no-restricted-imports boundary:core-users reexport
export { V } from "@saas/core";
// expect: no-restricted-imports boundary:core-users reexport
export * from "@saas/core";
// expect: no-restricted-syntax boundary:core-users dynamic
export const d = await import("@saas/core");
// expect: no-restricted-syntax boundary:core-users dynamic-template
export const e = await import(`@saas/core`);
// expect: no-restricted-syntax boundary:core-users require
export const f = require("@saas/core");
// expect: no-restricted-imports boundary:core-users import-equals
import g = require("@saas/core");
// expect: no-restricted-syntax boundary:core-users import-type
export type K = import("@saas/core").Thing;
