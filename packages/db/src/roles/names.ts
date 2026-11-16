/**
 * The three database roles of the brief's "Database roles" section. The names are fixed: the reviewed SQL
 * migrations and the grants name them, and `ops bootstrap` refuses credentials whose user name differs.
 * A host that forces other names (a managed provider may prefix them) needs templating, which is a
 * decision of the hosting step and is not built here.
 */
export const ROLE_NAMES = {
  /** The API, the worker and the connections made by tests. Data access only, no DDL. */
  runtime: "saas_runtime",
  /** Owns every table. Schema changes, partitions and the pg-boss schema migration. */
  migration: "saas_migration",
  /**
   * Only the erasure command of apps/ops. Holds USAGE on schema audit and SELECT, DELETE on audit.audit_subjects, its
   * one table (migration 0005, ADR 0010); the subjects trigger lets a DELETE through for this name only (decision D7).
   */
  erasure: "saas_erasure",
} as const;

export type RoleKind = keyof typeof ROLE_NAMES;
