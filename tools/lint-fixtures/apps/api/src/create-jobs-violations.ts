// Deliberate violations: apps/api using createJobs from @saas/db. It returns a PgBoss, whose
// getDb().executeSql runs raw SQL, so it is banned by name until exceptions-register row #18 is
// closed. Linted as "apps/api/src/create-jobs-violations.ts".

// expect: no-restricted-imports boundary:db-createjobs static
import { createJobs } from "@saas/db";
// expect: no-restricted-imports boundary:db-createjobs alias
import { createJobs as makeJobs } from "@saas/db";
// expect: no-restricted-imports boundary:db-createjobs namespace
import * as db from "@saas/db";
// expect: no-restricted-imports boundary:db-createjobs type-only
import type { createJobs as T } from "@saas/db";
// expect: no-restricted-imports boundary:db-createjobs inline-type
import { type createJobs as U } from "@saas/db";
// expect: no-restricted-imports boundary:db-createjobs reexport
export { createJobs as V } from "@saas/db";
// expect: no-restricted-imports boundary:db-createjobs reexport
export * from "@saas/db";
// expect: no-restricted-syntax boundary:db-createjobs dynamic
export const a = await import("@saas/db");
// expect: no-restricted-syntax boundary:db-createjobs dynamic-template
export const b = await import(`@saas/db`);
// expect: no-restricted-syntax boundary:db-createjobs require
export const c = require("@saas/db");
// expect: no-restricted-syntax boundary:db-createjobs import-equals
import d = require("@saas/db");
