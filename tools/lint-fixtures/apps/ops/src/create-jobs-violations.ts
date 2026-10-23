// Deliberate violations: apps/ops using createJobs (exceptions-register row #18).
// Linted as "apps/ops/src/create-jobs-violations.ts".

// expect: no-restricted-imports boundary:db-createjobs static
import { createJobs } from "@saas/db";
// expect: no-restricted-imports boundary:db-createjobs namespace
import * as db from "@saas/db";
