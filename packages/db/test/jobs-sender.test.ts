import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDatabase, withUnscoped, type Database } from "../src/index.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// The sender inside a Database (jobs-and-email step, sub-step 3; notes N142 (a) and N152): a started pg-boss instance
// with supervision, the scheduler, migration and schema creation all off, a pool of one connection, the RUNTIME role,
// started by the first enqueue, closed by `database.close()`, and its errors go to the required `onError`. This file has
// a clone of its own and no other pg-boss connection, so the connections named "pgboss" in the server's activity view
// are the sender's and nobody else's.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
}, SLOW.timeout);

afterAll(async () => {
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

interface Sender {
  pid: number;
  user: string;
  state: string | null;
}
/** The sessions of the sender on this clone: pg-boss names its connections "pgboss". */
const senderSessions = async (): Promise<Sender[]> =>
  (
    await owner.query<Sender>(
      `SELECT pid, usename AS user, state FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'pgboss'`,
    )
  ).rows;
const waitFor = async (check: () => Promise<boolean> | boolean, what: string, ms = 10_000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
};

function open(onError: (error: Error) => void = () => undefined) {
  const give = clones.reserve(4, "a database of 3 connections and a sender");
  const database = createDatabase({ connectionString: clone.url.runtime, max: 3, onError });
  return {
    database,
    async close() {
      await database.close();
      give();
    },
  };
}
const enqueueEmail = (database: Database) =>
  withUnscoped(database, (scope) =>
    scope.jobs.enqueue("email.send", { userId: randomUUID(), template: "test-email" }),
  );

describe("the sender is started by the first enqueue, runs as the runtime role with one connection, and is closed by database.close()", () => {
  it(
    "opens no pg-boss connection until a job is enqueued, then exactly one, as the runtime role",
    async () => {
      const app = open();
      try {
        // A process that only reads never opens the sender.
        await withUnscoped(app.database, (scope) => scope.users.findByEmail("nobody@example.test"));
        expect(await senderSessions()).toEqual([]);
        await enqueueEmail(app.database);
        await enqueueEmail(app.database);
        await enqueueEmail(app.database);
        const sessions = await senderSessions();
        expect(sessions).toHaveLength(1);
        expect(sessions[0]!.user).toBe("saas_runtime");
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "database.close() releases the sender's connection, a second close is harmless, and an enqueue after the close is refused",
    async () => {
      const app = open();
      await enqueueEmail(app.database);
      expect(await senderSessions()).toHaveLength(1);
      await app.database.close();
      await waitFor(
        async () => (await senderSessions()).length === 0,
        "the sender's connection to close",
      );
      await expect(app.database.close()).resolves.toBeUndefined();
      await expect(enqueueEmail(app.database)).rejects.toThrow();
      expect(await senderSessions()).toEqual([]);
      await app.close();
    },
    SLOW.timeout,
  );

  it(
    "control: a Database that is NOT closed keeps its sender's connection (so the check above can fail)",
    async () => {
      const app = open();
      try {
        await enqueueEmail(app.database);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(await senderSessions()).toHaveLength(1);
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "closing a Database whose sender never started is harmless and opens nothing",
    async () => {
      const app = open();
      await app.close();
      expect(await senderSessions()).toEqual([]);
    },
    SLOW.timeout,
  );

  it(
    "the sender does not supervise, schedule or register itself: no instance row and no maintenance session",
    async () => {
      // The template's own start (the migrate command) may have left a row: compare before and after.
      const count = async (table: string) =>
        (await owner.query(`SELECT count(*)::int AS n FROM pgboss.${table}`)).rows[0]!.n as number;
      const instancesBefore = await count("instance");
      // Since auth stop 6 the template holds one schedule (auth.cleanup, written by ops migrate): compare before and after too. Whether
      // the sender RUNS the scheduler is shown by auth-cleanup-schedule.test.ts (no scheduler queue appears).
      const schedulesBefore = await count("schedule");
      expect(schedulesBefore).toBe(1);
      const app = open();
      try {
        await enqueueEmail(app.database);
        expect(await count("instance")).toBe(instancesBefore);
        expect(await count("schedule")).toBe(schedulesBefore);
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );
});

describe("the sender's errors reach the required onError, and the next enqueue works again", () => {
  it(
    "a terminated sender connection is reported to onError, and a later enqueue on the same Database succeeds",
    async () => {
      const seen: Error[] = [];
      const app = open((error) => seen.push(error));
      try {
        await enqueueEmail(app.database);
        const [session] = await senderSessions();
        // Only the admin may end another role's session; the harness's own checks use it the same way.
        const admin = await clone.connect("admin");
        try {
          await admin.query("SELECT pg_terminate_backend($1)", [session!.pid]);
        } finally {
          await admin.end();
        }
        await waitFor(() => seen.length > 0, "the sender's error to reach onError");
        expect(seen[0]).toBeInstanceOf(Error);
        // The pool opens a new connection for the next call.
        const again = await enqueueEmail(app.database);
        expect(again.status).toBe("queued");
      } finally {
        await app.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "an enqueue that cannot start the sender (the queue schema is missing) rejects with the error, and the Database stays usable",
    async () => {
      // Another clone, whose pgboss schema is dropped by its owner: start() must refuse (migrate and createSchema are off).
      const broken = await clones.create();
      const brokenOwner = await broken.connect("migration");
      await brokenOwner.query("DROP SCHEMA pgboss CASCADE");
      const give = clones.reserve(4, "a database over a broken clone");
      const database = createDatabase({
        connectionString: broken.url.runtime,
        max: 3,
        onError: () => undefined,
      });
      try {
        await expect(enqueueEmail(database)).rejects.toThrow();
        // A failed start is not remembered: it is tried again, and fails again for the same reason, not for a stale one.
        await expect(enqueueEmail(database)).rejects.toThrow();
        // Reads that need no queue still work.
        await expect(
          withUnscoped(database, (scope) => scope.users.findByEmail("nobody@example.test")),
        ).resolves.toBeNull();
      } finally {
        await database.close();
        give();
        await brokenOwner.end();
      }
    },
    SLOW.timeout,
  );
});
