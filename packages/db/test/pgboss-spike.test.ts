import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { fromDrizzle, getConstructionPlans, PgBoss } from "pg-boss";
import pg from "pg";
import { afterAll, afterEach, describe, expect, inject, it } from "vitest";
import { enqueue } from "../src/jobs/enqueue.js";
import { installJobsSchema } from "../src/jobs/install.js";
import { createJobs } from "../src/jobs/runtime.js";
import { ROLE_NAMES } from "../src/roles/names.js";
import {
  openConnections,
  trackThrowawayDatabases,
  type ThrowawayDatabase,
} from "./support/database.js";
import { createFaultyPool } from "./support/faulty-pool.js";
import { PERMISSION_DENIED, refused } from "./support/failure.js";
import { trackClones, type CloneDatabase, type Role } from "./support/harness.js";

// The runnable spike of step c, sub-step D, moved onto the harness in step c2, sub-step 3. The results that
// decide the pg-boss and Drizzle assumptions, apart from the permanent regression test in
// enqueue-transaction.test.ts:
//   (d) schedule() and unschedule() take part in the transaction (checklist S3, issue #945)
//   (e) a worker on the runtime path, with the runtime role and migrating off, can fetch and complete
//   17c the runtime role without schema-changing rights: what works and what is refused (checklist S2)
//   #6241 a pooled client leaks when BEGIN fails (Drizzle), and a way around it
// Real PostgreSQL, a clone of the migrated template per test (pg-boss's schema and the runtime role's grants
// come from `ops migrate`), and the REAL roles: everything the runtime path does is done as `saas_runtime`,
// schema changes as `saas_migration`, and the erasure role is the "no privilege at all" case. Fake credentials,
// no sleeps: fetch() and complete() are called directly, never polled on a timer.
//
// The deliberately weaker throwaway role of the spike (USAGE on the schema and nothing else) stays, only as the
// NEGATIVE CONTROL that shows a role short of the real grants is refused. The last group of 17c needs a database
// with no pg-boss schema at all, so it stays on the spike's empty throwaway databases.

const SLOW = { timeout: 180_000 };

const template = inject("saasTemplate");
const clones = trackClones(template);
const spike = trackThrowawayDatabases(); // empty databases and the weaker control role
afterAll(async () => {
  try {
    await clones.finish();
  } finally {
    await spike.finish(); // after the clones: the control role holds a grant in one of them
  }
}, 120_000);
// Closes every pool and pg-boss instance a test opened, even when the test failed half way.
afterEach(() => closeAll());

/** pg-boss instances and pools made by a test, all closed by `closeAll`. */
const opened: Array<{ stop(): Promise<void> }> = [];
async function closeAll() {
  await Promise.all(opened.splice(0).map((item) => item.stop()));
}

function bossFor(
  url: string,
  options: { supervise?: boolean; schedule?: boolean } = {},
  max = 2,
): PgBoss {
  const give = clones.reserve(max, "a pg-boss instance"); // pg-boss keeps a pool of its own
  const boss = createJobs({
    connectionString: url,
    max,
    supervise: options.supervise ?? false,
    schedule: options.schedule ?? false,
    onError: () => undefined, // refusals are asserted through start() and the calls, not through events
  });
  opened.push({
    stop: async () => {
      await boss.stop({ graceful: false, close: true }).catch(() => undefined);
      give();
    },
  });
  return boss;
}

function poolFor(clone: CloneDatabase, role: Role = "runtime", max = 4): pg.Pool {
  const pool = clones.pool(clone, role, max);
  opened.push({ stop: () => pool.end() });
  return pool;
}

