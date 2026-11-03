import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDatabase } from "../src/index.js";
import { ensureQueuesFor } from "../src/jobs/queues.js";
import { createJobWorkerFor, poolSizeFor } from "../src/jobs/worker.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { handlersFor, recordingLog, waitFor } from "./support/worker-kit.js";
import { KILL_QUEUES, killScopes } from "./support/worker-registry.js";

// A worker that dies in the middle of a job (jobs-and-email sub-step 5b; note N142 (d) was the experiment, this is the
// test). A CHILD PROCESS runs the facade over a real connection, takes a job and holds it; the parent kills the child
// with SIGKILL, so nothing in the child runs again: no `finally`, no stop, no settlement. The job is left `active` in
// the database. A second worker, with supervision on (the facade always has it), must see the job expire, retry it, and
// finish it exactly once. Nothing here sleeps to guess: each wait polls the job's row up to a bound.
//
// On Windows `child.kill("SIGKILL")` calls TerminateProcess, which ends the process at once without running any of
// its code, the same effect as SIGKILL; the Linux container run of this file is where a POSIX SIGKILL is shown.

const SLOW = { timeout: 180_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../dist/test/support/kill-worker.js",
);

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const give = clones.reserve(1, "ensureQueues");
  try {
    await ensureQueuesFor(KILL_QUEUES, { connectionString: clone.url.migration });
  } finally {
    give();
  }
}, SLOW.timeout);

afterAll(async () => {
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

interface JobRow {
  id: string;
  state: string;
  retry_count: number;
}
const rowsOf = async (correlationId: string) =>
  (
    await owner.query<JobRow>(
      "SELECT id, state, retry_count FROM pgboss.job WHERE name = 'k.hold' AND data->>'correlationId' = $1",
      [correlationId],
    )
  ).rows;

/** Resolves with the id of the job once the child writes `started <jobId>`; rejects if the child ends first. */
function startedJob(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      seen += chunk.toString();
      const match = /^started (\S+)$/m.exec(seen);
      if (match) resolve(match[1]!);
    });
    child.on("exit", (code, signal) =>
      reject(new Error(`the child ended (code ${code}, signal ${signal}) before it took the job`)),
    );
  });
}

describe("a worker killed in the middle of a job (SIGKILL), recovered by a second worker's supervisor", () => {
  it(
    "the job stays active after the kill, is retried after its expiry by the second worker and completes exactly once with retry_count 1",
    async () => {
      const giveParent = clones.reserve(
        4 + poolSizeFor(KILL_QUEUES),
        "the parent's Database and worker",
      );
      const giveChild = clones.reserve(
        poolSizeFor(KILL_QUEUES) + 2,
        "the child's worker and Database",
      );
      const database = createDatabase({
        connectionString: clone.url.runtime,
        max: 3,
        onError: () => undefined,
      });
      const correlationId = await killScopes.withUnscoped(database, async (scope) => {
        const result = await scope.jobs.enqueue("k.hold", { userId: randomUUID() });
        if (result.status !== "queued") throw new Error("not queued");
        return result.correlationId;
      });

      const child = spawn(process.execPath, [FIXTURE], {
        env: { ...process.env, KILL_DATABASE_URL: clone.url.runtime },
        stdio: ["ignore", "pipe", "inherit"],
      });
      let second: ReturnType<typeof createJobWorkerFor> | undefined;
      try {
        const jobId = await Promise.race([
          startedJob(child),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("the child did not take the job in 60 s")), 60_000),
          ),
        ]);
        const [held] = await rowsOf(correlationId);
        expect(held).toMatchObject({ id: jobId, state: "active", retry_count: 0 });

        // The kill. SIGKILL cannot be caught: the child gets no chance to fail or complete its job.
        const exited = new Promise<string | null>((resolve) =>
          child.once("exit", (_code, signal) => resolve(signal)),
        );
        child.kill("SIGKILL");
        expect(await exited).toBe("SIGKILL");

        // Right after the kill the job is still `active` and still attempt 1: nothing has recovered it yet, because the
        // only worker is dead. (Without this the test could pass on a job that was never held.)
        const [orphaned] = await rowsOf(correlationId);
        expect(orphaned).toMatchObject({ id: jobId, state: "active", retry_count: 0 });

        // The second worker: the facade, supervision on (it always is), the supervisor looking every second. Its
        // handler records and completes.
        const kit = handlersFor(KILL_QUEUES);
        const recorded = recordingLog();
        const runs: { attempt: number; jobId: string }[] = [];
        kit.behaviors["k.hold"] = async (job) => {
          runs.push({ attempt: job.attempt, jobId: job.jobId });
        };
        second = createJobWorkerFor(
          KILL_QUEUES,
          {
            connectionString: clone.url.runtime,
            database,
            handlers: kit.handlers,
            schedule: false,
            log: recorded.log,
            onError: () => undefined,
          },
          { pollingIntervalSeconds: 1, maintenanceIntervalSeconds: 1 },
        );
        const startedAt = Date.now();
        await second.start();
        await waitFor(
          async () => (await rowsOf(correlationId))[0]?.state === "completed",
          "the orphaned job to be retried by the second worker and completed (expiry 4 s)",
          60_000,
        );
        const elapsed = Date.now() - startedAt;

        const finished = await rowsOf(correlationId);
        expect(finished).toHaveLength(1);
        expect(finished[0]).toMatchObject({ id: jobId, state: "completed", retry_count: 1 });
        // Exactly one run by the second worker, and it was the second attempt. The child never completed anything.
        expect(runs).toEqual([{ attempt: 2, jobId }]);
        // The job could not have come back before its expiry (4 s) ran out on the database's clock.
        expect(elapsed).toBeGreaterThanOrEqual(2_000);
        // And it stays that way: nothing runs it again.
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        expect(runs).toHaveLength(1);
        expect((await rowsOf(correlationId))[0]).toMatchObject({
          state: "completed",
          retry_count: 1,
        });
        expect(recorded.byMessage("job completed")).toHaveLength(1);
      } finally {
        child.kill("SIGKILL");
        await second?.stop({ timeoutMs: 2_000 });
        await database.close();
        giveChild();
        giveParent();
      }
    },
    SLOW.timeout,
  );
});
