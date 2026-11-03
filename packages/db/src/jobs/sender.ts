import { PgBoss } from "pg-boss";

// The sender inside a Database (jobs-and-email step, sub-step 3, notes N142 (a) and N152): a pg-boss instance that
// only SENDS. It exists because `send({ db })` needs a started instance (its queue lookup uses the instance's own
// pool, not the caller's transaction), and it is started with everything that belongs to the worker or to the
// migrate command switched off: no supervision, no scheduler, no migration, no schema creation. It connects as the
// RUNTIME role (the caller hands in that role's connection string), with a pool of one connection, and it is closed by
// `database.close()`, so no connection outlives the database. Its errors go to the same required `onError`.
// pg-boss is imported here and in jobs/ only: a scan test fails if `pg-boss` or `.send(` appears elsewhere in src.

export interface JobSender {
  /** The started instance. The first call starts it; a failed start is not remembered, so the next call tries again. */
  ready(): Promise<PgBoss>;
  /** Stops the instance and ends its pool. Safe to call more than once, and when it was never started. */
  close(): Promise<void>;
}

export interface SenderOptions {
  /** The RUNTIME role's connection string. This module reads no environment variable. */
  connectionString: string;
  onError: (error: Error) => void;
}

export function createSender({ connectionString, onError }: SenderOptions): JobSender {
  const boss = new PgBoss({
    connectionString,
    max: 1,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    // A sender is not a worker: it needs no row in the instance registry and no heartbeat timer to keep alive.
    registerInstance: false,
  });
  boss.on("error", onError);

  let starting: Promise<PgBoss> | undefined;
  let closed = false;

  return {
    ready(): Promise<PgBoss> {
      if (closed)
        return Promise.reject(new Error("the job sender is closed: its Database was closed"));
      starting ??= boss.start().then(
        () => boss,
        async (error: unknown) => {
          // A failed start leaves its connection open (shown in sub-step 3: the schema was missing and an idle
          // "pgboss" session stayed). It is closed here, so that nothing leaks and the next call can try again.
          starting = undefined;
          await boss.stop({ graceful: false, close: true }).catch(() => undefined);
          throw error;
        },
      );
      return starting;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const attempt = starting;
      if (attempt === undefined) return;
      // A start that is still running must finish before the instance can be stopped; its failure is not news here.
      await attempt.catch(() => undefined);
      await boss.stop({ graceful: false, close: true });
    },
  };
}
