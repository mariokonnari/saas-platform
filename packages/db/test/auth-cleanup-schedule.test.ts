import { randomUUID } from "node:crypto";
import {
  AUTH_CLEANUP_BATCH_SIZE,
  defineQueues,
  idField,
  JOB_QUEUES,
  RATE_LIMIT_CLEANUP_AFTER_SECONDS,
  systemPayload,
  systemQueue,
} from "@saas/shared";
import { PgBoss, TestClock } from "pg-boss";
import type pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";
import { cleanupExpiredAuth, type AuthCleanupCounts } from "../src/auth-cleanup.js";
import { createDatabase, withUnscoped } from "../src/index.js";
import { ensureQueues } from "../src/ops.js";
import { ensureQueuesFor } from "../src/jobs/queues.js";
import { createJobWorkerFor, poolSizeFor } from "../src/jobs/worker.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { runOps } from "./support/ops-cli.js";
import { newUser, openDatabase } from "./support/seed.js";
import { recordingLog } from "./support/worker-kit.js";
import { runWorker } from "./support/worker-process.js";

// Where the auth cleanup's schedule comes from and who turns it into jobs (auth stop 6; ADR 0013 D5; note N229):
//   * `ensureQueues` (run by `ops migrate`, the migration role) writes ONE schedule for every registry queue with a cron and removes every
//     other row of pgboss.schedule; running it again changes nothing;
//   * a firing on virtual time (a TestClock, the migration role, as in note N142 (c)) creates one job and runs the handler once;
//   * the production rule for who schedules: every worker process does (the compiled worker starts pg-boss's scheduler), the API never
//     does (its sender does not), observed by what a scheduler leaves in the database: pg-boss's internal queue `__pgboss__send-it`,
//     which its scheduler creates when it starts (timekeeper.js 259).

