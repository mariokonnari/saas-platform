export { migrateDatabase, runMigrations } from "./migrate.js";
export type { MigrateDatabaseOptions, MigrateDatabaseResult, MigrateOptions } from "./migrate.js";
export { bootstrapRoles, BootstrapError } from "./roles/bootstrap.js";
export type { BootstrapOptions, BootstrapResult } from "./roles/bootstrap.js";
export { ROLE_NAMES } from "./roles/names.js";
export type { RoleKind } from "./roles/names.js";
export { installJobsSchema, JOBS_SCHEMA } from "./jobs/install.js";
export type { InstallJobsOptions } from "./jobs/install.js";
export { createJobs } from "./jobs/runtime.js";
export type { JobsOptions } from "./jobs/runtime.js";
export { enqueue } from "./jobs/enqueue.js";
export type { EnqueueOptions } from "./jobs/enqueue.js";
// The scoped data layer (data foundation sub-step 5). `databaseFromPool`, `readOnce`, `assertIssued` and the
// repositories are deliberately not here: the allowlist at tools/src/db-surface/allowed-exports.json is exact.
export { createDatabase, withOrganization, withUnscoped } from "./database.js";
export { verifyMembership } from "./context.js";
export type { VerifiedContext } from "./context.js";
export type { Database } from "./handle.js";
export type { OrganizationScope, UnscopedScope } from "./repositories/scope.js";
export type { Membership, Organization, Project, ProjectName, Role, User } from "./models.js";
