import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { fromDrizzle, getConstructionPlans, PgBoss } from "pg-boss";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createJobs, enqueue, installJobsSchema } from "../src/index.js";
import {
  openConnections,
  trackThrowawayDatabases,
  type ThrowawayDatabase,
  type ThrowawayRole,
} from "./support/database.js";
import { createFaultyPool } from "./support/faulty-pool.js";

// THROWAWAY (runnable spike, step c, sub-step D). The results that decide the pg-boss and Drizzle
// assumptions, apart from the permanent regression test in enqueue-transaction.test.ts:
//   (d) schedule() and unschedule() take part in the transaction (checklist S3, issue #945)
//   (e) a worker on the runtime path, with a restricted role and migrating off, can fetch and complete
//   17c a restricted role without schema-changing rights: what works and what is refused (checklist S2)
//   #6241 a pooled client leaks when BEGIN fails (Drizzle), and a way around it
// Real PostgreSQL, throwaway databases and a throwaway role (the real roles come in step c2), fake
// credentials, no sleeps: fetch() and complete() are called directly, never polled on a timer.

const SLOW = { timeout: 180_000 };

const databases = trackThrowawayDatabases();
afterAll(() => databases.finish(), 120_000);
// Closes every pool and pg-boss instance a test opened, even when the test failed half way.
afterEach(() => closeAll());

interface Failure {
  code: string | undefined;
  message: string;
}

/** Runs something that should be refused and returns why. Fails if it succeeded. */
async function refused(run: () => PromiseLike<unknown>): Promise<Failure> {
  try {
    await run();
  } catch (error) {
    let current = error as { cause?: unknown; code?: string; message?: string };
    while (current?.cause) current = current.cause as typeof current;
    return { code: current?.code, message: String(current?.message) };
  }
  throw new Error("This was expected to be refused, and it succeeded.");
}

/** pg-boss instances and pools made by a test, all closed by `closeAll`. */
const opened: Array<{ stop(): Promise<void> }> = [];
async function closeAll() {
  await Promise.all(opened.splice(0).map((item) => item.stop()));
}

function bossFor(url: string, options: { supervise?: boolean; schedule?: boolean } = {}): PgBoss {
  const boss = createJobs({
    connectionString: url,
    max: 2,
    supervise: options.supervise ?? false,
    schedule: options.schedule ?? false,
    onError: () => undefined, // refusals are asserted through start() and the calls, not through events
  });
  opened.push({ stop: () => boss.stop({ graceful: false, close: true }).catch(() => undefined) });
  return boss;
}

function poolFor(url: string, max = 4): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max });
  opened.push({ stop: () => pool.end() });
  return pool;
}

async function withAdmin<T>(database: ThrowawayDatabase, run: (admin: pg.Client) => Promise<T>) {
  const admin = await database.connect();
  try {
    return await run(admin);
  } finally {
    await admin.end();
  }
}

/** A database with pg-boss's schema installed by the admin and one queue, made by an admin pg-boss. */
async function databaseWithJobs(queue: string): Promise<ThrowawayDatabase> {
  const database = await databases.create();
  await installJobsSchema({ connectionString: database.url });
  const adminBoss = bossFor(database.url);
  await adminBoss.start();
  await adminBoss.createQueue(queue);
  await adminBoss.stop({ graceful: false, close: true });
  return database;
}

const DML = "SELECT, INSERT, UPDATE, DELETE";

