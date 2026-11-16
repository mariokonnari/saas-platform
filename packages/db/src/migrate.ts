import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { createAuditPartitionsAhead } from "./audit-maintenance.js";
import { applyJobsGrants, assertRolesExist, migrateJobsSchema } from "./jobs/install.js";
import type { MigrateJobsResult } from "./jobs/install.js";
import { ensureQueues, type EnsureQueuesResult } from "./jobs/queues.js";
import { ROLE_NAMES } from "./roles/names.js";

export interface MigrateOptions {
  /** A connection string for a role that may change the schema. The caller reads it, never this package. */
  connectionString: string;
  /** The folder of reviewed SQL migrations and its `meta/_journal.json`. */
  migrationsFolder: string;
}

/**
 * Applies the reviewed SQL migrations in order, each once, and records them in `drizzle.__drizzle_migrations`.
 * It is a library function: it reads no environment variable. The command that calls it (apps/ops, step c2)
 * decides which credential to pass.
 */
export async function runMigrations({
  connectionString,
  migrationsFolder,
}: MigrateOptions): Promise<void> {
  // One connection is enough, and the pool is always closed, so no connection outlives the command.
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    await migrate(drizzle({ client: pool }), { migrationsFolder });
  } finally {
    await pool.end();
  }
}

/** packages/db: the first folder above this file whose package.json is @saas/db (works from src and from dist). */
function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest)) {
      const { name } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
      if (name === "@saas/db") return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("the @saas/db package folder was not found");
    dir = parent;
  }
}

/** The reviewed SQL migrations of this package: `packages/db/drizzle`, with its `meta/_journal.json`. */
export function defaultMigrationsFolder(): string {
  return path.join(packageRoot(), "drizzle");
}

export interface MigrateDatabaseOptions {
  /** A connection string for the migration role (it owns every table). The caller reads it. */
  connectionString: string;
  /** Defaults to `packages/db/drizzle`. */
  migrationsFolder?: string;
  /** The role that gets data access on the pg-boss tables. Defaults to the runtime role. */
  runtimeRole?: string;
  /** The clock of the audit create-ahead (its UTC month is the current one). Tests inject it; the command passes nothing. */
  now?: Date;
}

export interface MigrateDatabaseResult {
  /** The pg-boss schema version before and after: they differ when it was installed or upgraded. */
  jobsSchema: MigrateJobsResult;
  /** How many pg-boss tables the runtime role was granted data access on. */
  grantedJobTables: number;
  /** The queues of the registry (and their dead-letter queues): which this call created, updated or found as they were. */
  queues: EnsureQueuesResult;
  /** The audit months created ahead (the current UTC month and six after it), and those a DEFAULT row blocked. */
  auditPartitions: { createdMonths: string[]; skippedMonths: string[] };
}

/**
 * The migrate command (ADR 0007, step c2): everything that changes the schema, in the order the deploy
 * pipeline runs it, under the migration role. Safe to repeat. **Nothing is changed if the runtime role does
 * not exist** (`ops bootstrap` has to run first), because that is checked before the first statement.
 *   1. the reviewed SQL migrations (Drizzle), each once;
 *   2. the pg-boss schema, installed or upgraded by pg-boss itself;
 *   3. the grants of the runtime role on the pg-boss tables, which must follow step 2 every time;
 *   4. the queues of the job registry with their policies and dead-letter queues (the runtime role sends to them; by
 *      convention only this step creates them, though the role could, note N156; jobs-and-email step, sub-step 3);
 *   5. the audit partitions of the current month and six ahead (the create-ahead part of `ops audit-partitions`,
 *      decision D6), so a fresh database and the test template always have headroom. Retention is not run here.
 */
export async function migrateDatabase({
  connectionString,
  migrationsFolder = defaultMigrationsFolder(),
  runtimeRole = ROLE_NAMES.runtime,
  now,
}: MigrateDatabaseOptions): Promise<MigrateDatabaseResult> {
  await assertRolesExist(connectionString, [runtimeRole]);
  await runMigrations({ connectionString, migrationsFolder });
  const jobsSchema = await migrateJobsSchema({ connectionString });
  const grantedJobTables = await applyJobsGrants({ connectionString, runtimeRole });
  const queues = await ensureQueues({ connectionString });
  const auditPartitions = await createAuditPartitionsAhead({
    connectionString,
    ...(now ? { now } : {}),
  });
  return { jobsSchema, grantedJobTables, queues, auditPartitions };
}
