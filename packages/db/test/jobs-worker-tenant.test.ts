import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDatabase, verifyMembership, type TenantHandlerContext } from "../src/index.js";
import { ensureQueuesFor } from "../src/jobs/queues.js";
import { createJobWorkerFor, poolSizeFor } from "../src/jobs/worker.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { TEST_JOB_QUEUES, testScopes } from "./support/job-registry.js";
import { createRuntimeBoss } from "./support/runtime-boss.js";
import { addMember, newOrganization, newUser } from "./support/seed.js";
import { handlersFor, recordingLog, waitFor } from "./support/worker-kit.js";

// The TENANT side of the job worker (exceptions-register row 24; ADR 0005 amendment of 2026-11-02, built in orgs-and-invites stop 4a),
// with the registry that exists only in tests and the RUNTIME role. For each job of a tenant queue the job layer reads the payload's
// organization and issues a JobContext; the handler gets the organization id and `scoped`, and NOTHING about a person and not the
// context object itself. A job whose organization does not exist is a no-op: completed, the handler never called (ADR 0005 rule 4).

const SLOW = { timeout: 120_000 };
const POLL_SECONDS = 0.5;
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const give = clones.reserve(1, "ensureQueues");
  try {
    await ensureQueuesFor(TEST_JOB_QUEUES, { connectionString: clone.url.migration });
  } finally {
    give();
  }
}, SLOW.timeout);
afterAll(async () => {
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

const stateOf = async (id: string) =>
  (await owner.query<{ state: string }>("SELECT state FROM pgboss.job WHERE id = $1", [id])).rows[0]
    ?.state;

function open() {
  const kit = handlersFor(TEST_JOB_QUEUES);
  const recorded = recordingLog();
  const giveDatabase = clones.reserve(4, "a Database of 3 connections and its sender");
  const database = createDatabase({
    connectionString: clone.url.runtime,
    max: 3,
    onError: () => undefined,
  });
  const giveWorker = clones.reserve(poolSizeFor(TEST_JOB_QUEUES), "the worker's pool");
  const worker = createJobWorkerFor(
    TEST_JOB_QUEUES,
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
  return {
    ...kit,
    ...recorded,
    database,
    worker,
    async close() {
      await worker.stop({ timeoutMs: 2_000 });
      await database.close();
      giveWorker();
      giveDatabase();
    },
  };
}

describe("a tenant job runs in its organization's job scope", () => {
  it(
    "the handler gets exactly { organizationId, scoped }: the payload's organization, a scope bound to it, no user, no role, no context object",
    SLOW,
    async () => {
      const app = open();
      try {
        const organizationId = (await newOrganization(owner)).id;
        const userId = (await newUser(owner)).id;
        await addMember(owner, organizationId, userId, "admin");
        const context = (await verifyMembership(app.database, userId, organizationId))!;
        const seen: { keys: string[]; organizationId: string; scoped: string | undefined }[] = [];
        app.behaviors["test.tenant-touch"] = async (_job, given) => {
          const tenant = given as TenantHandlerContext;
          seen.push({
            keys: Object.keys(tenant).sort(),
            organizationId: tenant.organizationId,
            scoped: (await tenant.scoped((scope) => scope.organization.get()))?.id,
          });
          expect(Object.isFrozen(tenant)).toBe(true);
        };
        const queued = await testScopes.withOrganization(app.database, context, (scope) =>
          scope.jobs.enqueue("test.tenant-touch", { projectId: randomUUID() }),
        );
        if (queued.status !== "queued") throw new Error("not queued");
        await app.worker.start();
        await waitFor(
          async () => (await stateOf(queued.jobId)) === "completed",
          "the job to complete",
        );
        expect(seen).toEqual([
          { keys: ["organizationId", "scoped"], organizationId, scoped: organizationId },
        ]);
      } finally {
        await app.close();
      }
    },
  );

  it(
    "a job whose organization does not exist: completed, the handler NOT called, one warning with ids only",
    SLOW,
    async () => {
      const app = open();
      const giveRaw = clones.reserve(1, "a raw pg-boss sender");
      const raw = createRuntimeBoss({
        connectionString: clone.url.runtime,
        max: 1,
        onError: () => undefined,
      });
      try {
        let calls = 0;
        app.behaviors["test.tenant-touch"] = async () => {
          calls += 1;
        };
        await raw.start();
        // A well-formed payload for an organization nobody has: the layer would fill a real one at enqueue, so it goes in directly.
        const nobody = randomUUID();
        const jobId = await raw.send("test.tenant-touch", {
          v: 1,
          correlationId: randomUUID(),
          organizationId: nobody,
          projectId: randomUUID(),
        });
        if (jobId === null) throw new Error("not sent");
        await app.worker.start();
        await waitFor(async () => (await stateOf(jobId)) === "completed", "the job to complete");
        expect(calls).toBe(0);
        const warnings = app.byMessage("job organization no longer exists, nothing done");
        expect(warnings).toHaveLength(1);
        expect(warnings[0]!.fields).toMatchObject({
          queue: "test.tenant-touch",
          jobId,
          outcome: "completed",
        });
        // Ids, counts and names only: not even the organization id it could not find.
        expect(app.text()).not.toContain(nobody);
      } finally {
        await raw.stop({ graceful: false, close: true });
        giveRaw();
        await app.close();
      }
    },
  );

  it("control: with the organization present the same raw job runs the handler", SLOW, async () => {
    const app = open();
    const giveRaw = clones.reserve(1, "a raw pg-boss sender");
    const raw = createRuntimeBoss({
      connectionString: clone.url.runtime,
      max: 1,
      onError: () => undefined,
    });
    try {
      let calls = 0;
      app.behaviors["test.tenant-touch"] = async () => {
        calls += 1;
      };
      await raw.start();
      const organizationId = (await newOrganization(owner)).id;
      const jobId = await raw.send("test.tenant-touch", {
        v: 1,
        correlationId: randomUUID(),
        organizationId,
        projectId: randomUUID(),
      });
      if (jobId === null) throw new Error("not sent");
      await app.worker.start();
      await waitFor(async () => (await stateOf(jobId)) === "completed", "the job to complete");
      expect(calls).toBe(1);
    } finally {
      await raw.stop({ graceful: false, close: true });
      giveRaw();
      await app.close();
    }
  });
});
