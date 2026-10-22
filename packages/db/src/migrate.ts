import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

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
