import { JOB_QUEUES, systemPayload, systemQueue, defineQueues, idField } from "@saas/shared";
import { PgBoss } from "pg-boss";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { ensureQueues, migrateDatabase } from "../src/ops.js";
import { ensureQueuesFor } from "../src/jobs/queues.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { TEST_JOB_QUEUES } from "./support/job-registry.js";

// ensureQueues (jobs-and-email step, sub-step 3; notes N152 and N156): the queues of the registry exist before anything
// sends, created UNDER THE MIGRATION ROLE by `ops migrate`, with their policy and their dead-letter queue, and repeating
// it changes nothing. The second half shows what the RUNTIME role can and cannot do with the queue tables, as it is:
// it sends, it cannot make a partitioned queue or run DDL, and (a stated limit, N156) it CAN still create a standard queue.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let migrationBoss: PgBoss;
let runtimeBoss: PgBoss;
const gives: (() => void)[] = [];

const startBoss = async (connectionString: string) => {
  gives.push(clones.reserve(1, "a pg-boss connection"));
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
  return boss;
};

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  migrationBoss = await startBoss(clone.url.migration);
  runtimeBoss = await startBoss(clone.url.runtime);
}, SLOW.timeout);

afterAll(async () => {
  await migrationBoss?.stop({ graceful: false, close: true });
  await runtimeBoss?.stop({ graceful: false, close: true });
  for (const give of gives) give();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

/** What a queue is, without its counters. */
const shape = async (boss: PgBoss, name: string) => {
  const queue = await boss.getQueue(name);
  if (queue === null) return null;
  const {
    policy,
    retryLimit,
    retryDelay,
    retryBackoff,
    retryDelayMax,
    expireInSeconds,
    deadLetter,
  } = queue;
  return {
    policy,
    retryLimit,
    retryDelay,
    retryBackoff,
    retryDelayMax,
    expireInSeconds,
    deadLetter,
  };
};
const allShapes = async (names: string[]) =>
  Object.fromEntries(await Promise.all(names.map(async (n) => [n, await shape(migrationBoss, n)])));

describe("ensureQueues: the real registry, under the migration role", () => {
  it(
    "the template, built by the real ops migrate, already has email.send with its policy and its dead-letter queue",
    async () => {
      expect(await shape(migrationBoss, "email.send")).toEqual({
        policy: "short",
        retryLimit: 5,
        retryDelay: 30,
        retryBackoff: true,
        retryDelayMax: 900,
        expireInSeconds: 120,
        deadLetter: "email.send.dead",
      });
      const dead = await shape(migrationBoss, "email.send.dead");
      expect(dead).toMatchObject({ policy: "standard", retryLimit: 0 });
    },
    SLOW.timeout,
  );

  it(
    "repeating it changes nothing: no queue created or updated, and the same state afterwards",
    async () => {
      const names = Object.keys(JOB_QUEUES).flatMap((name) => [name, `${name}.dead`]);
      expect(names.sort()).toEqual([
        "auth.cleanup",
        "auth.cleanup.dead",
        "email.send",
        "email.send.dead",
        "invitation.send",
        "invitation.send.dead",
      ]);
      const before = await allShapes(names);
      const again = await ensureQueues({ connectionString: clone.url.migration });
      expect(again.created).toEqual([]);
      expect(again.updated).toEqual([]);
      expect(again.unchanged.sort()).toEqual([...names].sort());
      expect(await allShapes(names)).toEqual(before);
    },
    SLOW.timeout,
  );

  it(
    "ops migrate's library function reports the queues too, and a second run finds them unchanged",
    async () => {
      const result = await migrateDatabase({ connectionString: clone.url.migration });
      expect(result.queues.created).toEqual([]);
      expect(result.queues.updated).toEqual([]);
      expect(result.queues.unchanged).toContain("email.send");
    },
    SLOW.timeout,
  );

  it(
    "a queue whose options drifted is brought back and reported as updated; control: the drift was real",
    async () => {
      await migrationBoss.updateQueue("email.send", { retryLimit: 9, expireInSeconds: 600 });
      expect(await shape(migrationBoss, "email.send")).toMatchObject({
        retryLimit: 9,
        expireInSeconds: 600,
      });
      const result = await ensureQueues({ connectionString: clone.url.migration });
      expect(result.updated).toEqual(["email.send"]);
      expect(await shape(migrationBoss, "email.send")).toMatchObject({
        retryLimit: 5,
        expireInSeconds: 120,
      });
    },
    SLOW.timeout,
  );
});

describe("ensureQueues: any registry, creation, and a policy that cannot change", () => {
  const names = Object.keys(TEST_JOB_QUEUES);
  const deadNames = names.map((name) => `${name}.dead`);

  it(
    "creates every queue of the registry and its dead-letter queue once; the second call changes nothing",
    async () => {
      const first = await ensureQueuesFor(TEST_JOB_QUEUES, {
        connectionString: clone.url.migration,
      });
      expect(first.created.sort()).toEqual([...names, ...deadNames].sort());
      expect(first.updated).toEqual([]);
      const before = await allShapes([...names, ...deadNames]);
      for (const name of names) {
        expect(before[name]).toMatchObject({
          policy: TEST_JOB_QUEUES[name as keyof typeof TEST_JOB_QUEUES].policy.queuePolicy,
          deadLetter: `${name}.dead`,
        });
      }
      const second = await ensureQueuesFor(TEST_JOB_QUEUES, {
        connectionString: clone.url.migration,
      });
      expect(second.created).toEqual([]);
      expect(second.updated).toEqual([]);
      expect(second.unchanged.sort()).toEqual([...names, ...deadNames].sort());
      expect(await allShapes([...names, ...deadNames])).toEqual(before);
    },
    SLOW.timeout,
  );

  it(
    "refuses, loudly, a registry whose policy disagrees with an existing queue (pg-boss cannot change a policy)",
    async () => {
      await migrationBoss.createQueue("x.mismatch", { policy: "standard" });
      const registry = defineQueues({
        "x.mismatch": systemQueue({
          payload: systemPayload({ userId: idField }),
          policy: {
            retryLimit: 1,
            retryDelaySeconds: 1,
            retryBackoff: false,
            expireInSeconds: 10,
            concurrency: 1,
            deadLetter: "x.mismatch.dead",
            queuePolicy: "short",
          },
        }),
      });
      await expect(
        ensureQueuesFor(registry, { connectionString: clone.url.migration }),
      ).rejects.toThrow(/exists with the policy "standard" and the registry says "short"/);
      // Control: with the matching policy the same call succeeds.
      await migrationBoss.createQueue("x.match", { policy: "short" });
      const ok = defineQueues({
        "x.match": systemQueue({
          payload: systemPayload({ userId: idField }),
          policy: {
            retryLimit: 2,
            retryDelaySeconds: 1,
            retryBackoff: false,
            expireInSeconds: 30,
            concurrency: 1,
            deadLetter: "x.match.dead",
            queuePolicy: "short",
          },
        }),
      });
      await expect(
        ensureQueuesFor(ok, { connectionString: clone.url.migration }),
      ).resolves.toBeDefined();
    },
    SLOW.timeout,
  );
});

describe("what the RUNTIME role can and cannot do with the queues (note N156)", () => {
  it(
    "it can send to a queue that ensureQueues made, and to nothing else: an unknown queue is refused by pg-boss",
    async () => {
      const id = await runtimeBoss.send("test.tenant-plain", { n: 1 });
      expect(id).toEqual(expect.any(String));
      await expect(runtimeBoss.send("nobody.made.this", { n: 1 })).rejects.toThrow(
        /does not exist/,
      );
    },
    SLOW.timeout,
  );

  it(
    "it cannot create a partitioned queue (42501 on the schema) and cannot run DDL in the pgboss schema",
    async () => {
      await expect(
        runtimeBoss.createQueue("rt.partitioned", { partition: true }),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await runtimeBoss.getQueue("rt.partitioned")).toBeNull(); // and nothing was left behind
      const runtime = await clone.connect("runtime");
      try {
        await expect(runtime.query("CREATE TABLE pgboss.rt_table (id int)")).rejects.toMatchObject({
          code: "42501",
        });
      } finally {
        await runtime.end();
      }
      // Control: the migration role is allowed the same statement, in a table it removes at once.
      await owner.query("CREATE TABLE pgboss.rt_table (id int)");
      await owner.query("DROP TABLE pgboss.rt_table");
    },
    SLOW.timeout,
  );

  it(
    "STATED LIMIT: it CAN still create and delete a STANDARD queue, because it holds INSERT and DELETE on pgboss.queue; revoking them breaks the scheduler's start (hardening landing row)",
    async () => {
      await runtimeBoss.createQueue("rt.standard");
      expect(await runtimeBoss.getQueue("rt.standard")).not.toBeNull();
      await runtimeBoss.deleteQueue("rt.standard");
      expect(await runtimeBoss.getQueue("rt.standard")).toBeNull();
    },
    SLOW.timeout,
  );

  it(
    "it can also change a standard queue's settings and register and remove a schedule (what a worker that registered schedules at start() would need, note N171 option B)",
    async () => {
      await runtimeBoss.createQueue("rt.scheduled");
      try {
        await runtimeBoss.updateQueue("rt.scheduled", { retryLimit: 3 });
        expect((await runtimeBoss.getQueue("rt.scheduled"))?.retryLimit).toBe(3);
        await runtimeBoss.schedule("rt.scheduled", "* * * * *", { n: 1 });
        const count = () =>
          owner
            .query("SELECT count(*)::int AS n FROM pgboss.schedule WHERE name = 'rt.scheduled'")
            .then((result) => result.rows[0].n as number);
        expect(await count()).toBe(1);
        await runtimeBoss.unschedule("rt.scheduled");
        expect(await count()).toBe(0);
      } finally {
        await runtimeBoss.deleteQueue("rt.scheduled");
      }
      expect(await runtimeBoss.getQueue("rt.scheduled")).toBeNull();
    },
    SLOW.timeout,
  );
});
