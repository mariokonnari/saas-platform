import { randomBytes, randomUUID } from "node:crypto";
import { JOB_QUEUES } from "@saas/shared";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  createDatabase,
  createJobWorker,
  PermanentJobError,
  withUnscoped,
  type Database,
  type JobHandlers,
  type JobWorker,
} from "../src/index.js";
import { ensureQueuesFor } from "../src/jobs/queues.js";
import {
  createJobWorkerFor,
  jobWorkerPoolSize,
  POOL_HEADROOM,
  poolSizeFor,
} from "../src/jobs/worker.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { createRuntimeBoss } from "./support/runtime-boss.js";
import { TEST_JOB_QUEUES } from "./support/job-registry.js";
import { gate, handlersFor, recordingLog, waitFor } from "./support/worker-kit.js";
import {
  POOL_QUEUES,
  poolScopes,
  RUNTIME_QUEUES,
  runtimeScopes,
} from "./support/worker-registry.js";

// The job worker, real time, as the RUNTIME role (jobs-and-email sub-step 5a; ADR 0005 amendment of 2026-11-02, notes N142,
// N152, N156). Everything here goes through `createJobWorker` / `createJobWorkerFor`, `scope.jobs.enqueue` and the tables
// as the migration role reads them; nothing reaches into pg-boss. The tests with a TestClock (retry timing, backoff, dead
// letter after exhaustion) are in jobs-worker-clock.test.ts: they need the migration role and a clone of their own.

const SLOW = { timeout: 120_000 };
const POLL_SECONDS = 0.5;
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const give = clones.reserve(1, "ensureQueues");
  try {
    await ensureQueuesFor(RUNTIME_QUEUES, { connectionString: clone.url.migration });
    await ensureQueuesFor(POOL_QUEUES, { connectionString: clone.url.migration });
  } finally {
    give();
  }
}, SLOW.timeout);

