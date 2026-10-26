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
  /** Only the erasure command of apps/ops. No grants yet: its table does not exist (ADR 0010). */
  erasure: "saas_erasure",
} as const;

export type RoleKind = keyof typeof ROLE_NAMES;
