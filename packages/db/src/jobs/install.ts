import pg from "pg";
import { getConstructionPlans, PgBoss } from "pg-boss";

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
 * first and leaves it alone. It never upgrades one: moving an installed schema to a newer pg-boss is
 * `migrateJobsSchema`, which the migrate command of step c2 uses (this function stays for the spike's tests).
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

/** The version number of the pg-boss schema that is installed, or null when none is. */
export async function jobsSchemaVersion({
  connectionString,
  schema = JOBS_SCHEMA,
}: InstallJobsOptions): Promise<number | null> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const found = await client.query<{ present: boolean }>(
      "SELECT to_regclass(format('%I.version', $1::text)) IS NOT NULL AS present",
      [schema],
    );
    if (!found.rows[0]!.present) return null;
    const row = await client.query<{ version: number }>(
      `SELECT version FROM ${client.escapeIdentifier(schema)}.version`,
    );
    return row.rows.length > 0 ? Number(row.rows[0]!.version) : null;
  } finally {
    await client.end();
  }
}

/** The pg-boss schema version before and after `migrateJobsSchema`. They differ only when it installed or upgraded. */
export interface MigrateJobsResult {
  before: number | null;
  after: number;
}

/**
 * Installs the pg-boss schema, or upgrades an older one, the way pg-boss itself does it: by starting an
 * instance with migrating switched ON (the opposite of `createJobs`), with its maintenance pass and its
 * scheduler off, and stopping it again. pg-boss takes its own advisory lock for this, so two migrate
 * commands started together cannot race, and a schema that is already current is left alone, so the
 * command is safe to repeat (which the raw construction SQL of `installJobsSchema` is not).
 * Run it only under the migration role: the runtime role has no right to create anything (note N63).
 */
export async function migrateJobsSchema({
  connectionString,
  schema = JOBS_SCHEMA,
}: InstallJobsOptions): Promise<MigrateJobsResult> {
  const before = await jobsSchemaVersion({ connectionString, schema });
  const errors: Error[] = [];
  const boss = new PgBoss({
    connectionString,
    schema,
    max: 2,
    migrate: true,
    createSchema: true,
    supervise: false,
    schedule: false,
  });
  // An event emitter with no "error" listener throws, so the errors are collected and reported below.
  boss.on("error", (error) => errors.push(error));
  try {
    await boss.start();
    const after = await boss.schemaVersion();
    if (errors.length > 0) throw errors[0];
    if (after === null) throw new Error("pg-boss reports no schema version after starting");
    return { before, after };
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}

/**
 * Gives the runtime role exactly what it needs on the pg-boss schema and nothing else: `USAGE` on the schema
 * and `SELECT, INSERT, UPDATE, DELETE` on every table in it (note N63: that is all a standard queue needs,
 * and `createQueue` for a standard queue is only rows). It first takes back everything the role had there,
 * so the result is the same whatever it had before, and it must run again after every install or upgrade,
 * because a new pg-boss version may add tables (decision note N82: explicit re-grant, no default
 * privileges). Run it as the owner of the schema, the migration role. Returns how many tables it granted.
 */
export async function applyJobsGrants({
  connectionString,
  runtimeRole,
  schema = JOBS_SCHEMA,
}: InstallJobsOptions & { runtimeRole: string }): Promise<number> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const role = client.escapeIdentifier(runtimeRole);
    const target = client.escapeIdentifier(schema);
    await client.query("BEGIN");
    try {
      await client.query(`REVOKE ALL ON SCHEMA ${target} FROM PUBLIC`);
      await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${target} FROM ${role}`);
      await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${target} FROM ${role}`);
      await client.query(`GRANT USAGE ON SCHEMA ${target} TO ${role}`);
      await client.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${target} TO ${role}`,
      );
      const counted = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')`,
        [schema],
      );
      await client.query("COMMIT");
      return counted.rows[0]!.n;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end();
  }
}

/**
 * Fails, with a message that says what to do, when a role the migrate command is about to grant to does not
 * exist. It runs before anything changes, so a missing bootstrap leaves the database as it was.
 */
export async function assertRolesExist(connectionString: string, names: string[]): Promise<void> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const found = await client.query<{ rolname: string }>(
      "SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])",
      [names],
    );
    const present = new Set(found.rows.map((row) => row.rolname));
    const missing = names.filter((name) => !present.has(name));
    if (missing.length > 0) {
      throw new Error(
        `database role(s) missing: ${missing.join(", ")}. Run "ops bootstrap" once, as the admin, first. Nothing was changed.`,
      );
    }
  } finally {
    await client.end();
  }
}
