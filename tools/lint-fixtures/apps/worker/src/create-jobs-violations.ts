// Deliberate violations: apps/worker using createJobs (exceptions-register row #18). The worker is
// the app that will want it first. Linted as "apps/worker/src/create-jobs-violations.ts".

// expect: no-restricted-imports boundary:db-createjobs static
import { createJobs } from "@saas/db";
// expect: no-restricted-syntax boundary:db-createjobs dynamic
export const a = await import("@saas/db");
