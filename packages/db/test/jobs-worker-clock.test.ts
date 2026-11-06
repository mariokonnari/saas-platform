import { randomUUID } from "node:crypto";
import { TestClock } from "pg-boss";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDatabase } from "../src/index.js";
import { ensureQueuesFor } from "../src/jobs/queues.js";
import { createJobWorkerFor, poolSizeFor } from "../src/jobs/worker.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { handlersFor, recordingLog } from "./support/worker-kit.js";
import { CLOCK_QUEUES, clockScopes } from "./support/worker-registry.js";

// The worker with a TestClock (jobs-and-email sub-step 5a; note N142 (c)): retry delay, backoff and the dead letter after
// the last attempt, in VIRTUAL time, so no test waits for a delay. A TestClock replaces `pgboss.job_now()` and creates a
// table in the `pgboss` schema, so the worker here connects as the MIGRATION role (the only role in this file that is not
// the runtime role), and the file has a clone of its own. The jobs are enqueued by the runtime role through the scope, in
// real time, before the clock starts; the clock starts after them so that they are already due.

const SLOW = { timeout: 180_000 };
const POLL_SECONDS = 1;
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const give = clones.reserve(1, "ensureQueues");
  try {
    await ensureQueuesFor(CLOCK_QUEUES, { connectionString: clone.url.migration });
  } finally {
    give();
  }
}, SLOW.timeout);