const SLOW = { timeout: 180_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
const SEND_IT = "__pgboss__send-it";
const CLEANUP = JOB_QUEUES["auth.cleanup"];

afterAll(async () => {
  await clones.finish();
}, SLOW.timeout);

interface ScheduleRow {
  name: string;
  key: string;
  cron: string;
  timezone: string;
  data: unknown;
  updated_on: Date;
}

const schedules = async (owner: pg.Client) =>
  (
    await owner.query<ScheduleRow>(
      "SELECT name, key, cron, timezone, data, updated_on FROM pgboss.schedule ORDER BY name, key",
    )
  ).rows;

const queueExists = async (owner: pg.Client, name: string) =>
  (await owner.query("SELECT 1 FROM pgboss.queue WHERE name = $1", [name])).rowCount === 1;

/** A plain pg-boss instance as the migration role, for a test to write rows the registry would not. */
async function rawBoss(clone: CloneDatabase, schedule = false) {
  const give = clones.reserve(schedule ? 2 : 1, "a raw pg-boss instance");
  const boss = new PgBoss({
    connectionString: clone.url.migration,
    max: schedule ? 2 : 1,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule,
    registerInstance: false,
  });
  boss.on("error", () => undefined);
  await boss.start();
  return {
    boss,
    async stop() {
      await boss.stop({ graceful: false, close: true });
      give();
    },
  };
}

describe("the schedule of auth.cleanup, written by ensureQueues under the migration role", () => {
  it(
    "after ops migrate (the template is built by the real command) there is exactly one schedule: auth.cleanup, key '', every 10 minutes, UTC, the envelope as its payload",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      try {
        const rows = await schedules(owner);
        expect(
          rows.map(({ name, key, cron, timezone }) => ({ name, key, cron, timezone })),
        ).toEqual([{ name: "auth.cleanup", key: "", cron: "*/10 * * * *", timezone: "UTC" }]);
        expect(CLEANUP.policy.cron).toBe("*/10 * * * *");
        expect(CLEANUP.payload.safeParse(rows[0]!.data).success).toBe(true);
      } finally {
        await owner.end();
      }
    },
    SLOW.timeout,
  );

  it(
    "running ensureQueues twice gives one schedule, and the second run reports it unchanged and does not rewrite it",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      try {
        const [before] = await schedules(owner);
        const first = await ensureQueues({ connectionString: clone.url.migration });
        const second = await ensureQueues({ connectionString: clone.url.migration });
        for (const run of [first, second]) {
          expect(run.schedules).toEqual({
            created: [],
            updated: [],
            unchanged: ["auth.cleanup"],
            removed: [],
          });
        }
        const after = await schedules(owner);
        expect(after).toHaveLength(1);
        expect(after[0]!.updated_on).toEqual(before!.updated_on);
        expect(after[0]!.data).toEqual(before!.data);
      } finally {
        await owner.end();
      }
    },
    SLOW.timeout,
  );

  it(
    "the real ops migrate command run again on a migrated database: still one schedule, and it says so",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      try {
        const result = await runOps(["migrate"], { MIGRATION_DATABASE_URL: clone.url.migration });
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toContain(
          "the job schedules are in place (0 created, 0 updated, 1 unchanged, 0 removed)",
        );
        expect((await schedules(owner)).map((row) => row.name)).toEqual(["auth.cleanup"]);
      } finally {
        await owner.end();
      }
    },
    SLOW.timeout,
  );

  it(
    "a drifted schedule table is brought back to the registry: a second key and a stray schedule are removed, a changed cron is replaced",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      const raw = await rawBoss(clone);
      try {
        const envelope = () => ({ v: 1, correlationId: randomUUID() });
        await raw.boss.schedule("auth.cleanup", "5 * * * *", envelope());
        await raw.boss.schedule("auth.cleanup", "0 * * * *", envelope(), { key: "extra" });
        await raw.boss.schedule("email.send", "* * * * *", {
          ...envelope(),
          userId: randomUUID(),
          template: "test-email",
        });
        // CONTROL: the drift is real.
        expect((await schedules(owner)).map((row) => `${row.name}#${row.key}:${row.cron}`)).toEqual(
          ["auth.cleanup#:5 * * * *", "auth.cleanup#extra:0 * * * *", "email.send#:* * * * *"],
        );
        const result = await ensureQueues({ connectionString: clone.url.migration });
        expect(result.schedules).toEqual({
          created: [],
          updated: ["auth.cleanup"],
          unchanged: [],
          removed: ["auth.cleanup#extra", "email.send"],
        });
        expect((await schedules(owner)).map((row) => `${row.name}#${row.key}:${row.cron}`)).toEqual(
          ["auth.cleanup#:*/10 * * * *"],
        );
      } finally {
        await raw.stop();
        await owner.end();
      }
    },
    SLOW.timeout,
  );

  it(
    "a cron on a queue whose payload needs more than the envelope is refused, and no schedule is written for it",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      try {
        const registry = defineQueues({
          "x.cron-with-id": systemQueue({
            payload: systemPayload({ userId: idField }),
            policy: {
              retryLimit: 0,
              retryDelaySeconds: 1,
              retryBackoff: false,
              expireInSeconds: 60,
              concurrency: 1,
              deadLetter: "x.cron-with-id.dead",
              queuePolicy: "standard",
              cron: "* * * * *",
            },
          }),
        });
        const before = await schedules(owner);
        await expect(
          ensureQueuesFor(registry, { connectionString: clone.url.migration }),
        ).rejects.toThrow(/needs more than the envelope.*Nothing was changed/);
        // Nothing was changed: no queue made, and the existing schedule (auth.cleanup) is still there, as it was.
        expect(await queueExists(owner, "x.cron-with-id")).toBe(false);
        expect(await schedules(owner)).toEqual(before);
        expect(before.map((row) => row.name)).toEqual(["auth.cleanup"]); // control: there was something to lose
      } finally {
        await owner.end();
      }
    },
    SLOW.timeout,
  );

  it(
    "the queue policy 'short' keeps one queued keyless job (a cron firing has no key): a second firing while one waits is dropped; control: the standard dead-letter queue keeps both",
    async () => {
      const clone = await clones.create();
      const raw = await rawBoss(clone);
      try {
        const envelope = () => ({ v: 1, correlationId: randomUUID() });
        expect(await raw.boss.send("auth.cleanup", envelope())).toEqual(expect.any(String));
        expect(await raw.boss.send("auth.cleanup", envelope())).toBeNull();
        expect(await raw.boss.send("auth.cleanup.dead", envelope())).toEqual(expect.any(String));
        expect(await raw.boss.send("auth.cleanup.dead", envelope())).toEqual(expect.any(String));
      } finally {
        await raw.stop();
      }
    },
    SLOW.timeout,
  );
});

