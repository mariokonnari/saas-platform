import pg from "pg";
import { getConstructionPlans } from "pg-boss";

/** The PostgreSQL schema pg-boss installs its tables and functions into (its default). */
export const JOBS_SCHEMA = "pgboss";

export interface InstallJobsOptions {
  /** A connection string for a role that may create schemas and tables (the migration role). */
  connectionString: string;
  schema?: string;
}

/** What the call did: it created the schema, or found one and left it alone. */
export type InstallJobsResult = "installed" | "already installed";

/**
 * Creates pg-boss's own schema: the separate pipeline step of ADR 0007, outside the Drizzle migration
 * history and run under the migration role. It runs pg-boss's published construction SQL, which takes its
 * own advisory lock and its own transaction. That SQL is NOT safe to repeat (a second run fails with
 * "type job_state already exists", shown in the spike's tests), so this checks for an installed schema
 * first and leaves it alone. It never upgrades one: moving an installed schema to a newer pg-boss is a
 * different step (pg-boss's migration plans) that belongs to the migrate command of step c2.
 * The runtime path never calls this: it starts pg-boss with migrating switched off (see createJobs).
 */
export async function installJobsSchema({
  connectionString,
  schema = JOBS_SCHEMA,
}: InstallJobsOptions): Promise<InstallJobsResult> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const found = await client.query<{ present: boolean }>(
      "SELECT to_regclass(format('%I.version', $1::text)) IS NOT NULL AS present",
      [schema],
    );
    if (found.rows[0]!.present) return "already installed";
    await client.query(getConstructionPlans(schema));
    return "installed";
  } finally {
    await client.end();
  }
}