afterAll(async () => {
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const stateOf = async (id: string) =>
  (await owner.query<{ state: string }>("SELECT state FROM pgboss.job WHERE id = $1", [id])).rows[0]
    ?.state;
const deadLetters = async (queue: string, correlationId: string) =>
  (
    await owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1 AND data->>'correlationId' = $2",
      [`${queue}.dead`, correlationId],
    )
  ).rows[0]!.n;

/** Moves the clock a second at a time until `done`, giving the handlers real time to run after each step. */
async function advanceUntil(
  clock: TestClock,
  done: () => boolean | Promise<boolean>,
  what: string,
  stepMs = 1_000,
  maxSteps = 900,
): Promise<void> {
  for (let i = 0; i < maxSteps; i += 1) {
    if (await done()) return;
    await clock.tick(stepMs);
    await quiet(5);
  }
  throw new Error(`the virtual clock moved ${maxSteps} steps and "${what}" did not happen`);
}
async function advance(clock: TestClock, ms: number, stepMs = 1_000): Promise<void> {
  for (let moved = 0; moved < ms; moved += stepMs) {
    await clock.tick(stepMs);
    await quiet(5);
  }
}

async function scenario(queue: "c.backoff" | "c.fixed") {
  const kit = handlersFor(CLOCK_QUEUES);
  const recorded = recordingLog();
  const giveDatabase = clones.reserve(4, "a Database and its sender");
  const database = createDatabase({
    connectionString: clone.url.runtime,
    max: 3,
    onError: () => undefined,
  });
  const queued = await clockScopes.withUnscoped(database, async (scope) => {
    const result = await scope.jobs.enqueue(queue, { userId: randomUUID() });
    if (result.status !== "queued") throw new Error("not queued");
    return result;
  });
  // The clock starts after the enqueue (real time), so the job is already due when the first poll runs.
  const clock = new TestClock(Date.now() + 1_000);
  const attempts: { attempt: number; at: number }[] = [];
  kit.behaviors[queue] = async (job) => {
    attempts.push({ attempt: job.attempt, at: clock.now() });
    throw new Error("always fails");
  };
  const giveWorker = clones.reserve(poolSizeFor(CLOCK_QUEUES), "the worker's pool");
  const worker = createJobWorkerFor(
    CLOCK_QUEUES,
    {
      connectionString: clone.url.migration,
      database,
      handlers: kit.handlers,
      schedule: false,
      log: recorded.log,
      onError: () => undefined,
    },
    { clock, pollingIntervalSeconds: POLL_SECONDS },
  );
  await worker.start();
  return {
    ...recorded,
    queued,
    clock,
    attempts,
    async close() {
      await worker.stop({ timeoutMs: 2_000 });
      await database.close();
      giveWorker();
      giveDatabase();
    },
  };
}

describe("retry timing and backoff in virtual time (the worker as the MIGRATION role, because of the TestClock)", () => {
  it(
    "a fixed retry delay: no retry one second early (control: the clock moved), the retry within a poll of the delay, then the dead letter",
    async () => {
      const run = await scenario("c.fixed");
      try {
        await advanceUntil(run.clock, () => run.attempts.length >= 1, "the first attempt");
        const first = run.attempts[0]!;
        expect(first.attempt).toBe(1);
        // Up to 29 virtual seconds after the attempt (the delay is 30): still one attempt, and the clock did move.
        const before = run.clock.now();
        await advance(run.clock, first.at + 29_000 - before);
        expect(run.clock.now()).toBe(first.at + 29_000);
        expect(run.attempts).toHaveLength(1);
        await advanceUntil(run.clock, () => run.attempts.length >= 2, "the retry", 1_000, 20);
        const second = run.attempts[1]!;
        expect(second.attempt).toBe(2);
        expect(second.at - first.at).toBeGreaterThanOrEqual(30_000);
        expect(second.at - first.at).toBeLessThanOrEqual(30_000 + 2 * POLL_SECONDS * 1_000 + 1_000);
        // The queue allows one retry: nothing more, however long the clock runs.
        await advance(run.clock, 200_000, 5_000);
        expect(run.attempts).toHaveLength(2);
      } finally {
        await run.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "exponential backoff with a bounded number of attempts, then the dead-letter queue and one error line on the last attempt with the same correlation id",
    async () => {
      const run = await scenario("c.backoff");
      try {
        await advanceUntil(run.clock, () => run.attempts.length >= 3, "three attempts");
        const [a1, a2, a3] = run.attempts as [
          (typeof run.attempts)[number],
          (typeof run.attempts)[number],
          (typeof run.attempts)[number],
        ];
        expect([a1.attempt, a2.attempt, a3.attempt]).toEqual([1, 2, 3]);
        // pg-boss's formula with a 30 s delay: min(max, 30 * (2^n / 2 + 2^n / 2 * random)), n = 1 then 2, jitter included.
        const slack = 2 * POLL_SECONDS * 1_000 + 1_000;
        const gap1 = a2.at - a1.at;
        const gap2 = a3.at - a2.at;
        expect(gap1).toBeGreaterThanOrEqual(30_000);
        expect(gap1).toBeLessThanOrEqual(60_000 + slack);
        expect(gap2).toBeGreaterThanOrEqual(60_000);
        expect(gap2).toBeLessThanOrEqual(120_000 + slack);

        await advanceUntil(
          run.clock,
          async () => (await stateOf(run.queued.jobId)) === "failed",
          "the terminal state",
          1_000,
          30,
        );
        await advance(run.clock, 400_000, 5_000);
        expect(run.attempts).toHaveLength(3);
        expect(await deadLetters("c.backoff", run.queued.correlationId)).toBe(1);

        const warns = run.byMessage("job failed, will be retried");
        const errors = run.lines.filter((line) => line.level === "error");
        expect(warns.map((line) => line.fields["attempt"])).toEqual([1, 2]);
        expect(errors).toHaveLength(1);
        expect(errors[0]!.message).toBe("job failed on its last attempt, dead-lettered");
        expect(errors[0]!.fields).toMatchObject({
          queue: "c.backoff",
          jobId: run.queued.jobId,
          attempt: 3,
          outcome: "dead-lettered",
          errorClass: "Error",
          correlationId: run.queued.correlationId,
        });
        // The same correlation id on every line of the job, from its first attempt to its last.
        const ids = new Set(run.lines.map((line) => line.fields["correlationId"]));
        expect([...ids]).toEqual([run.queued.correlationId]);
      } finally {
        await run.close();
      }
    },
    SLOW.timeout,
  );
});
