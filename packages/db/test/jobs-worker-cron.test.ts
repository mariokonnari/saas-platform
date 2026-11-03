import { randomUUID } from "node:crypto";
import { PgBoss, TestClock } from "pg-boss";
import { afterAll, describe, expect, inject, it } from "vitest";
import { createDatabase } from "../src/index.js";
import { ensureQueuesFor } from "../src/jobs/queues.js";
import { createJobWorkerFor, poolSizeFor } from "../src/jobs/worker.js";
import { trackClones } from "./support/harness.js";
import { handlersFor, recordingLog } from "./support/worker-kit.js";
import { CRON_QUEUES } from "./support/worker-registry.js";

// The cron scheduler of the worker (jobs-and-email sub-step 5b; experiment (c) of note N142). Two worker instances over
// one database share one TestClock and each runs the facade as the MIGRATION role (a TestClock replaces
// `pgboss.job_now()`, so it cannot be the runtime role). The recurring queue "cron.tick" has a schedule that the TEST
// registers (the registry's `cron` field has no consumer yet, note N171). Time is virtual: 185 seconds pass in about as
// many one-second ticks, and every firing is counted from the database and from what the handlers ran.
//
// Each scenario has a clone of its own, because the scheduler's claim lives in the schema and the clock moves it forward.

const SLOW = { timeout: 180_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
const CRON = "* * * * *";
const VIRTUAL_SECONDS = 185;

afterAll(async () => {
  await clones.finish();
}, SLOW.timeout);

const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function registerSchedule(connectionString: string): Promise<void> {
  const boss = new PgBoss({
    connectionString,
    max: 1,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on("error", () => undefined);
  await boss.start();
  try {
    await boss.schedule("cron.tick", CRON, {
      v: 1,
      correlationId: randomUUID(),
      userId: randomUUID(),
    });
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}

interface Firing {
  jobId: string;
  worker: string;
}

/** `schedulers[i]` is the `schedule` option of worker i. Returns what was created in the database and what ran. */
async function scenario(schedulers: boolean[]) {
  const clone = await clones.create();
  const owner = await clone.connect("migration");
  const giveEnsure = clones.reserve(1, "ensureQueues");
  try {
    await ensureQueuesFor(CRON_QUEUES, { connectionString: clone.url.migration });
    await registerSchedule(clone.url.migration);
  } finally {
    giveEnsure();
  }
  const giveDatabase = clones.reserve(2, "a Database");
  const database = createDatabase({
    connectionString: clone.url.runtime,
    max: 1,
    onError: () => undefined,
  });
  const clock = new TestClock(Date.now());
  const startedAt = clock.now();
  const ran: Firing[] = [];
  const workers = schedulers.map((schedule, index) => {
    const kit = handlersFor(CRON_QUEUES);
    kit.behaviors["cron.tick"] = async (job) => {
      ran.push({ jobId: job.jobId, worker: `w${index + 1}` });
    };
    const give = clones.reserve(poolSizeFor(CRON_QUEUES), `the pool of worker ${index + 1}`);
    const worker = createJobWorkerFor(
      CRON_QUEUES,
      {
        connectionString: clone.url.migration,
        database,
        handlers: kit.handlers,
        schedule,
        log: recordingLog().log,
        onError: () => undefined,
      },
      { clock, pollingIntervalSeconds: 1 },
    );
    return { worker, give };
  });
  try {
    for (const { worker } of workers) await worker.start();
    for (let second = 0; second < VIRTUAL_SECONDS; second += 1) {
      await clock.tick(1_000);
      await quiet(5);
    }
    // Let the last firing's handler finish: a few more virtual seconds, still short of the next minute boundary
    // being relevant to the assertions (the jobs are read after this).
    for (let second = 0; second < 3; second += 1) {
      await clock.tick(500);
      await quiet(20);
    }
    const jobs = (
      await owner.query<{ id: string; state: string; slot: number }>(
        "SELECT id, state, floor(extract(epoch FROM start_after) / 60)::bigint::float8 AS slot FROM pgboss.job WHERE name = 'cron.tick' ORDER BY start_after",
      )
    ).rows;
    const endedAt = clock.now();
    return {
      jobs,
      ran,
      // Minute boundaries the virtual clock crossed: the number of firings to expect, or one more (the first fires at once).
      boundaries: Math.floor(endedAt / 60_000) - Math.floor(startedAt / 60_000),
    };
  } finally {
    for (const { worker, give } of workers) {
      await worker.stop({ timeoutMs: 2_000 });
      give();
    }
    await database.close();
    giveDatabase();
    await owner.end();
  }
}

function expectEachFiringRanOnce(result: Awaited<ReturnType<typeof scenario>>) {
  const { jobs, ran, boundaries } = result;
  // About one job per virtual minute (the boundaries crossed, plus the one that fires at once).
  expect(jobs.length).toBeGreaterThanOrEqual(boundaries);
  expect(jobs.length).toBeLessThanOrEqual(boundaries + 1);
  expect(jobs.length).toBeGreaterThanOrEqual(3);
  // One job per minute slot: the schedule never created the same firing twice.
  expect(new Set(jobs.map((job) => job.slot)).size).toBe(jobs.length);
  // Every job completed, and each ran exactly once, by exactly one worker.
  expect(jobs.every((job) => job.state === "completed")).toBe(true);
  expect(ran).toHaveLength(jobs.length);
  expect(new Set(ran.map((firing) => firing.jobId))).toEqual(new Set(jobs.map((job) => job.id)));
}

describe("the cron scheduler across two workers on one database (virtual time, the MIGRATION role)", () => {
  it(
    "exactly one worker has schedule true (the shape of production): every firing is created and run once",
    async () => {
      expectEachFiringRanOnce(await scenario([true, false]));
    },
    SLOW.timeout,
  );

  it(
    "both workers have schedule true: still one job per firing, each run once (pg-boss deduplicates the schedulers)",
    async () => {
      expectEachFiringRanOnce(await scenario([true, true]));
    },
    SLOW.timeout,
  );

  it(
    "CONTROL: no worker has schedule true: a schedule exists, the clock runs three virtual minutes, and nothing is created or run",
    async () => {
      const { jobs, ran, boundaries } = await scenario([false, false]);
      // The clock did cross minute boundaries (so a scheduler would have fired) ...
      expect(boundaries).toBeGreaterThanOrEqual(3);
      // ... and with no scheduler nothing happened.
      expect(jobs).toEqual([]);
      expect(ran).toEqual([]);
    },
    SLOW.timeout,
  );
});
