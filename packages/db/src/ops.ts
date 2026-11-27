// The OPS entry of @saas/db (`@saas/db/ops`, ADR 0007 amendment of 2026-11-02): what only apps/ops may import. It
// holds the commands that need the migration or the admin credentials: the reviewed SQL migrations, the roles, and
// the pg-boss schema. The API and the worker hold the runtime role and import `@saas/db` (index.ts), which exports
// none of these; `boundary:db-ops` fails the lint if they try, and tools/test/db-public-surface.test.ts holds the
// exact list of names of each entry (tools/src/db-surface/allowed-exports-ops.json).
export { migrateDatabase, runMigrations } from "./migrate.js";
export type { MigrateDatabaseOptions, MigrateDatabaseResult, MigrateOptions } from "./migrate.js";
export { bootstrapRoles, BootstrapError } from "./roles/bootstrap.js";
export type { BootstrapOptions, BootstrapResult } from "./roles/bootstrap.js";
export { ROLE_NAMES } from "./roles/names.js";
export type { RoleKind } from "./roles/names.js";
export { JOBS_SCHEMA } from "./jobs/install.js";
export type { InstallJobsOptions } from "./jobs/install.js";
export { ensureQueues } from "./jobs/queues.js";
export {
  AUDIT_PARTITION_POLICY,
  AuditMaintenanceError,
  auditPartitionStatus,
  maintainAuditPartitions,
  repairAuditDefault,
} from "./audit-maintenance.js";
export type {
  AuditMaintenanceOptions,
  AuditPartitionReport,
  AuditPartitionStatus,
  AuditRepairReport,
  StageFailure,
} from "./audit-maintenance.js";
export type { EnsureQueuesOptions, EnsureQueuesResult } from "./jobs/queues.js";
export { AuditErasureError, eraseAuditSubjects, eraseInviteeSnapshots } from "./audit-erasure.js";
export type {
  AuditErasureOptions,
  AuditErasureReport,
  InviteeErasureOptions,
} from "./audit-erasure.js";