afterAll(async () => {
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

interface JobRow {
  state: string;
  retry_count: number;
  output: unknown;
}
const jobRow = async (id: string): Promise<JobRow | undefined> =>
  (
    await owner.query<JobRow>("SELECT state, retry_count, output FROM pgboss.job WHERE id = $1", [
      id,
    ])
  ).rows[0];
const stateOf = async (id: string) => (await jobRow(id))?.state;
const deadLetters = async (queue: string, correlationId: string) =>
  (
    await owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1 AND data->>'correlationId' = $2",
      [`${queue}.dead`, correlationId],
    )
  ).rows[0]!.n;
const pgbossSessions = async () =>
  (
    await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'pgboss'`,
    )
  ).rows[0]!.n;
const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Database and a worker over the test queues, with every connection counted against the file's budget. */
function open() {
  const kit = handlersFor(RUNTIME_QUEUES);
  const recorded = recordingLog();
  const giveDatabase = clones.reserve(4, "a Database of 3 connections and its sender");
  const database = createDatabase({
    connectionString: clone.url.runtime,
    max: 3,
    onError: () => undefined,
  });
  const giveWorker = clones.reserve(poolSizeFor(RUNTIME_QUEUES), "the worker's pool");
  const worker = createJobWorkerFor(
    RUNTIME_QUEUES,
    {
      connectionString: clone.url.runtime,
      database,
      handlers: kit.handlers,
      schedule: false,
      log: recorded.log,
      onError: () => undefined,
    },
    { pollingIntervalSeconds: POLL_SECONDS },
  );
  let closed = false;
  return {
    ...kit,
    ...recorded,
    database,
    worker,
    /** What `main.ts` does at shutdown: the worker, then the database. */
    async close() {
      if (closed) return;
      closed = true;
      await worker.stop({ timeoutMs: 2_000 });
      await database.close();
      giveWorker();
      giveDatabase();
    },
  };
}
const enqueue = (app: { database: Database }, queue: keyof typeof RUNTIME_QUEUES) =>
  runtimeScopes.withUnscoped(app.database, async (scope) => {
    const result = await scope.jobs.enqueue(queue, { userId: randomUUID() });
    if (result.status !== "queued") throw new Error("not queued");
    return result;
  });

describe("a job runs once and completes (the RUNTIME role)", () => {
  it(
    "createJobWorker (the public entry, the real registry) runs an email.send job enqueued through withUnscoped and logs start and completion with the ids",
    async () => {
      const recorded = recordingLog();
      const giveDatabase = clones.reserve(4, "a Database and its sender");
      const database = createDatabase({
        connectionString: clone.url.runtime,
        max: 3,
        onError: () => undefined,
      });
      const giveWorker = clones.reserve(poolSizeFor(JOB_QUEUES), "the worker's pool");
      const seen: { userId: string; correlationId: string; attempt: number }[] = [];
      const handlers: JobHandlers = {
        "email.send": async ({ payload, correlationId, attempt }) => {
          seen.push({ userId: payload.userId, correlationId, attempt });
        },
        // Not part of this test (no job is enqueued on them); the real registry requires a handler for every queue.
        "auth.cleanup": async () => undefined,
        "invitation.send": async () => undefined,
      };
      const worker = createJobWorker({
        connectionString: clone.url.runtime,
        database,
        handlers,
        schedule: false,
        log: recorded.log,
        onError: () => undefined,
      });
      try {
        await worker.start();
        const userId = randomUUID();
        const queued = await withUnscoped(database, (scope) =>
          scope.jobs.enqueue("email.send", { userId, template: "test-email" }),
        );
        if (queued.status !== "queued") throw new Error("not queued");
        await waitFor(async () => (await stateOf(queued.jobId)) === "completed", "completion");
        expect(seen).toEqual([{ userId, correlationId: queued.correlationId, attempt: 1 }]);
        expect(recorded.lines.map((line) => line.message)).toEqual([
          "job started",
          "job completed",
        ]);
        expect(recorded.lines[1]!.fields).toMatchObject({
          queue: "email.send",
          jobId: queued.jobId,
          attempt: 1,
          outcome: "completed",
          correlationId: queued.correlationId,
        });
        expect(typeof recorded.lines[1]!.fields["durationMs"]).toBe("number");
      } finally {
        await worker.stop({ timeoutMs: 2_000 });
        await database.close();
        giveWorker();
        giveDatabase();
      }
    },
    SLOW.timeout,
  );

  it(
    "a job runs exactly once and completes, with the payload parsed and the unscoped context working; before the worker starts it stays queued (control)",
    async () => {
      const app = open();
      try {
        const calls: { attempt: number; userId: string; looked: unknown }[] = [];
        app.behaviors["w.once"] = async (job, context) => {
          const looked = await (
            context as unknown as {
              unscoped<T>(
                use: (scope: { users: { findByEmail(e: string): Promise<T> } }) => Promise<T>,
              ): Promise<T>;
            }
          ).unscoped((scope) => scope.users.findByEmail("nobody@example.test"));
          calls.push({
            attempt: job.attempt,
            userId: (job.payload as { userId: string }).userId,
            looked,
          });
        };
        const queued = await enqueue(app, "w.once");
        // Control: with no worker running, nothing takes the job.
        await quiet(1_200);
        expect(await stateOf(queued.jobId)).toBe("created");
        expect(calls).toEqual([]);

        await app.worker.start();
        await waitFor(async () => (await stateOf(queued.jobId)) === "completed", "completion");
        await quiet(1_700); // three more polls: a second run would show here
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ attempt: 1, looked: null });
        expect(app.byMessage("job started")).toHaveLength(1);
        const completed = app.byMessage("job completed");
        expect(completed).toHaveLength(1);
        expect(completed[0]!.fields).toMatchObject({
          queue: "w.once",
          jobId: queued.jobId,
          attempt: 1,
          outcome: "completed",
          correlationId: queued.correlationId,
        });
        expect((await jobRow(queued.jobId))!.retry_count).toBe(0);
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );
});

describe("failures: a plain error is retried (control), an invalid payload and a PermanentJobError are not", () => {
  it(
    "control: a handler that throws a plain Error is tried again (attempt 1, 2, ...) with a warn line each time",
    async () => {
      const app = open();
      try {
        const attempts: number[] = [];
        app.behaviors["w.retried"] = async (job) => {
          attempts.push(job.attempt);
          throw new Error("transient");
        };
        const queued = await enqueue(app, "w.retried");
        await app.worker.start();
        await waitFor(() => attempts.length >= 2, "a retry");
        expect(attempts.slice(0, 2)).toEqual([1, 2]);
        expect((await jobRow(queued.jobId))!.retry_count).toBeGreaterThanOrEqual(1);
        const warns = app.byMessage("job failed, will be retried");
        expect(warns[0]!.level).toBe("warn");
        expect(warns[0]!.fields).toMatchObject({
          queue: "w.retried",
          attempt: 1,
          outcome: "retry",
          errorClass: "Error",
          correlationId: queued.correlationId,
        });
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "an invalid payload goes to the dead-letter queue at once: the handler never runs, there is no retry, and the log holds no part of the payload",
    async () => {
      const app = open();
      const sentinel = randomBytes(12).toString("hex");
      const correlationId = randomUUID();
      const giveRaw = clones.reserve(1, "a raw pg-boss sender");
      const raw = createRuntimeBoss({
        connectionString: clone.url.runtime,
        max: 1,
        onError: () => undefined,
      });
      try {
        let calls = 0;
        app.behaviors["w.invalid"] = async () => {
          calls += 1;
        };
        await raw.start();
        // Not the shape of the queue's payload: `userId` is not a uuid. The layer would refuse it at enqueue, so it goes
        // in with pg-boss directly, as a stale or hand-made job would.
        const jobId = await raw.send("w.invalid", { v: 1, correlationId, userId: sentinel });
        if (jobId === null) throw new Error("not sent");
        await app.worker.start();
        await waitFor(async () => (await stateOf(jobId)) === "failed", "the terminal state");
        await waitFor(async () => (await deadLetters("w.invalid", correlationId)) === 1, "the DLQ");
        // The queue would retry after one second: wait three polls and then some, then look again.
        await quiet(3_200);
        expect(calls).toBe(0);
        expect((await jobRow(jobId))!.retry_count).toBe(0);
        expect(await deadLetters("w.invalid", correlationId)).toBe(1);
        const errors = app.lines.filter((line) => line.level === "error");
        expect(errors).toHaveLength(1);
        expect(errors[0]!.fields).toMatchObject({
          queue: "w.invalid",
          jobId,
          attempt: 1,
          outcome: "dead-lettered",
          errorClass: "InvalidPayload",
          correlationId,
        });
        expect(app.text()).not.toContain(sentinel);
        expect(JSON.stringify((await jobRow(jobId))!.output)).not.toContain(sentinel);
      } finally {
        await raw.stop({ graceful: false, close: true });
        giveRaw();
        await app.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "a PermanentJobError is not retried: one run, the dead-letter queue at once, an error line with the same correlation id, and its message is nowhere",
    async () => {
      const app = open();
      const sentinel = randomBytes(12).toString("hex");
      try {
        let calls = 0;
        app.behaviors["w.permanent"] = async () => {
          calls += 1;
          throw new PermanentJobError(`cannot ever work for ${sentinel}`);
        };
        const queued = await enqueue(app, "w.permanent");
        await app.worker.start();
        await waitFor(async () => (await stateOf(queued.jobId)) === "failed", "the terminal state");
        await quiet(3_200); // the queue's retry delay is one second
        expect(calls).toBe(1);
        expect((await jobRow(queued.jobId))!.retry_count).toBe(0);
        expect(await deadLetters("w.permanent", queued.correlationId)).toBe(1);
        const started = app.byMessage("job started");
        const errors = app.lines.filter((line) => line.level === "error");
        expect(errors).toHaveLength(1);
        expect(errors[0]!.fields).toMatchObject({
          outcome: "dead-lettered",
          errorClass: "PermanentJobError",
          correlationId: queued.correlationId,
          attempt: 1,
        });
        expect(started[0]!.fields["correlationId"]).toBe(queued.correlationId);
        expect(app.text()).not.toContain(sentinel);
        expect(JSON.stringify((await jobRow(queued.jobId))!.output)).not.toContain(sentinel);
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );
});

describe("logging: the class and the code of an error, never its message, never the payload", () => {
  it(
    "a failing handler whose message, code and cause hold run-time sentinels leaks none of them into a log line or into the job's output",
    async () => {
      const app = open();
      const inMessage = randomBytes(12).toString("hex");
      const inCause = randomBytes(12).toString("hex");
      const inCode = randomBytes(12).toString("hex");
      class DriverLikeError extends Error {
        code = "ECONNRESET";
      }
      class OddCodeError extends Error {
        // A "code" that is a sentence: not a token, so it is dropped rather than logged.
        code = `broken for ${inCode}`;
      }
      try {
        let calls = 0;
        app.behaviors["w.retried"] = async () => {
          calls += 1;
          if (calls === 1)
            throw new DriverLikeError(`host db-${inMessage}.internal refused`, {
              cause: new Error(inCause),
            });
          throw new OddCodeError(`again ${inMessage}`);
        };
        const userId = randomUUID();
        const queued = await runtimeScopes.withUnscoped(app.database, async (scope) => {
          const result = await scope.jobs.enqueue("w.retried", { userId });
          if (result.status !== "queued") throw new Error("not queued");
          return result;
        });
        await app.worker.start();
        await waitFor(() => app.byMessage("job failed, will be retried").length >= 2, "two warns");
        const warns = app.byMessage("job failed, will be retried");
        expect(warns[0]!.fields).toMatchObject({
          errorClass: "DriverLikeError",
          errorCode: "ECONNRESET",
        });
        expect(warns[1]!.fields).toMatchObject({ errorClass: "OddCodeError" });
        expect(warns[1]!.fields).not.toHaveProperty("errorCode");
        // Control: the lines are real (queue, job id), so a search of them is a search of something.
        expect(app.text()).toContain(queued.jobId);
        for (const secret of [inMessage, inCause, inCode, userId]) {
          expect(app.text()).not.toContain(secret);
        }
        expect(Object.keys(app.lines[0]!.fields)).not.toContain("userId");
        const output = JSON.stringify((await jobRow(queued.jobId))!.output);
        for (const secret of [inMessage, inCause, inCode]) expect(output).not.toContain(secret);
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );
});

describe("policy from the registry: concurrency and the pool", () => {
  it("the pool rule: the sum of the concurrency of the queues plus a fixed headroom", () => {
    expect(POOL_HEADROOM).toBeGreaterThanOrEqual(2);
    expect(poolSizeFor(RUNTIME_QUEUES)).toBe(1 + 1 + 1 + 1 + 3 + 1 + POOL_HEADROOM);
    // email.send (4), auth.cleanup (1, auth stop 6) and invitation.send (2, orgs-and-invites stop 4a).
    expect(poolSizeFor(JOB_QUEUES)).toBe(4 + 1 + 2 + POOL_HEADROOM);
    expect(jobWorkerPoolSize()).toBe(poolSizeFor(JOB_QUEUES));
    // Tenant queues count since stop 4a: the worker runs them, and each running handler's job scope holds a connection.
    expect(poolSizeFor(TEST_JOB_QUEUES)).toBe(1 + 1 + 1 + 1 + POOL_HEADROOM);
  });

  /**
   * A worker over `w.pool` (concurrency 3) whose handlers each hold a transaction of the Database for a moment. Returns the
   * highest number of transactions that were open at once. The Database's pool size is the thing under test.
   */
  async function peakTransactions(databaseMax: number): Promise<number> {
    const kit = handlersFor(POOL_QUEUES);
    const giveDatabase = clones.reserve(databaseMax + 1, "a Database and its sender");
    const database = createDatabase({
      connectionString: clone.url.runtime,
      max: databaseMax,
      onError: () => undefined,
    });
    const giveWorker = clones.reserve(poolSizeFor(POOL_QUEUES), "the worker's pool");
    const worker = createJobWorkerFor(
      POOL_QUEUES,
      {
        connectionString: clone.url.runtime,
        database,
        handlers: kit.handlers,
        schedule: false,
        log: recordingLog().log,
        onError: () => undefined,
      },
      { pollingIntervalSeconds: POLL_SECONDS },
    );
    let open = 0;
    let peak = 0;
    kit.behaviors["w.pool"] = async (_job, context) => {
      await (context as unknown as { unscoped(use: () => Promise<void>): Promise<void> }).unscoped(
        async () => {
          open += 1;
          peak = Math.max(peak, open);
          await quiet(800);
          open -= 1;
        },
      );
    };
    try {
      const ids: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        ids.push(
          await poolScopes.withUnscoped(database, async (scope) => {
            const result = await scope.jobs.enqueue("w.pool", { userId: randomUUID() });
            if (result.status !== "queued") throw new Error("not queued");
            return result.jobId;
          }),
        );
      }
      await worker.start();
      await waitFor(async () => {
        const states = await Promise.all(ids.map(stateOf));
        return states.every((state) => state === "completed");
      }, "all six to complete");
      return peak;
    } finally {
      await worker.stop({ timeoutMs: 2_000 });
      await database.close();
      giveWorker();
      giveDatabase();
    }
  }

  it(
    "the Database pool of the computed size lets all three handlers hold a transaction at once; a pool of one makes them take turns (and every job still completes)",
    async () => {
      expect(poolSizeFor(POOL_QUEUES)).toBe(3 + POOL_HEADROOM);
      // Control and subject in one: with the computed pool the three run in parallel...
      expect(await peakTransactions(poolSizeFor(POOL_QUEUES))).toBe(3);
      // ...and with a pool smaller than the concurrency some wait (here, all but one).
      expect(await peakTransactions(1)).toBe(1);
    },
    SLOW.timeout,
  );

  it(
    "never more handlers at once than the queue's concurrency (3), the limit IS reached, every job still completes, and the pool is never larger than the rule",
    async () => {
      const app = open();
      try {
        let running = 0;
        let highest = 0;
        let sessionsHighest = 0;
        const release = gate();
        app.behaviors["w.concurrent"] = async () => {
          running += 1;
          highest = Math.max(highest, running);
          try {
            await release.opened;
          } finally {
            running -= 1;
          }
        };
        const ids: string[] = [];
        for (let i = 0; i < 9; i += 1) ids.push((await enqueue(app, "w.concurrent")).jobId);
        await app.worker.start();
        await waitFor(() => running === 3, "three handlers running");
        // Six jobs wait and the poll is half a second: if the limit leaked, more would be running by now.
        for (let i = 0; i < 6; i += 1) {
          await quiet(300);
          sessionsHighest = Math.max(sessionsHighest, await pgbossSessions());
        }
        expect(running).toBe(3);
        expect(highest).toBe(3);
        release.open();
        await waitFor(async () => {
          const states = await Promise.all(ids.map(stateOf));
          return states.every((state) => state === "completed");
        }, "all nine to complete");
        expect(highest).toBe(3);
        // The worker's pool plus the sender of the Database: the runtime role's pg-boss sessions.
        expect(sessionsHighest).toBeLessThanOrEqual(poolSizeFor(RUNTIME_QUEUES) + 1);
        expect(sessionsHighest).toBeGreaterThan(0);
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );
});

describe("graceful stop", () => {
  it(
    "lets a running handler finish before stop resolves, and the job completes",
    async () => {
      const app = open();
      try {
        const release = gate();
        let started = false;
        let abortedSeen = false;
        app.behaviors["w.stop"] = async (job) => {
          started = true;
          job.signal.addEventListener("abort", () => (abortedSeen = true));
          await release.opened;
        };
        const queued = await enqueue(app, "w.stop");
        await app.worker.start();
        await waitFor(() => started, "the handler to start");
        let stopped = false;
        const stopping = app.worker.stop({ timeoutMs: 20_000 }).then(() => (stopped = true));
        await quiet(1_500);
        // Stop is waiting for the handler, and has not aborted it.
        expect(stopped).toBe(false);
        expect(abortedSeen).toBe(false);
        release.open();
        await stopping;
        expect(await stateOf(queued.jobId)).toBe("completed");
        // (pg-boss aborts a job's signal after an ordinary completion too, so only the wait above can show "not aborted".)
        expect(app.byMessage("job completed")).toHaveLength(1);
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "at the timeout it fires the handler's AbortSignal, fails the job so that it is retried, and stop resolves",
    async () => {
      const app = open();
      try {
        let started = false;
        let signalAborted = false;
        app.behaviors["w.stop"] = (job) =>
          new Promise<void>((_, reject) => {
            started = true;
            job.signal.addEventListener("abort", () => {
              signalAborted = true;
              reject(new Error("aborted"));
            });
          });
        const queued = await enqueue(app, "w.stop");
        await app.worker.start();
        await waitFor(() => started, "the handler to start");
        const before = Date.now();
        await app.worker.stop({ timeoutMs: 1_000 });
        const took = Date.now() - before;
        expect(signalAborted).toBe(true);
        expect(took).toBeGreaterThanOrEqual(900);
        expect(took).toBeLessThan(15_000);
        // The attempt is over and the policy allows more: the job waits to be retried, it is not lost and not completed.
        expect(await stateOf(queued.jobId)).toBe("retry");
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "a second stop is harmless, a stop before start is harmless, nothing of pg-boss is left after worker.stop() then database.close(), and start after stop is refused",
    async () => {
      const early = open();
      await early.worker.stop();
      await expect(early.worker.start()).rejects.toThrow();
      await early.close();

      const app = open();
      try {
        const release = gate();
        let started = false;
        app.behaviors["w.stop"] = async () => {
          started = true;
          await release.opened;
        };
        await enqueue(app, "w.stop");
        await app.worker.start();
        await waitFor(() => started, "the handler to start");
        // Control: with a job in flight there are pg-boss connections to be left over.
        expect(await pgbossSessions()).toBeGreaterThan(0);
        release.open();
        await Promise.all([app.worker.stop({ timeoutMs: 5_000 }), app.worker.stop()]);
        await expect(app.worker.stop()).resolves.toBeUndefined();
        await app.database.close();
        await waitFor(
          async () => (await pgbossSessions()) === 0,
          "every pg-boss connection to close",
        );
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );
});

describe("the worker runs tenant queues (stop 4a), and a queue without a handler is an error", () => {
  it(
    "accepts a registry that holds tenant queues (until stop 4a it refused one, naming it), and a registry of system queues",
    async () => {
      const give = clones.reserve(4, "a Database");
      const database = createDatabase({
        connectionString: clone.url.runtime,
        max: 1,
        onError: () => undefined,
      });
      try {
        const common = {
          connectionString: clone.url.runtime,
          database,
          schedule: false,
          log: recordingLog().log,
          onError: () => undefined,
        };
        const tenant: JobWorker = createJobWorkerFor(TEST_JOB_QUEUES, {
          ...common,
          handlers: handlersFor(TEST_JOB_QUEUES).handlers,
        });
        await tenant.stop();
        const worker: JobWorker = createJobWorkerFor(RUNTIME_QUEUES, {
          ...common,
          handlers: handlersFor(RUNTIME_QUEUES).handlers,
        });
        await worker.stop();
      } finally {
        await database.close();
        give();
      }
    },
    SLOW.timeout,
  );

  it(
    "a queue without a handler does not compile, and a handler missing at run time is refused",
    async () => {
      // @ts-expect-error a queue without a handler is a compile error: Handlers is a record over every queue
      const incomplete: JobHandlers<typeof RUNTIME_QUEUES> = { "w.once": async () => undefined };
      const give = clones.reserve(4, "a Database");
      const database = createDatabase({
        connectionString: clone.url.runtime,
        max: 1,
        onError: () => undefined,
      });
      try {
        expect(() =>
          createJobWorkerFor(RUNTIME_QUEUES, {
            connectionString: clone.url.runtime,
            database,
            handlers: incomplete,
            schedule: false,
            log: recordingLog().log,
            onError: () => undefined,
          }),
        ).toThrow(/queue "w\.[a-z]+" has no handler/);
      } finally {
        await database.close();
        give();
      }
    },
    SLOW.timeout,
  );
});