async function as<T>(clone: CloneDatabase, role: Role, run: (c: pg.Client) => Promise<T>) {
  const client = await clone.connect(role);
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** A clone with one queue, made by the runtime role (a standard queue is only rows, see 17c). */
async function cloneWithQueue(queue: string): Promise<CloneDatabase> {
  const clone = await clones.create();
  const boss = bossFor(clone.url.runtime);
  await boss.start();
  await boss.createQueue(queue);
  await boss.stop({ graceful: false, close: true });
  return clone;
}

describe(
  "(d) schedule() and unschedule() take part in the Drizzle transaction (S3, issue #945)",
  SLOW,
  () => {
    async function setup() {
      const clone = await cloneWithQueue("scheduled");
      const boss = bossFor(clone.url.runtime);
      await boss.start();
      const db = drizzle({ client: poolFor(clone) });
      const schedules = (client: pg.Client) =>
        client
          .query("SELECT count(*)::int AS n FROM pgboss.schedule WHERE name = 'scheduled'")
          .then((result) => result.rows[0].n as number);
      return { clone, boss, db, schedules };
    }

    it("a schedule created in a transaction that rolls back does not exist, and one that commits exists once", async () => {
      const { clone, boss, db, schedules } = await setup();
      await db
        .transaction(async (tx) => {
          await boss.schedule("scheduled", "* * * * *", { n: 1 }, { db: fromDrizzle(tx, sql) });
          tx.rollback();
        })
        .catch(() => undefined);
      expect(await as(clone, "runtime", schedules)).toBe(0);

      await db.transaction(async (tx) => {
        await boss.schedule("scheduled", "* * * * *", { n: 1 }, { db: fromDrizzle(tx, sql) });
      });
      expect(await as(clone, "runtime", schedules)).toBe(1);
    });

    it("the transaction's connection is not stored in the schedule's options (the second half of #945)", async () => {
      const { clone, boss, db } = await setup();
      await db.transaction(async (tx) => {
        await boss.schedule("scheduled", "* * * * *", { n: 1 }, { db: fromDrizzle(tx, sql) });
      });
      const stored = await as(clone, "runtime", (c) =>
        c.query("SELECT options FROM pgboss.schedule WHERE name = 'scheduled'"),
      );
      expect(JSON.stringify(stored.rows[0].options ?? {})).not.toContain('"db"');
    });

    it("unschedule() in a transaction that rolls back leaves the schedule, and one that commits removes it", async () => {
      const { clone, boss, db, schedules } = await setup();
      await boss.schedule("scheduled", "* * * * *", { n: 1 });
      expect(await as(clone, "runtime", schedules)).toBe(1);
      await db
        .transaction(async (tx) => {
          await boss.unschedule("scheduled", undefined, { db: fromDrizzle(tx, sql) });
          tx.rollback();
        })
        .catch(() => undefined);
      expect(await as(clone, "runtime", schedules)).toBe(1);

      await db.transaction(async (tx) => {
        await boss.unschedule("scheduled", undefined, { db: fromDrizzle(tx, sql) });
      });
      expect(await as(clone, "runtime", schedules)).toBe(0);
    });

    it("NEGATIVE CONTROL: schedule() WITHOUT the db option commits on its own connection and survives the rollback", async () => {
      const { clone, boss, db, schedules } = await setup();
      await db
        .transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          await boss.schedule("scheduled", "* * * * *", { n: 1 }); // pg-boss's own pool
          tx.rollback();
        })
        .catch(() => undefined);
      expect(await as(clone, "runtime", schedules)).toBe(1);
    });
  },
);