describe("a firing on virtual time (a TestClock, the migration role)", () => {
  it(
    "across one */10 boundary the scheduler makes ONE keyless auth.cleanup job, the handler runs once, and it deletes the expired session and keeps the live one; control: nothing before the boundary",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      const giveDatabase = clones.reserve(2, "a Database");
      const database = createDatabase({
        connectionString: clone.url.runtime,
        max: 1,
        onError: () => undefined,
      });
      // Twenty virtual seconds before a 10-minute boundary at least a minute ahead: the scheduler's first pass (at start) looks back
      // 60 seconds and finds no occurrence, the next pass (30 s later) finds the one at the boundary (N183). Virtual time is the
      // TestClock's alone (`pgboss.job_now()` reads it), so it needs no relation to the real clock beyond being after the schedule.
      const TEN_MINUTES = 600_000;
      const boundary = Math.ceil((Date.now() + 60_000) / TEN_MINUTES) * TEN_MINUTES;
      const clock = new TestClock(boundary - 20_000);
      const runs: string[] = [];
      const counts: AuthCleanupCounts[] = [];
      const give = clones.reserve(poolSizeFor(JOB_QUEUES), "the worker's pool");
      const worker = createJobWorkerFor(
        JOB_QUEUES,
        {
          connectionString: clone.url.migration,
          database,
          handlers: {
            "email.send": async () => undefined,
            "invitation.send": async () => undefined,
            // The real handler's work (apps/worker cannot be imported here; its log line is tested in auth-cleanup.test.ts).
            "auth.cleanup": async (job, context) => {
              runs.push(job.jobId);
              counts.push(
                await cleanupExpiredAuth(context.unscoped, {
                  batchSize: AUTH_CLEANUP_BATCH_SIZE,
                  rateLimitRetainSeconds: RATE_LIMIT_CLEANUP_AFTER_SECONDS,
                }),
              );
            },
          },
          schedule: true,
          log: recordingLog().log,
          onError: () => undefined,
        },
        { clock, pollingIntervalSeconds: 1 },
      );
      const cleanupJobs = async () =>
        (
          await owner.query<{ id: string; state: string; singleton_key: string | null }>(
            "SELECT id, state, singleton_key FROM pgboss.job WHERE name = 'auth.cleanup'",
          )
        ).rows;
      const quiet = () => new Promise((resolve) => setTimeout(resolve, 5));
      try {
        const user = await newUser(owner);
        await owner.query(
          `INSERT INTO sessions (id_hash, user_id, csrf_token, idle_expires_at, absolute_expires_at)
           SELECT sha256(convert_to(gen_random_uuid()::text || g::text, 'UTF8')), $1,
                  rtrim(translate(encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'base64'), '+/', '-_'), '='),
                  CASE WHEN g = 1 THEN now() - interval '1 minute' ELSE now() + interval '1 day' END, now() + interval '2 days'
           FROM generate_series(1, 2) g`,
          [user.id],
        );
        await worker.start();
        for (let second = 0; second < 15; second += 1) {
          await clock.tick(1_000);
          await quiet();
        }
        // CONTROL: five virtual seconds before the boundary nothing has fired (so the job below is the boundary's).
        expect(await cleanupJobs()).toEqual([]);
        for (let second = 0; second < 85; second += 1) {
          await clock.tick(1_000);
          await quiet();
        }
        for (let step = 0; step < 6; step += 1) {
          await clock.tick(500);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const jobs = await cleanupJobs();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]).toMatchObject({ state: "completed", singleton_key: null });
        expect(runs).toEqual([jobs[0]!.id]);
        expect(counts).toEqual([{ sessions: 1, authTokens: 0, rateLimits: 0, batches: 3 }]);
        const { rows } = await owner.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM sessions WHERE user_id = $1",
          [user.id],
        );
        expect(Number(rows[0]!.n)).toBe(1);
      } finally {
        await worker.stop({ timeoutMs: 2_000 });
        give();
        await database.close();
        giveDatabase();
        await owner.end();
      }
    },
    SLOW.timeout,
  );
});

describe("who schedules: every worker process, never the API", () => {
  it(
    "the API's job sender is not a scheduler: an enqueue starts it and no scheduler trace appears; control: a pg-boss instance with schedule true leaves one",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      const app = openDatabase(clones, clone, 2);
      try {
        expect(await queueExists(owner, SEND_IT)).toBe(false);
        const user = await newUser(owner);
        // The same Database the API makes (createDatabase): its sender starts on the first enqueue.
        const result = await withUnscoped(app.database, (scope) =>
          scope.jobs.enqueue("email.send", { userId: user.id, template: "test-email" }),
        );
        expect(result.status).toBe("queued");
        expect(await queueExists(owner, SEND_IT)).toBe(false);
        // CONTROL: the probe sees a scheduler when there is one.
        const scheduler = await rawBoss(clone, true);
        try {
          expect(await queueExists(owner, SEND_IT)).toBe(true);
        } finally {
          await scheduler.stop();
        }
      } finally {
        await app.close();
        await owner.end();
      }
    },
    SLOW.timeout,
  );

  it(
    "the compiled worker (apps/worker main.ts, the production wiring) starts pg-boss's scheduler: once it says 'worker started' the scheduler's queue exists",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      try {
        expect(await queueExists(owner, SEND_IT)).toBe(false); // control: a fresh clone has no scheduler trace
        const give = clones.reserve(12, "the compiled worker");
        try {
          const run = await runWorker(
            {
              RUNTIME_DATABASE_URL: clone.url.runtime,
              LOG_LEVEL: "info",
              SHUTDOWN_TIMEOUT_MS: "5000",
              MAIL_TRANSPORT: "memory",
              MAIL_FROM: "no-reply@example.test",
              APP_BASE_URL: "http://127.0.0.1:5180",
            },
            { stopWhen: "worker started" },
          );
          expect(run.log.map((line) => line["msg"])).toContain("worker started");
        } finally {
          give();
        }
        expect(await queueExists(owner, SEND_IT)).toBe(true);
      } finally {
        await owner.end();
      }
    },
    SLOW.timeout,
  );
});
