import { PgBoss } from "pg-boss";

// A raw pg-boss instance on the RUNTIME path, for the few tests that must reach below the job layer: the regression
// test of the helper that sends on a caller's transaction (enqueue-transaction.test.ts), the upgrade-path proofs
// (role-proofs.test.ts) and the test that puts a payload into a queue that the layer would have refused
// (jobs-worker.test.ts). It replaces `createJobs`, the function of `src/jobs/runtime.ts` that sub-step 5c deleted; it
// lives in the tests on purpose, so that no source file builds a pg-boss instance for anything but the layer, the worker,
// `ensureQueues` and the migrate command (note N176). The settings are the ones the runtime path always had: migrating
// and schema creation off, the supervisor and the scheduler off unless a test asks.

export interface RuntimeBossOptions {
  /** The connection string of the runtime role. */
  connectionString: string;
  /** Connections in pg-boss's own pool. */
  max?: number;
  /** pg-boss emits "error" events, and an event emitter with no listener throws. */
  onError: (error: Error) => void;
}

export function createRuntimeBoss({ connectionString, max, onError }: RuntimeBossOptions): PgBoss {
  const boss = new PgBoss({
    connectionString,
    ...(max === undefined ? {} : { max }),
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
  });
  boss.on("error", onError);
  return boss;
}
