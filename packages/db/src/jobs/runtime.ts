import { PgBoss } from "pg-boss";

export interface JobsOptions {
  /** The connection string of the runtime role. The caller reads it, never this package. */
  connectionString: string;
  /** Connections in pg-boss's own pool. pg-boss keeps a pool of its own, separate from Drizzle's. */
  max?: number;
  /**
   * Whether this instance runs pg-boss's maintenance pass, and its cron scheduler. Required, so that no
   * caller gets them by accident: a process that only enqueues turns both off.
   */
  supervise: boolean;
  schedule: boolean;
  /** pg-boss emits "error" events, and an event emitter with no listener throws. The caller decides what to do. */
  onError: (error: Error) => void;
}

/**
 * Creates the pg-boss instance of the runtime path: it never migrates and never creates the schema
 * (ADR 0007: the runtime role has no schema-changing rights). If the schema is missing or older than this
 * version of pg-boss, `start()` fails instead of changing anything. The caller starts and stops it.
 */
export function createJobs({
  connectionString,
  max,
  supervise,
  schedule,
  onError,
}: JobsOptions): PgBoss {
  const boss = new PgBoss({
    connectionString,
    ...(max === undefined ? {} : { max }),
    migrate: false,
    createSchema: false,
    supervise,
    schedule,
  });
  boss.on("error", onError);
  return boss;
}