describe(
  "(e) a worker on the runtime path, as the runtime role and with migrating off, fetches and completes",
  SLOW,
  () => {
    const QUEUE = "worker-queue";

    async function runtimeSetup() {
      const clone = await cloneWithQueue(QUEUE);
      await as(clone, "migration", async (owner) => {
        await owner.query("CREATE TABLE business (id int PRIMARY KEY, note text NOT NULL)");
        await owner.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON business TO ${ROLE_NAMES.runtime}`,
        );
      });
      const api = bossFor(clone.url.runtime);
      const worker = bossFor(clone.url.runtime);
      await api.start();
      await worker.start();
      const pool = poolFor(clone);
      return { clone, api, worker, db: drizzle({ client: pool }), pool };
    }

    it("the API enqueues in a transaction as the runtime role, and the worker fetches and completes it", async () => {
      const { api, worker, db, pool } = await runtimeSetup();
      const who = (
        await pool.query("select current_user as u, current_setting('is_superuser') as su")
      ).rows[0];
      expect(who).toEqual({ u: ROLE_NAMES.runtime, su: "off" });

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
    });
  },
);

describe(
  "17c: the runtime role, which cannot change the schema, with migrating off: what works and what is refused (S2)",
  SLOW,
  () => {
    const QUEUE = "prebuilt";

    const canCreateInSchema = (clone: CloneDatabase, role: string) =>
      as(clone, "admin", (admin) =>
        admin
          .query("SELECT has_schema_privilege($1, 'pgboss', 'CREATE') AS ok", [role])
          .then((result) => result.rows[0].ok as boolean),
      );

    it("the real roles are not superusers and have no CREATE on the database, the pg-boss schema or public, except the migration role, which owns them", async () => {
      const clone = await clones.create();
      const facts = await as(clone, "admin", async (admin) =>
        Object.fromEntries(
          (
            await admin.query(
              `SELECT r.rolname, r.rolsuper, r.rolcreatedb, r.rolcreaterole,
                      has_database_privilege(r.rolname, current_database(), 'CREATE') AS db_create,
                      has_schema_privilege(r.rolname, 'public', 'CREATE') AS public_create,
                      has_schema_privilege(r.rolname, 'pgboss', 'CREATE') AS jobs_create
                 FROM pg_roles r WHERE r.rolname = ANY($1::text[])`,
              [Object.values(ROLE_NAMES)],
            )
          ).rows.map(({ rolname, ...rest }) => [rolname, rest]),
        ),
      );
      const none = {
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        db_create: false,
        public_create: false,
        jobs_create: false,
      };
      expect(facts[ROLE_NAMES.runtime]).toEqual(none);
      expect(facts[ROLE_NAMES.erasure]).toEqual(none);
      // Control: the migration role is the one that may change the schema, and is still not a superuser.
      expect(facts[ROLE_NAMES.migration]).toEqual({
        ...none,
        db_create: true,
        public_create: true,
        jobs_create: true,
      });
    });

    it("with no privilege on the schema (the real erasure role), start() is refused (42501)", async () => {
      const clone = await clones.create();
      const failure = await refused(() => bossFor(clone.url.erasure).start());
      expect(failure).toMatchObject({ code: PERMISSION_DENIED });
      expect(failure.message).toContain("permission denied for schema pgboss");
    });

    it("NEGATIVE CONTROL: the deliberately weaker throwaway role (USAGE on the schema only) is refused, start() and send() (no access to the tables)", async () => {
      const clone = await cloneWithQueue(QUEUE);
      const weaker = await spike.createRole();
      await as(clone, "admin", async (admin) => {
        await admin.query(
          `GRANT CONNECT ON DATABASE ${admin.escapeIdentifier(clone.name)} TO ${weaker.name}`,
        );
        await admin.query(`GRANT USAGE ON SCHEMA pgboss TO ${weaker.name}`);
      });
      const boss = bossFor(weaker.urlFor({ url: clone.url.admin }));
      const start = await refused(() => boss.start());
      expect(start.code).toBe(PERMISSION_DENIED);
      expect(start.message).toContain("permission denied for table version");
      const send = await refused(() => boss.send(QUEUE, { a: 1 }));
      expect(send.code).toBe(PERMISSION_DENIED);
      expect(send.message).toContain("permission denied for table queue");
    });

    it("the runtime role as `ops migrate` grants it (USAGE and data access on the tables): the runtime path works, queue creation for a standard queue included", async () => {
      const clone = await cloneWithQueue(QUEUE);
      expect(await canCreateInSchema(clone, ROLE_NAMES.runtime)).toBe(false); // still no way to change the schema

      const boss = bossFor(clone.url.runtime);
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
    });

    it("a PARTITIONED queue needs CREATE on the schema, and the runtime role is refused (42501)", async () => {
      const clone = await clones.create();
      const boss = bossFor(clone.url.runtime);
      await boss.start();
      const failure = await refused(() => boss.createQueue("partitioned", { partition: true }));
      expect(failure.code).toBe(PERMISSION_DENIED);
      expect(failure.message).toContain("permission denied for schema pgboss");
      expect(await boss.getQueue("partitioned")).toBeNull(); // and nothing was left behind
    });

    it("NEGATIVE CONTROL: with pending migrations, a migrate: false runtime instance refuses to start and changes nothing", async () => {
      const clone = await cloneWithQueue(QUEUE);
      const before = await as(clone, "migration", async (owner) => {
        await owner.query("UPDATE pgboss.version SET version = version - 1");
        return (await owner.query("SELECT version FROM pgboss.version")).rows[0].version as number;
      });
      const failure = await refused(() => bossFor(clone.url.runtime).start());
      expect(failure.message).toBe("pg-boss database requires migrations");
      const after = await as(
        clone,
        "runtime",
        async (c) =>
          (await c.query("SELECT version FROM pgboss.version")).rows[0].version as number,
      );
      expect(after).toBe(before); // not migrated
    });

    it("NEGATIVE CONTROL: even left on its defaults (migrating on), pg-boss cannot change the schema as the runtime role, because the role has no right to", async () => {
      const clone = await clones.create();
      const before = await as(clone, "migration", async (owner) => {
        await owner.query("UPDATE pgboss.version SET version = version - 1");
        return (await owner.query("SELECT version FROM pgboss.version")).rows[0].version as number;
      });
      const boss = new PgBoss({
        connectionString: clone.url.runtime,
        supervise: false,
        schedule: false,
      });
      boss.on("error", () => undefined);
      const give = clones.reserve(10, "a pg-boss instance on its default pool size");
      opened.push({
        stop: async () => {
          await boss.stop({ graceful: false, close: true }).catch(() => undefined);
          give();
        },
      });
      const failure = await refused(() => boss.start()); // defaults: migrate and createSchema on
      expect(failure.code).toBe(PERMISSION_DENIED);
      const after = await as(
        clone,
        "runtime",
        async (c) =>
          (await c.query("SELECT version FROM pgboss.version")).rows[0].version as number,
      );
      expect(after).toBe(before); // nothing was upgraded
    });

    // The rest of 17c is about a database that has no pg-boss schema yet: empty throwaway databases.
    it("installing the schema is a separate step: the first call installs, the second finds it and changes nothing", async () => {
      const database = await spike.create();
      const snapshot = (admin: pg.Client) =>
        admin
          .query(
            `SELECT (SELECT version FROM pgboss.version) AS version,
                    (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgboss') AS objects,
                    (SELECT count(*)::int FROM pgboss.queue) AS queues`,
          )
          .then((result) => result.rows[0]);
      const withAdmin = async <T>(run: (admin: pg.Client) => Promise<T>) => {
        const admin = await database.connect();
        try {
          return await run(admin);
        } finally {
          await admin.end();
        }
      };
      expect(await installJobsSchema({ connectionString: database.url })).toBe("installed");
      const first = await withAdmin(snapshot);
      expect(await installJobsSchema({ connectionString: database.url })).toBe("already installed");
      expect(await withAdmin(snapshot)).toEqual(first);
      expect(first.version).toEqual(expect.any(Number));
    });

    it("NEGATIVE CONTROL: pg-boss's own construction SQL is not safe to repeat, which is why the helper checks first", async () => {
      const database = await spike.create();
      await installJobsSchema({ connectionString: database.url });
      const admin = await database.connect();
      try {
        const failure = await refused(() => admin.query(getConstructionPlans("pgboss")));
        expect(failure.code).toBe("42710"); // duplicate_object
        expect(failure.message).toContain('type "job_state" already exists');
      } finally {
        await admin.end();
      }
    });

    it("NEGATIVE CONTROL: with migrating switched off, start() refuses a missing schema even for the admin (it is the setting, not the privilege)", async () => {
      const database = await spike.create(); // no pg-boss schema here
      const failure = await refused(() => bossForSpike(database).start());
      expect(failure.message).toBe("pg-boss is not installed");
      const admin = await database.connect();
      try {
        const schema = await admin.query(
          "SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'pgboss'",
        );
        expect(schema.rows[0].n).toBe(0); // nothing was created
      } finally {
        await admin.end();
      }
    });

    it("NEGATIVE CONTROL: left on its defaults, pg-boss installs its schema from the runtime path, which is why migrate: false is set", async () => {
      const database = await spike.create();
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
      const admin = await database.connect();
      try {
        const schema = await admin.query(
          "SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'pgboss'",
        );
        expect(schema.rows[0].n).toBe(1);
      } finally {
        await admin.end();
      }
    });

    /** A pg-boss instance on a spike database: the admin's, so it is not counted against a clone's budget. */
    function bossForSpike(database: ThrowawayDatabase): PgBoss {
      const boss = createJobs({
        connectionString: database.url,
        max: 2,
        supervise: false,
        schedule: false,
        onError: () => undefined,
      });
      opened.push({
        stop: () => boss.stop({ graceful: false, close: true }).catch(() => undefined),
      });
      return boss;
    }
  },
);

describe("#6241: Drizzle leaks a pooled client when BEGIN fails", SLOW, () => {
  async function setup() {
    const clone = await clones.create();
    const give = clones.reserve(1, "the faulty pool");
    const pool = createFaultyPool({ connectionString: clone.url.runtime, max: 1 });
    opened.push({
      stop: async () => {
        pool.releaseLeaked();
        await pool.end();
        give();
      },
    });
    return { clone, pool, db: drizzle({ client: pool }) };
  }

  it("CONTROL: a healthy transaction returns its client to the pool", async () => {
    const { pool, db } = await setup();
    await db.transaction(async (tx) => tx.execute(sql`select 1`));
    expect(pool.checkedOut).toBe(0);
  });

  it("REPRODUCES on drizzle-orm 0.45.4: after a failed BEGIN the client is never returned (this test fails once it is fixed)", async () => {
    const { clone, pool, db } = await setup();
    pool.failBegin = true;
    const failure = await refused(() => db.transaction(async (tx) => tx.execute(sql`select 1`)));
    expect(failure.message).toBe("injected BEGIN failure");
    expect(pool.checkedOut).toBe(1); // handed out, never released
    expect(pool.idleCount).toBe(0);
    expect(await openConnections(clone.name)).toBe(1); // and the server still sees the connection
  });

  it("WORKAROUND: a transaction on a client the caller checked out and releases leaks nothing, and enqueue works on it", async () => {
    const { clone, pool } = await setup();
    const boss = bossFor(clone.url.runtime);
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
  });
});
