// Deliberate violations: apps/worker importing @saas/db/ops. It is for apps/ops only (ADR 0007 amendment of 2026-11-02):
// migrate, bootstrap and the pg-boss schema need the migration or admin credentials, which this app never holds.
// Linted as "apps/worker/src/db-ops-violations.ts".

// expect: no-restricted-imports boundary:db-ops static
import { migrateDatabase } from "@saas/db/ops";
// expect: no-restricted-imports boundary:db-ops type-only
import type { MigrateOptions } from "@saas/db/ops";
// expect: no-restricted-imports boundary:db-ops inline-type
import { type MigrateOptions as M } from "@saas/db/ops";
// expect: no-restricted-imports boundary:db-ops reexport
export { bootstrapRoles } from "@saas/db/ops";
// expect: no-restricted-imports boundary:db-ops reexport
export * from "@saas/db/ops";
// expect: no-restricted-syntax boundary:db-ops dynamic
export const a = await import("@saas/db/ops");
// expect: no-restricted-syntax boundary:db-ops dynamic-template
export const b = await import(`@saas/db/ops`);
// expect: no-restricted-syntax boundary:db-ops require
export const c = require("@saas/db/ops");
// expect: no-restricted-imports boundary:db-ops import-equals
import d = require("@saas/db/ops");
// expect: no-restricted-syntax boundary:db-ops import-type
export type K = import("@saas/db/ops").MigrateOptions;
