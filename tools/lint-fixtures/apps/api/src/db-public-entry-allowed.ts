// Control: everything else the public entry of @saas/db exports may be used by apps/api, in every
// static form, even while createJobs is banned. A look-alike package name must not match.
// No expectations.
import { enqueue, runMigrations, installJobsSchema, JOBS_SCHEMA } from "@saas/db";
import type { EnqueueOptions, InstallJobsOptions, JobsOptions, MigrateOptions } from "@saas/db";
import { type MigrateOptions as Migrate } from "@saas/db";
import lookalike from "@saas/db-tools";
import lookalikeJobs from "@saas/dbx/jobs";
export { enqueue as send } from "@saas/db";
export type { JobsOptions as Options } from "@saas/db";

export const all = [enqueue, runMigrations, installJobsSchema, JOBS_SCHEMA, lookalike, lookalikeJobs];
export type Types = [EnqueueOptions, InstallJobsOptions, JobsOptions, MigrateOptions, Migrate];
