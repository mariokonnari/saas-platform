import { randomBytes, randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  withUnscoped,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { ensureQueuesFor } from "../src/jobs/queues.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { TEST_JOB_QUEUES, testScopes } from "./support/job-registry.js";
import { openDatabase, twoOrganizations } from "./support/seed.js";
import { AUDIT } from "./support/audit.js";
import { project as projectOf } from "./support/projects.js";

// Atomic enqueue through the scopes (jobs-and-email step, sub-step 3; ADR 0005 rule 1, design A, notes N143 and N152),
// through the PUBLIC API and as the RUNTIME role. `scope.jobs.enqueue` runs on the scope's own transaction, so a job and
// the business write commit or roll back together, and the transaction is never handed out. The tenant path uses the
// registry that exists only in tests (`TEST_JOB_QUEUES`, bound by `testScopes`), because the real registry has one
// system queue and no tenant queue (decision D2). Every check that a job is absent has a control that a job IS present.
// Sentinels are generated at run time (CLAUDE.md rule 15).

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
const sentinel = (label: string) => `${label}-${randomBytes(12).toString("hex")}`;

let clone: CloneDatabase;
let owner: pg.Client; // the migration role: seeding, and reading the queue back without the layer
let controlBoss: PgBoss; // a separate sender on its own connection: the control, and the way to drain a queue
let giveBoss: () => void;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let world: Awaited<ReturnType<typeof twoOrganizations>>;
let asAdminOfA: VerifiedContext;
let asOwnerOfB: VerifiedContext;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  await ensureQueuesFor(TEST_JOB_QUEUES, { connectionString: clone.url.migration });
  giveBoss = clones.reserve(1, "the control sender");
  controlBoss = new PgBoss({
    connectionString: clone.url.runtime,
    max: 1,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  controlBoss.on("error", () => undefined); // the control is stopped at the end; its errors are not the subject
  await controlBoss.start();
  app = openDatabase(clones, clone, 4);
  database = app.database;
  world = await twoOrganizations(owner);
  asAdminOfA = (await verifyMembership(
    database,
    world.a.members.admin.id,
    world.a.organization.id,
  ))!;
  asOwnerOfB = (await verifyMembership(
    database,
    world.b.members.owner.id,
    world.b.organization.id,
  ))!;
}, SLOW.timeout);

afterAll(async () => {
  await app?.close();
  await controlBoss?.stop({ graceful: false, close: true });
  giveBoss?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

interface JobRow {
  id: string;
  state: string;
  data: Record<string, unknown>;
  singleton_key: string | null;
}
const jobs = async (queue: string): Promise<JobRow[]> =>
  (
    await owner.query<JobRow>(
      "SELECT id, state, data, singleton_key FROM pgboss.job WHERE name = $1 ORDER BY created_on",
      [queue],
    )
  ).rows;
const jobsForProject = async (queue: string, projectId: string) =>
  (await jobs(queue)).filter((job) => job.data["projectId"] === projectId);
const projectNamed = async (name: string) =>
  (await owner.query("SELECT id FROM projects WHERE name = $1", [name])).rows;
const uniqueName = (label: string) => `${label}-${randomBytes(6).toString("hex")}`;
/** The messages of an error and of its causes, joined: Drizzle wraps the driver's error. */
const chain = (error: unknown): string => {
  const parts: string[] = [];
  for (let e = error as { message?: string; cause?: unknown } | undefined; e;) {
    parts.push(String(e.message));
    e = e.cause as typeof e;
  }
  return parts.join(" <- ");
};
const rejection = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    return chain(error);
  }
  throw new Error("expected the call to be rejected, and it resolved");
};

describe("atomic enqueue: a job and the business write commit or roll back together (ADR 0005 rule 1)", () => {
  it(
    "a commit keeps exactly one job and the project, and the job carries the envelope, the organization of the context and the ids",
    async () => {
      const name = uniqueName("commit");
      const result = await testScopes.withOrganization(database, asAdminOfA, async (scope) => {
        const project = projectOf(await scope.projects.create({ name }, AUDIT));
        const queued = await scope.jobs.enqueue("test.tenant-touch", { projectId: project.id });
        return { project, queued };
      });
      expect(result.queued.status).toBe("queued");
      const rows = await jobsForProject("test.tenant-touch", result.project.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.state).toBe("created");
      const queued = result.queued as Extract<typeof result.queued, { status: "queued" }>;
      expect(rows[0]!.id).toBe(queued.jobId);
      expect(rows[0]!.data).toEqual({
        v: 1,
        correlationId: queued.correlationId,
        organizationId: world.a.organization.id,
        projectId: result.project.id,
      });
      expect(await projectNamed(name)).toHaveLength(1);
    },
    SLOW.timeout,
  );

  it(
    "a rollback removes the job and the project",
    async () => {
      const name = uniqueName("rollback");
      let projectId = "";
      await expect(
        testScopes.withOrganization(database, asAdminOfA, async (scope) => {
          const project = projectOf(await scope.projects.create({ name }, AUDIT));
          projectId = project.id;
          await scope.jobs.enqueue("test.tenant-touch", { projectId });
          throw new Error("the request failed after the enqueue");
        }),
      ).rejects.toThrow("the request failed after the enqueue");
      expect(projectId).not.toBe("");
      expect(await jobsForProject("test.tenant-touch", projectId)).toEqual([]);
      expect(await projectNamed(name)).toEqual([]);
    },
    SLOW.timeout,
  );

  it(
    "control: a send WITHOUT the scope's executor (its own connection) survives the same rollback",
    async () => {
      const projectId = randomUUID();
      await expect(
        testScopes.withOrganization(database, asAdminOfA, async () => {
          await controlBoss.send("test.tenant-plain", {
            v: 1,
            correlationId: randomUUID(),
            organizationId: world.a.organization.id,
            projectId,
          });
          throw new Error("the request failed after the send");
        }),
      ).rejects.toThrow("the request failed after the send");
      // The check that finds no job in the rollback test above finds this one.
      expect(await jobsForProject("test.tenant-plain", projectId)).toHaveLength(1);
    },
    SLOW.timeout,
  );

  it(
    "ten transactions at once: the five that commit have one job each, with the ids they returned, and the five that roll back have none",
    async () => {
      const ids = Array.from({ length: 10 }, () => randomUUID());
      const outcomes = await Promise.allSettled(
        ids.map((projectId, index) =>
          testScopes.withOrganization(database, asAdminOfA, async (scope) => {
            const queued = await scope.jobs.enqueue("test.tenant-plain", { projectId });
            if (index % 2 === 1) throw new Error("rolled back on purpose");
            return queued;
          }),
        ),
      );
      for (const [index, projectId] of ids.entries()) {
        const rows = await jobsForProject("test.tenant-plain", projectId);
        const outcome = outcomes[index]!;
        if (index % 2 === 0) {
          expect(outcome.status, `transaction ${index}`).toBe("fulfilled");
          const queued = (outcome as PromiseFulfilledResult<{ status: string; jobId?: string }>)
            .value;
          expect(rows.map((row) => row.id)).toEqual([queued.jobId]);
        } else {
          expect(outcome.status, `transaction ${index}`).toBe("rejected");
          expect(rows, `transaction ${index}`).toEqual([]);
        }
      }
    },
    SLOW.timeout,
  );

  it(
    "the unscoped scope: a system job commits with its transaction and rolls back with it",
    async () => {
      const kept = randomUUID();
      const dropped = randomUUID();
      await testScopes.withUnscoped(database, (scope) =>
        scope.jobs.enqueue("test.system-touch", { userId: kept }),
      );
      await expect(
        testScopes.withUnscoped(database, async (scope) => {
          await scope.jobs.enqueue("test.system-touch", { userId: dropped });
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
      const userIds = (await jobs("test.system-touch")).map((job) => job.data["userId"]);
      expect(userIds).toContain(kept);
      expect(userIds).not.toContain(dropped);
    },
    SLOW.timeout,
  );

  it(
    "the real registry through the public API: email.send from withUnscoped commits one job with the envelope and the ids",
    async () => {
      const userId = randomUUID();
      const result = await withUnscoped(database, (scope) =>
        scope.jobs.enqueue("email.send", { userId, template: "test-email" }),
      );
      expect(result.status).toBe("queued");
      const rows = (await jobs("email.send")).filter((job) => job.data["userId"] === userId);
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0]!.data).sort()).toEqual(
        ["correlationId", "template", "userId", "v"].sort(),
      );
    },
    SLOW.timeout,
  );
});

describe("a failed statement aborts the transaction, and a swallowed error cannot leave a job behind (the owner's test, note N143)", () => {
  // The statement that fails. Until stop 2 of the projects step it was a duplicate project name (23505); since then that
  // statement runs in a SAVEPOINT and is answered as project_name_taken, so it no longer aborts the transaction (the
  // owner's decision at that stop; scoped-layer.test.ts proves the transaction stays usable). The failing statement is now
  // the audit event of a second create, which the repository writes AFTER its savepoint: a CHECK forced on this clone
  // refuses the events of one correlation id (the technique of audit-writer.test.ts), 23514, outside any savepoint.
  const forcedFailure = randomUUID();
  beforeAll(async () => {
    await owner.query(
      `ALTER TABLE audit.audit_logs ADD CONSTRAINT forced_audit_failure CHECK (correlation_id IS DISTINCT FROM '${forcedFailure}')`,
    );
  }, SLOW.timeout);

  /** enqueue, then a statement that fails (a forced audit failure) and whose error is swallowed, then a second enqueue. */
  const swallowThenEnqueue = async (name: string, firstProject: string, secondProject: string) => {
    let laterEnqueue = "";
    const outcome = await testScopes.withOrganization(database, asAdminOfA, async (scope) => {
      const kept = projectOf(await scope.projects.create({ name }, AUDIT));
      await scope.jobs.enqueue("test.tenant-touch", { projectId: firstProject });
      try {
        // The second project's INSERT succeeds in its savepoint; its event is then refused: 23514, the transaction aborted.
        await scope.projects.create({ name: `${name}-second` }, { correlationId: forcedFailure });
      } catch {
        /* swallowed on purpose: this is the case under test */
      }
      laterEnqueue = await rejection(
        scope.jobs.enqueue("test.tenant-touch", { projectId: secondProject }),
      );
      return kept.id;
    });
    return { outcome, laterEnqueue };
  };

  it(
    "after a failed statement inside the callback, a later enqueue in the same callback also fails",
    async () => {
      const { laterEnqueue } = await swallowThenEnqueue(
        uniqueName("swallow"),
        randomUUID(),
        randomUUID(),
      );
      // Since orgs-and-invites stop 4a the database part of enqueue is wrapped: the failure leaves as the neutral DataError with the
      // SQLSTATE of "current transaction is aborted" (25P02), and no message of the driver (which can quote the payload).
      expect(laterEnqueue).toBe("jobs.enqueue failed (25P02)");
    },
    SLOW.timeout,
  );

  it(
    "DOCUMENTED LIMIT: when the callback returns normally after swallowing the error, COMMIT acts as ROLLBACK, raises no error, and saves nothing (hardening landing row)",
    async () => {
      const name = uniqueName("silent");
      const first = randomUUID();
      const second = randomUUID();
      // Nothing is thrown to the caller: withOrganization RESOLVES with the id of a project that was never saved.
      const { outcome } = await swallowThenEnqueue(name, first, second);
      expect(typeof outcome).toBe("string");
      expect(await projectNamed(name), "the project the call returned").toEqual([]);
      expect(
        await jobsForProject("test.tenant-touch", first),
        "the job enqueued before the failure",
      ).toEqual([]);
      expect(await jobsForProject("test.tenant-touch", second)).toEqual([]);
    },
    SLOW.timeout,
  );

  it(
    "control: the same callback without the failing statement commits the project and the job",
    async () => {
      const name = uniqueName("clean");
      const projectId = randomUUID();
      await testScopes.withOrganization(database, asAdminOfA, async (scope) => {
        await scope.projects.create({ name }, AUDIT);
        await scope.jobs.enqueue("test.tenant-touch", { projectId });
      });
      expect(await projectNamed(name)).toHaveLength(1);
      expect(await jobsForProject("test.tenant-touch", projectId)).toHaveLength(1);
    },
    SLOW.timeout,
  );
});

describe("tenant and system queues stay on their own scope (ADR 0005 rule 8)", () => {
  it(
    "the organization scope refuses a system queue, and the unscoped scope refuses a tenant queue, each with nothing enqueued",
    async () => {
      const userId = randomUUID();
      const projectId = randomUUID();
      const system = await rejection(
        testScopes.withOrganization(database, asAdminOfA, (scope) =>
          // @ts-expect-error a system queue is not a tenant queue: a type error as well as a run-time refusal
          scope.jobs.enqueue("test.system-touch", { userId }),
        ),
      );
      expect(system).toContain(
        "is a system queue and cannot be enqueued from the organization scope",
      );
      const tenant = await rejection(
        testScopes.withUnscoped(database, (scope) =>
          // @ts-expect-error a tenant queue is not a system queue
          scope.jobs.enqueue("test.tenant-touch", { projectId }),
        ),
      );
      expect(tenant).toContain("is a tenant queue and cannot be enqueued from the unscoped scope");
      expect(
        (await jobs("test.system-touch")).filter((job) => job.data["userId"] === userId),
      ).toEqual([]);
      expect(await jobsForProject("test.tenant-touch", projectId)).toEqual([]);
    },
    SLOW.timeout,
  );

  it(
    "the real registry has no tenant queue: email.send is refused from the organization scope, and an unknown queue is refused everywhere",
    async () => {
      const userId = randomUUID();
      const system = await rejection(
        withOrganization(database, asAdminOfA, (scope) =>
          // @ts-expect-error the real registry has no tenant queue, so TenantQueue is never
          scope.jobs.enqueue("email.send", { userId, template: "test-email" }),
        ),
      );
      expect(system).toContain("cannot be enqueued from the organization scope");
      const unknown = await rejection(
        withUnscoped(database, (scope) =>
          // @ts-expect-error not a queue of the registry
          scope.jobs.enqueue("nope.nothing", {}),
        ),
      );
      expect(unknown).toContain('unknown queue "nope.nothing"');
      expect((await jobs("email.send")).filter((job) => job.data["userId"] === userId)).toEqual([]);
    },
    SLOW.timeout,
  );

  it(
    "the organization comes from the verified context: each organization's job carries its own, and a caller cannot name one (not another's, not its own)",
    async () => {
      const projectA = randomUUID();
      const projectB = randomUUID();
      await testScopes.withOrganization(database, asAdminOfA, (scope) =>
        scope.jobs.enqueue("test.tenant-plain", { projectId: projectA }),
      );
      await testScopes.withOrganization(database, asOwnerOfB, (scope) =>
        scope.jobs.enqueue("test.tenant-plain", { projectId: projectB }),
      );
      expect((await jobsForProject("test.tenant-plain", projectA))[0]!.data["organizationId"]).toBe(
        world.a.organization.id,
      );
      expect((await jobsForProject("test.tenant-plain", projectB))[0]!.data["organizationId"]).toBe(
        world.b.organization.id,
      );

      const smuggled = randomUUID();
      for (const organizationId of [world.b.organization.id, world.a.organization.id]) {
        const message = await rejection(
          testScopes.withOrganization(database, asAdminOfA, (scope) =>
            // @ts-expect-error organizationId is not part of the input: the context supplies it
            scope.jobs.enqueue("test.tenant-plain", { projectId: smuggled, organizationId }),
          ),
        );
        expect(message).toContain('the field "organizationId" is filled in by the job layer');
      }
      expect(await jobsForProject("test.tenant-plain", smuggled)).toEqual([]);
    },
    SLOW.timeout,
  );

  it(
    "both scopes have a jobs property, and nothing else new: the keys of the scopes",
    async () => {
      const organizationKeys = await withOrganization(database, asAdminOfA, async (scope) =>
        Object.keys(scope).sort(),
      );
      const unscopedKeys = await withUnscoped(database, async (scope) => Object.keys(scope).sort());
      expect(organizationKeys).toEqual([
        "audit",
        "demoInbox",
        "invitations",
        "jobs",
        "memberships",
        "organization",
        "projects",
      ]);
      // The system queue is on the unscoped scope beside its global-table repositories (the mapping is in scoped-layer.test.ts).
      expect(unscopedKeys).toEqual([
        "authTokens",
        "credentials",
        "jobs",
        "rateLimits",
        "sessions",
        "users",
      ]);
    },
    SLOW.timeout,
  );
});

describe("payload hygiene at enqueue (ADR 0005 rule 3): ids only, strict, nothing personal, never a context", () => {
  const valid = () => ({ userId: randomUUID(), template: "test-email" as const });
  const emailJobCount = async () => (await jobs("email.send")).length;

  it.each(["email", "token", "password", "body", "name", "link", "url", "address"])(
    "rejects a payload with a field named %s, does not echo its value, and enqueues nothing",
    async (field) => {
      const secret = sentinel("secret");
      const before = await emailJobCount();
      const message = await rejection(
        withUnscoped(database, (scope) =>
          scope.jobs.enqueue("email.send", { ...valid(), [field]: secret } as never),
        ),
      );
      expect(message).toContain("the payload is not valid");
      expect(message).not.toContain(secret);
      expect(await emailJobCount()).toBe(before);
    },
    SLOW.timeout,
  );

  it(
    "rejects an issued VerifiedContext put in the payload, with a message that says so, and a context-shaped copy as well",
    async () => {
      const before = await emailJobCount();
      const issued = await rejection(
        withUnscoped(database, (scope) =>
          scope.jobs.enqueue("email.send", { ...valid(), context: asAdminOfA } as never),
        ),
      );
      expect(issued).toContain("a VerifiedContext was put in the payload");
      const asUserId = await rejection(
        withUnscoped(database, (scope) =>
          scope.jobs.enqueue("email.send", { userId: asAdminOfA, template: "test-email" } as never),
        ),
      );
      expect(asUserId).toContain("a VerifiedContext was put in the payload");
      const copy = await rejection(
        withUnscoped(database, (scope) =>
          scope.jobs.enqueue("email.send", {
            ...valid(),
            context: { ...asAdminOfA },
          } as never),
        ),
      );
      expect(copy).toContain("the payload is not valid");
      expect(await emailJobCount()).toBe(before);
    },
    SLOW.timeout,
  );

  it.each([
    ["a user id that is not a uuid", () => ({ userId: "alice", template: "test-email" })],
    ["an unknown template", () => ({ userId: randomUUID(), template: "welcome" })],
    [
      "an object where the user id belongs",
      () => ({ userId: { role: "owner" }, template: "test-email" }),
    ],
    ["a missing template", () => ({ userId: randomUUID() })],
    ["the version given by the caller", () => ({ ...valid(), v: 2 })],
    [
      "the correlation id given inside the payload",
      () => ({ ...valid(), correlationId: randomUUID() }),
    ],
    ["an array", () => [valid()]],
    ["a string", () => "alice@example.test"],
    ["null", () => null],
  ])(
    "rejects %s and enqueues nothing",
    async (_label, payload) => {
      const before = await emailJobCount();
      await rejection(
        withUnscoped(database, (scope) => scope.jobs.enqueue("email.send", payload() as never)),
      );
      expect(await emailJobCount()).toBe(before);
    },
    SLOW.timeout,
  );

  it(
    "returns the job id and the correlation id; a given correlation id is kept, a malformed one is refused",
    async () => {
      const queued = await withUnscoped(database, (scope) =>
        scope.jobs.enqueue("email.send", valid()),
      );
      expect(queued).toEqual({
        status: "queued",
        jobId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      });
      const correlationId = randomUUID();
      const kept = await withUnscoped(database, (scope) =>
        scope.jobs.enqueue("email.send", valid(), { correlationId }),
      );
      expect(kept).toMatchObject({ status: "queued", correlationId });
      const stored = (await jobs("email.send")).find(
        (job) => job.id === (kept as { jobId: string }).jobId,
      )!;
      expect(stored.data["correlationId"]).toBe(correlationId);
      const message = await rejection(
        withUnscoped(database, (scope) =>
          scope.jobs.enqueue("email.send", valid(), { correlationId: "not-a-uuid" }),
        ),
      );
      expect(message).toContain("the correlation id must be a uuid");
    },
    SLOW.timeout,
  );
});

describe("dedupe at enqueue is best-effort (note N142 (b)): policy short plus a key", () => {
  it(
    "enqueues with no dedupe key are never dropped on a short queue (found in sub-step 3: pg-boss keeps ONE queued job per key, and no key is one more group)",
    async () => {
      const results = [];
      for (let index = 0; index < 3; index += 1) {
        results.push(
          await withUnscoped(database, (scope) =>
            scope.jobs.enqueue("email.send", { userId: randomUUID(), template: "test-email" }),
          ),
        );
      }
      expect(results.map((result) => result.status)).toEqual(["queued", "queued", "queued"]);
      expect(new Set(results.map((r) => (r as { jobId: string }).jobId)).size).toBe(3);
    },
    SLOW.timeout,
  );

  it(
    "control: pg-boss itself drops the second keyless send on a short queue, which is what the layer's default key prevents",
    async () => {
      const payload = (userId: string) => ({
        v: 1,
        correlationId: randomUUID(),
        userId,
        template: "test-email",
      });
      await controlBoss.send("email.send", payload(randomUUID()));
      expect(await controlBoss.send("email.send", payload(randomUUID()))).toBeNull();
    },
    SLOW.timeout,
  );

  it(
    "a second enqueue with the same key while the first is queued is deduplicated; another key, and another transaction's key, are not",
    async () => {
      const key = sentinel("dedupe");
      const projectId = randomUUID();
      const first = await testScopes.withOrganization(database, asAdminOfA, (scope) =>
        scope.jobs.enqueue("test.tenant-touch", { projectId }, { dedupeKey: key }),
      );
      const second = await testScopes.withOrganization(database, asAdminOfA, (scope) =>
        scope.jobs.enqueue("test.tenant-touch", { projectId }, { dedupeKey: key }),
      );
      const other = await testScopes.withOrganization(database, asAdminOfA, (scope) =>
        scope.jobs.enqueue("test.tenant-touch", { projectId }, { dedupeKey: sentinel("other") }),
      );
      expect(first.status).toBe("queued");
      expect(second).toEqual({ status: "deduplicated" });
      expect(other.status).toBe("queued");
      expect(
        (await jobsForProject("test.tenant-touch", projectId)).map((j) => j.singleton_key),
      ).toContain(key);
      expect(
        (await jobsForProject("test.tenant-touch", projectId)).filter(
          (j) => j.singleton_key === key,
        ),
      ).toHaveLength(1);
    },
    SLOW.timeout,
  );

  it(
    "two enqueues with the same key inside one transaction: the second is deduplicated",
    async () => {
      const key = sentinel("same-transaction");
      const projectId = randomUUID();
      const [a, b] = await testScopes.withOrganization(database, asAdminOfA, async (scope) => [
        await scope.jobs.enqueue("test.tenant-touch", { projectId }, { dedupeKey: key }),
        await scope.jobs.enqueue("test.tenant-touch", { projectId }, { dedupeKey: key }),
      ]);
      expect(a!.status).toBe("queued");
      expect(b).toEqual({ status: "deduplicated" });
    },
    SLOW.timeout,
  );

  it(
    "the limits, stated: once the first job has been completed the same key queues again, and on a standard queue a key does nothing",
    async () => {
      const key = sentinel("after-completion");
      const projectId = randomUUID();
      const enqueueOnce = () =>
        testScopes.withOrganization(database, asAdminOfA, (scope) =>
          scope.jobs.enqueue("test.tenant-touch", { projectId }, { dedupeKey: key }),
        );
      const first = (await enqueueOnce()) as { jobId: string };
      const fetched = await controlBoss.fetch("test.tenant-touch", { batchSize: 50 });
      const mine = fetched.find((job) => job.id === first.jobId);
      expect(mine, "the first job was fetched").toBeDefined();
      for (const job of fetched) await controlBoss.complete("test.tenant-touch", job.id);
      expect((await enqueueOnce()).status, "after completion the key is accepted again").toBe(
        "queued",
      );

      const plainKey = sentinel("plain");
      const plain = () =>
        testScopes.withOrganization(database, asAdminOfA, (scope) =>
          scope.jobs.enqueue("test.tenant-plain", { projectId }, { dedupeKey: plainKey }),
        );
      expect((await plain()).status).toBe("queued");
      expect((await plain()).status, "a standard queue ignores the key").toBe("queued");
    },
    SLOW.timeout,
  );
});