describe(
  "(d) schedule() and unschedule() take part in the Drizzle transaction (S3, issue #945)",
  SLOW,
  () => {
    async function setup() {
      const database = await databaseWithJobs("scheduled");
      const boss = bossFor(database.url);
      await boss.start();
      const pool = poolFor(database.url);
      const db = drizzle({ client: pool });
      const schedules = (admin: pg.Client) =>
        admin
          .query("SELECT count(*)::int AS n FROM pgboss.schedule WHERE name = 'scheduled'")
          .then((result) => result.rows[0].n as number);
      return { database, boss, db, schedules };
    }

    it("a schedule created in a transaction that rolls back does not exist, and one that commits exists once", async () => {
      const { database, boss, db, schedules } = await setup();
      await db
        .transaction(async (tx) => {
          await boss.schedule("scheduled", "* * * * *", { n: 1 }, { db: fromDrizzle(tx, sql) });
          tx.rollback();
        })
        .catch(() => undefined);
      expect(await withAdmin(database, schedules)).toBe(0);

      await db.transaction(async (tx) => {
        await boss.schedule("scheduled", "* * * * *", { n: 1 }, { db: fromDrizzle(tx, sql) });
      });
      expect(await withAdmin(database, schedules)).toBe(1);
      await closeAll();
    });

    it("the transaction's connection is not stored in the schedule's options (the second half of #945)", async () => {
      const { database, boss, db } = await setup();
      await db.transaction(async (tx) => {
        await boss.schedule("scheduled", "* * * * *", { n: 1 }, { db: fromDrizzle(tx, sql) });
      });
      const stored = await withAdmin(database, (admin) =>
        admin.query("SELECT options FROM pgboss.schedule WHERE name = 'scheduled'"),
      );
      expect(JSON.stringify(stored.rows[0].options ?? {})).not.toContain('"db"');
      await closeAll();
    });

    it("unschedule() in a transaction that rolls back leaves the schedule, and one that commits removes it", async () => {
      const { database, boss, db, schedules } = await setup();
      await boss.schedule("scheduled", "* * * * *", { n: 1 });
      expect(await withAdmin(database, schedules)).toBe(1);
      await db
        .transaction(async (tx) => {
          await boss.unschedule("scheduled", undefined, { db: fromDrizzle(tx, sql) });
          tx.rollback();
        })
        .catch(() => undefined);
      expect(await withAdmin(database, schedules)).toBe(1);

      await db.transaction(async (tx) => {
        await boss.unschedule("scheduled", undefined, { db: fromDrizzle(tx, sql) });
      });
      expect(await withAdmin(database, schedules)).toBe(0);
      await closeAll();
    });

    it("NEGATIVE CONTROL: schedule() WITHOUT the db option commits on its own connection and survives the rollback", async () => {
      const { database, boss, db, schedules } = await setup();
      await db
        .transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          await boss.schedule("scheduled", "* * * * *", { n: 1 }); // pg-boss's own pool
          tx.rollback();
        })
        .catch(() => undefined);
      expect(await withAdmin(database, schedules)).toBe(1);
      await closeAll();
    });
  },
);

describe(
  "(e) a worker on the runtime path, with a restricted role and migrating off, fetches and completes",
  SLOW,
  () => {
    const QUEUE = "worker-queue";

    async function runtimeSetup() {
      const database = await databaseWithJobs(QUEUE);
      const role = await databases.createRole();
      await withAdmin(database, async (admin) => {
        await admin.query("CREATE TABLE business (id int PRIMARY KEY, note text NOT NULL)");
        await admin.query(`GRANT USAGE ON SCHEMA pgboss TO ${role.name}`);
        await admin.query(`GRANT ${DML} ON ALL TABLES IN SCHEMA pgboss TO ${role.name}`);
        await admin.query(`GRANT ${DML} ON business TO ${role.name}`);
      });
      const url = role.urlFor(database);
      const api = createJobs({
        connectionString: url,
        max: 2,
        supervise: false,
        schedule: false,
        onError: () => undefined,
      });
      const worker = bossFor(url);
      opened.push({
        stop: () => api.stop({ graceful: false, close: true }).catch(() => undefined),
      });
      await api.start();
      await worker.start();
      const pool = poolFor(url);
      return { database, api, worker, db: drizzle({ client: pool }), pool, role };
    }

    it("the API enqueues in a transaction as the restricted role, and the worker fetches and completes it", async () => {
      const { api, worker, db, pool } = await runtimeSetup();
      expect(
        (await pool.query("select current_user, current_setting('is_superuser') as su")).rows[0].su,
      ).toBe("off");

      let id: string | null = null;
      let fetchedWhileOpen: number | undefined;
      await db.transaction(async (tx) => {
        await tx.execute(sql`insert into business (id, note) values (1, 'written')`);
        id = await enqueue(api, tx, QUEUE, { orderId: 1 });
        fetchedWhileOpen = (await worker.fetch(QUEUE)).length; // the worker cannot see it before the commit
      });
      expect(fetchedWhileOpen).toBe(0);

      const jobs = await worker.fetch<{ orderId: number }>(QUEUE);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ id, name: QUEUE, data: { orderId: 1 } });

      const completed = await worker.complete(QUEUE, jobs[0]!.id);
      expect(completed).toMatchObject({ requested: 1, affected: 1 });
      const found = await worker.findJobs(QUEUE, { id: jobs[0]!.id });
      expect(found.map((job) => job.state)).toEqual(["completed"]);

      expect(await worker.fetch(QUEUE)).toEqual([]); // nothing is left to fetch
      await closeAll();
    });

    it("a job from a transaction that rolled back is never fetched", async () => {
      const { api, worker, db } = await runtimeSetup();
      await db
        .transaction(async (tx) => {
          await enqueue(api, tx, QUEUE, { orderId: 2 });
          tx.rollback();
        })
        .catch(() => undefined);
      expect(await worker.fetch(QUEUE)).toEqual([]);
      await closeAll();
    });

    it("NEGATIVE CONTROL: a job sent on a separate connection IS fetched even though the business transaction rolled back", async () => {
      const { api, worker, db } = await runtimeSetup();
      await db
        .transaction(async (tx) => {
          await tx.execute(sql`insert into business (id, note) values (9, 'rolled back')`);
          await api.send(QUEUE, { orderId: 9 });
          tx.rollback();
        })
        .catch(() => undefined);
      const jobs = await worker.fetch<{ orderId: number }>(QUEUE);
      expect(jobs.map((job) => job.data.orderId)).toEqual([9]);
      await closeAll();
    });
  },
);

