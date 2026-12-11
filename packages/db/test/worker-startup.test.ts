import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, inject, it } from "vitest";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { runWorker, type WorkerRun } from "./support/worker-process.js";

// The startup failures of the compiled worker (jobs-and-email sub-step 5b): what the process does, as a supervisor sees
// it, when it cannot start. Each case is a clone of the migrated template that is broken in one way, and the real
// `apps/worker` program (real registry, real logger) is started against it. The unreachable database (exit 69) is
// the `signals` check's case since 5a (tools/src/signals) and is not repeated here.
//
// The rules shown: a dependency that is not ready exits 69 (a supervisor may restart it), an invalid configuration exits
// 78 (it may not), the log says "worker failed to start" with a class and a code and no message, and no output holds the
// password of the database URL or a value of an invalid variable.

// The exit codes of @saas/core, written out: packages/db may not import it (note N163), and a test that repeats the
// numbers fails if either side changes them (the same choice as the `signals` check).
const EXIT_CONFIG = 78;
const EXIT_UNAVAILABLE = 69;

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);

afterAll(async () => {
  await clones.finish();
}, SLOW.timeout);

/** A clone of its own for a case, broken by `breakIt` as the migration role. */
async function brokenClone(
  breakIt: (sql: (text: string) => Promise<unknown>) => Promise<void>,
): Promise<CloneDatabase> {
  const clone = await clones.create();
  const migration = await clone.connect("migration");
  try {
    await breakIt((text) => migration.query(text));
  } finally {
    await migration.end();
  }
  return clone;
}

// The worker validates its mail settings at startup (sub-step 6); these tests are about the database, so they use the in-memory
// transport, which the worker accepts outside production.
const MAIL = {
  MAIL_TRANSPORT: "memory",
  MAIL_FROM: "no-reply@example.test",
  APP_BASE_URL: "http://127.0.0.1:5180",
};

const startWorkerOn = (clone: CloneDatabase, stopWhen?: string) =>
  runWorker(
    {
      RUNTIME_DATABASE_URL: clone.url.runtime,
      LOG_LEVEL: "info",
      SHUTDOWN_TIMEOUT_MS: "5000",
      ...MAIL,
    },
    stopWhen === undefined ? {} : { stopWhen },
  );

const messages = (run: WorkerRun) => run.log.map((line) => line["msg"]);
const lineWith = (run: WorkerRun, msg: string) => run.log.find((line) => line["msg"] === msg);

/** Nothing the process wrote holds the password of the URL it was given, or the URL itself. */
function expectNoSecret(run: WorkerRun, url: string) {
  const output = run.stdout + run.stderr;
  const { password } = new URL(url);
  expect(password.length).toBeGreaterThan(0);
  expect(output).not.toContain(password);
  expect(output).not.toContain(url);
}

describe("the compiled worker when it cannot start", () => {
  it(
    "CONTROL: against an intact migrated database it starts (so the failures below are caused by what was broken)",
    async () => {
      const clone = await clones.create();
      const run = await startWorkerOn(clone, "worker started");
      expect(messages(run)).toContain("worker started");
      expect(messages(run)).not.toContain("worker failed to start");
      // It ended because the test killed it, not by itself.
      expect(run.signal).toBe("SIGKILL");
    },
    SLOW.timeout,
  );

  it(
    "the job schema is missing (pg-boss not installed): exit 69, one error line 'worker failed to start', no secret",
    async () => {
      const clone = await brokenClone(async (sql) => {
        await sql("DROP SCHEMA pgboss CASCADE");
      });
      const run = await startWorkerOn(clone);
      expect(run.code).toBe(EXIT_UNAVAILABLE);
      expect(messages(run)).not.toContain("worker started");
      const failed = lineWith(run, "worker failed to start");
      expect(failed).toMatchObject({
        level: 50,
        service: "worker",
        errorClass: "Error",
        check: "job-worker",
      });
      expect(typeof failed?.["cause"]).toBe("string");
      expect(typeof failed?.["elapsedMs"]).toBe("number");
      expectNoSecret(run, clone.url.runtime);
    },
    SLOW.timeout,
  );

  it(
    "a queue of the registry is missing in the database (ensureQueues was not run): exit 69, the log names the queue, no secret",
    async () => {
      const clone = await brokenClone(async (sql) => {
        await sql("SELECT pgboss.delete_queue('email.send')");
      });
      const run = await startWorkerOn(clone);
      expect(run.code).toBe(EXIT_UNAVAILABLE);
      expect(messages(run)).not.toContain("worker started");
      expect(lineWith(run, "job queue is missing, run ops migrate")).toMatchObject({
        level: 50,
        queue: "email.send",
      });
      expect(lineWith(run, "worker failed to start")).toMatchObject({
        level: 50,
        errorClass: "Error",
        errorCode: "QUEUE_MISSING",
      });
      expectNoSecret(run, clone.url.runtime);
    },
    SLOW.timeout,
  );

  it(
    "the dead-letter queue of a registry queue is missing: exit 69 and the log names the dead-letter queue",
    async () => {
      const clone = await brokenClone(async (sql) => {
        // A queue that is named as a dead-letter queue cannot be deleted (foreign key), so the link goes first.
        await sql("UPDATE pgboss.queue SET dead_letter = NULL WHERE name = 'email.send'");
        await sql("SELECT pgboss.delete_queue('email.send.dead')");
      });
      const run = await startWorkerOn(clone);
      expect(run.code).toBe(EXIT_UNAVAILABLE);
      expect(lineWith(run, "job queue is missing, run ops migrate")).toMatchObject({
        queue: "email.send.dead",
      });
      expectNoSecret(run, clone.url.runtime);
    },
    SLOW.timeout,
  );

  it(
    "an invalid environment: exit 78 before any logger exists (so no 'worker failed to start' line), the message names the variable and never its value",
    async () => {
      const sentinel = randomBytes(12).toString("hex");
      const invalidUrl = `mysql://someone:${sentinel}@127.0.0.1:1/nothing`;
      const invalid = await runWorker({
        RUNTIME_DATABASE_URL: invalidUrl,
        LOG_LEVEL: "info",
        ...MAIL,
      });
      expect(invalid.code).toBe(EXIT_CONFIG);
      expect(invalid.stderr).toContain("RUNTIME_DATABASE_URL");
      expect(invalid.log).toEqual([]);
      expect(invalid.stdout + invalid.stderr).not.toContain(sentinel);

      // The same when the variable is not set at all.
      const unset = await runWorker({ LOG_LEVEL: "info", ...MAIL });
      expect(unset.code).toBe(EXIT_CONFIG);
      expect(unset.stderr).toContain("RUNTIME_DATABASE_URL");
      expect(unset.log).toEqual([]);
    },
    SLOW.timeout,
  );
});