describe(
  "17c: a role without schema-changing rights, with migrating off: what works and what is refused (S2)",
  SLOW,
  () => {
    const QUEUE = "prebuilt";
    const PERMISSION_DENIED = "42501";

    /** A database with the schema and one queue, and a role with no privilege at all. */
    async function bare() {
      const database = await databaseWithJobs(QUEUE);
      const role = await databases.createRole();
      return { database, role, url: role.urlFor(database) };
    }
    const grant = (database: ThrowawayDatabase, statement: string) =>
      withAdmin(database, (admin) => admin.query(statement));
    const canCreateInSchema = (database: ThrowawayDatabase, role: ThrowawayRole) =>
      withAdmin(database, (admin) =>
        admin
          .query("SELECT has_schema_privilege($1, 'pgboss', 'CREATE') AS ok", [role.name])
          .then((result) => result.rows[0].ok as boolean),
      );

    it("the role has no way to change the schema: not a superuser, no CREATE on the database, the schema or public", async () => {
      const { database, role } = await bare();
      const facts = await withAdmin(
        database,
        async (admin) =>
          (
            await admin.query(
              `SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole,
                  has_database_privilege(r.rolname, current_database(), 'CREATE') AS db_create,
                  has_schema_privilege(r.rolname, 'public', 'CREATE') AS public_create,
                  has_schema_privilege(r.rolname, 'pgboss', 'CREATE') AS jobs_create
             FROM pg_roles r WHERE r.rolname = $1`,
              [role.name],
            )
          ).rows[0],
      );
      expect(facts).toEqual({
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        db_create: false,
        public_create: false,
        jobs_create: false,
      });
    });

    it("with no privilege on the schema, start() is refused (42501)", async () => {
      const { url } = await bare();
      const failure = await refused(() => bossFor(url).start());
      expect(failure).toMatchObject({ code: PERMISSION_DENIED });
      expect(failure.message).toContain("permission denied for schema pgboss");
      await closeAll();
    });

    it("with USAGE on the schema only, start() and send() are still refused (no access to the tables)", async () => {
      const { database, role, url } = await bare();
      await grant(database, `GRANT USAGE ON SCHEMA pgboss TO ${role.name}`);
      const boss = bossFor(url);
      const start = await refused(() => boss.start());
      expect(start.code).toBe(PERMISSION_DENIED);
      expect(start.message).toContain("permission denied for table version");
      const send = await refused(() => boss.send(QUEUE, { a: 1 }));
      expect(send.code).toBe(PERMISSION_DENIED);
      expect(send.message).toContain("permission denied for table queue");
      await closeAll();
    });

    it("with USAGE and SELECT, INSERT, UPDATE, DELETE on the tables: the runtime path works, queue creation for a standard queue included", async () => {
      const { database, role, url } = await bare();
      await grant(database, `GRANT USAGE ON SCHEMA pgboss TO ${role.name}`);
      await grant(database, `GRANT ${DML} ON ALL TABLES IN SCHEMA pgboss TO ${role.name}`);
      expect(await canCreateInSchema(database, role)).toBe(false); // still no way to change the schema

      const boss = bossFor(url);
      await boss.start(); // migrate: false, createSchema: false
      expect(await boss.schemaVersion()).toEqual(expect.any(Number));

      const id = await boss.send(QUEUE, { a: 1 });
      expect(id).toEqual(expect.any(String));
      const [job] = await boss.fetch(QUEUE);
      expect(job!.id).toBe(id);
      expect(await boss.complete(QUEUE, job!.id)).toMatchObject({ affected: 1 });

      // createQueue is NOT a schema change for a standard queue: it is rows in pgboss.queue.
      await boss.createQueue("made-by-the-runtime");
      expect((await boss.getQueue("made-by-the-runtime"))?.name).toBe("made-by-the-runtime");
      await boss.updateQueue(QUEUE, { retryLimit: 3 });
      await boss.deleteQueue("made-by-the-runtime");
      expect(await boss.getQueue("made-by-the-runtime")).toBeNull();

      await boss.schedule(QUEUE, "* * * * *", { s: 1 });
      await boss.supervise(); // the maintenance pass, run once and by hand, works with these privileges
      await closeAll();
    });

    it("a PARTITIONED queue needs CREATE on the schema, and the role is refused (42501)", async () => {
      const { database, role, url } = await bare();
      await grant(database, `GRANT USAGE ON SCHEMA pgboss TO ${role.name}`);
      await grant(database, `GRANT ${DML} ON ALL TABLES IN SCHEMA pgboss TO ${role.name}`);
      const boss = bossFor(url);
      await boss.start();
      const failure = await refused(() => boss.createQueue("partitioned", { partition: true }));
      expect(failure.code).toBe(PERMISSION_DENIED);
      expect(failure.message).toContain("permission denied for schema pgboss");
      expect(await boss.getQueue("partitioned")).toBeNull(); // and nothing was left behind
      await closeAll();
    });

    it("installing the schema is a separate step: the first call installs, the second finds it and changes nothing", async () => {
      const database = await databases.create();
      const snapshot = (admin: pg.Client) =>
        admin
          .query(
            `SELECT (SELECT version FROM pgboss.version) AS version,
                    (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgboss') AS objects,
                    (SELECT count(*)::int FROM pgboss.queue) AS queues`,
          )
          .then((result) => result.rows[0]);
      expect(await installJobsSchema({ connectionString: database.url })).toBe("installed");
      const first = await withAdmin(database, snapshot);
      expect(await installJobsSchema({ connectionString: database.url })).toBe("already installed");
      expect(await withAdmin(database, snapshot)).toEqual(first);
      expect(first.version).toEqual(expect.any(Number));
    });

    it("NEGATIVE CONTROL: pg-boss's own construction SQL is not safe to repeat, which is why the helper checks first", async () => {
      const database = await databases.create();
      await installJobsSchema({ connectionString: database.url });
      const failure = await withAdmin(database, (admin) =>
        refused(() => admin.query(getConstructionPlans("pgboss"))),
      );
      expect(failure.code).toBe("42710"); // duplicate_object
      expect(failure.message).toContain('type "job_state" already exists');
    });

    it("NEGATIVE CONTROL: with migrating switched off, start() refuses a missing schema even for the admin (it is the setting, not the privilege)", async () => {
      const database = await databases.create(); // no pg-boss schema here
      const failure = await refused(() => bossFor(database.url).start());
      expect(failure.message).toBe("pg-boss is not installed");
      const schema = await withAdmin(database, (admin) =>
        admin.query("SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'pgboss'"),
      );
      expect(schema.rows[0].n).toBe(0); // nothing was created
      await closeAll();
    });

    it("NEGATIVE CONTROL: left on its defaults, pg-boss installs its schema from the runtime path, which is why migrate: false is set", async () => {
      const database = await databases.create();
      const boss = new PgBoss({
        connectionString: database.url,
        supervise: false,
        schedule: false,
      });
      boss.on("error", () => undefined);
      opened.push({
        stop: () => boss.stop({ graceful: false, close: true }).catch(() => undefined),
      });
      await boss.start(); // defaults: migrate and createSchema on
      const schema = await withAdmin(database, (admin) =>
        admin.query("SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'pgboss'"),
      );
      expect(schema.rows[0].n).toBe(1);
      await closeAll();
    });

    it("NEGATIVE CONTROL: with pending migrations, a migrate: false instance refuses to start and changes nothing", async () => {
      const database = await databaseWithJobs(QUEUE);
      const before = await withAdmin(database, async (admin) => {
        await admin.query("UPDATE pgboss.version SET version = version - 1");
        return (await admin.query("SELECT version FROM pgboss.version")).rows[0].version as number;
      });
      const failure = await refused(() => bossFor(database.url).start());
      expect(failure.message).toBe("pg-boss database requires migrations");
      const after = await withAdmin(
        database,
        async (admin) =>
          (await admin.query("SELECT version FROM pgboss.version")).rows[0].version as number,
      );
      expect(after).toBe(before); // not migrated
      await closeAll();
    });
  },
);

describe("#6241: Drizzle leaks a pooled client when BEGIN fails", SLOW, () => {
  async function setup() {
    const database = await databases.create();
    await installJobsSchema({ connectionString: database.url });
    const pool = createFaultyPool({ connectionString: database.url, max: 1 });
    opened.push({
      stop: async () => {
        pool.releaseLeaked();
        await pool.end();
      },
    });
    return { database, pool, db: drizzle({ client: pool }) };
  }

  it("CONTROL: a healthy transaction returns its client to the pool", async () => {
    const { pool, db } = await setup();
    await db.transaction(async (tx) => tx.execute(sql`select 1`));
    expect(pool.checkedOut).toBe(0);
    await closeAll();
  });

  it("REPRODUCES on drizzle-orm 0.45.4: after a failed BEGIN the client is never returned (this test fails once it is fixed)", async () => {
    const { database, pool, db } = await setup();
    pool.failBegin = true;
    const failure = await refused(() => db.transaction(async (tx) => tx.execute(sql`select 1`)));
    expect(failure.message).toBe("injected BEGIN failure");
    expect(pool.checkedOut).toBe(1); // handed out, never released
    expect(pool.idleCount).toBe(0);
    expect(await openConnections(database.name)).toBe(1); // and the server still sees the connection
    await closeAll();
  });

  it("WORKAROUND: a transaction on a client the caller checked out and releases leaks nothing, and enqueue works on it", async () => {
    const { database, pool } = await setup();
    const boss = bossFor(database.url);
    await boss.start();
    await boss.createQueue("via-own-client");

    /** The caller owns the client: BEGIN failing inside Drizzle cannot strand it. */
    async function transactionOnOwnClient<T>(
      run: (
        tx: Parameters<Parameters<ReturnType<typeof drizzle>["transaction"]>[0]>[0],
      ) => Promise<T>,
    ): Promise<T> {
      const client = await pool.connect();
      try {
        return await drizzle({ client }).transaction(run);
      } finally {
        client.release();
      }
    }

    pool.failBegin = true;
    await refused(() => transactionOnOwnClient(async (tx) => tx.execute(sql`select 1`)));
    expect(pool.checkedOut).toBe(0); // released by the caller's finally

    pool.failBegin = false;
    await transactionOnOwnClient(async (tx) => {
      await enqueue(boss, tx, "via-own-client", { n: 1 });
    });
    await transactionOnOwnClient(async (tx) => {
      await enqueue(boss, tx, "via-own-client", { n: 2 });
      tx.rollback();
    }).catch(() => undefined);
    const jobs = await boss.fetch<{ n: number }>("via-own-client", { batchSize: 10 });
    expect(jobs.map((job) => job.data.n)).toEqual([1]); // the commit left one job, the rollback none
    expect(pool.checkedOut).toBe(0);
    await closeAll();
  });
});
