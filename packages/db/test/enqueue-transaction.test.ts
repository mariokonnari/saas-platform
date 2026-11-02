import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PgBoss } from "pg-boss";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, expectTypeOf, inject, it } from "vitest";
import { enqueue, type EnqueueOptions } from "../src/jobs/enqueue.js";
import { createJobs } from "../src/jobs/runtime.js";
import { ROLE_NAMES } from "../src/roles/names.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// PERMANENT regression test for ADR 0005 rule 1 and its verification spike (assumption 1, checklist S1):
// a job enqueued in a Drizzle transaction that rolls back does not exist, one that commits exists exactly
// once, and concurrent transactions each get their own job. It exercises the real `enqueue` helper of
// src/jobs, against a real PostgreSQL, and is meant to stay in the suite after the spike is deleted.
//
// Each check reads the job table through a THIRD connection (the probe), never through the transaction under
// test. The negative control enqueues on a separate connection and shows the same check finding the job
// that should not be there: without it a passing rollback test could mean the check sees nothing.
// Since step c2, sub-step 3, this runs on the harness as the REAL runtime role (saas_runtime), on a clone of
// the migrated template: pg-boss's schema and the runtime grants come from `ops migrate`, and the three business
// tables are made by the migration role, which grants the runtime role data access on them.
// No sleeps. These tests fail loudly when PostgreSQL is not reachable.

const QUEUE = "regression-queue";

const template = inject("saasTemplate");
const clones = trackClones(template);
let database: CloneDatabase;
let boss: PgBoss;
let pool: pg.Pool;
let db: NodePgDatabase;
let probe: pg.Client;
const bossErrors: Error[] = [];

beforeAll(async () => {
  database = await clones.create();
  const owner = await database.connect("migration");
  try {
    await owner.query("CREATE TABLE business (id int PRIMARY KEY, note text NOT NULL)");
    await owner.query("CREATE TABLE parent (id int PRIMARY KEY)");
    await owner.query(
      "CREATE TABLE child (id int PRIMARY KEY, parent_id int NOT NULL REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)",
    );
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON business, parent, child TO ${ROLE_NAMES.runtime}`,
    );
  } finally {
    await owner.end();
  }
  clones.reserve(3, "the pg-boss pool");
  boss = createJobs({
    connectionString: database.url.runtime,
    max: 3,
    supervise: false,
    schedule: false,
    onError: (error) => bossErrors.push(error),
  });
  await boss.start();
  await boss.createQueue(QUEUE);
  pool = clones.pool(database, "runtime", 12);
  db = drizzle({ client: pool });
  clones.reserve(1, "the probe");
  probe = await database.connect(); // the runtime role too: it may read pgboss.job
}, 120_000);

afterAll(async () => {
  await probe?.end();
  await pool?.end();
  await boss?.stop({ graceful: false, close: true });
  await clones.finish(); // fails if any connection, pg-boss's own pool included, is still open
}, 120_000);

let counter = 0;
const newTag = () => `tag-${++counter}-${Math.random().toString(36).slice(2, 8)}`;

interface JobRow {
  id: string;
  state: string;
  data: { tag?: string; n?: number };
}

/** The jobs with this tag, read through the probe connection. */
async function jobsWithTag(tag: string): Promise<JobRow[]> {
  const result = await probe.query<JobRow>(
    "SELECT id, state, data FROM pgboss.job WHERE name = $1 AND data->>'tag' = $2 ORDER BY created_on",
    [QUEUE, tag],
  );
  return result.rows;
}

async function businessRows(id: number): Promise<number> {
  const result = await probe.query("SELECT count(*)::int AS n FROM business WHERE id = $1", [id]);
  return result.rows[0].n as number;
}

let nextBusinessId = 0;

type Ending = "throws" | "tx.rollback()" | "a failing statement";

/**
 * Enqueues a job and writes a business row in one transaction that ends in the given way. Returns what the
 * probe sees afterwards. `enqueueJob` is the way the job is sent, so the control can use another one.
 */
async function abortedTransaction(
  ending: Ending,
  enqueueJob: (
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    tag: string,
  ) => Promise<unknown>,
) {
  const tag = newTag();
  const id = ++nextBusinessId;
  await db
    .transaction(async (tx) => {
      await tx.execute(sql`insert into business (id, note) values (${id}, 'written')`);
      await enqueueJob(tx, tag);
      if (ending === "throws") throw new Error("the business code fails");
      if (ending === "tx.rollback()") tx.rollback();
      // A statement the database refuses, after the enqueue: a duplicate primary key.
      await tx.execute(sql`insert into business (id, note) values (${id}, 'duplicate')`);
    })
    .catch(() => undefined);
  return { jobs: await jobsWithTag(tag), businessRows: await businessRows(id) };
}

const viaHelper = (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], tag: string) =>
  enqueue(boss, tx, QUEUE, { tag });

describe("ADR 0005 rule 1 (a): a job enqueued in a transaction that rolls back does not exist", () => {
  it.each(["throws", "tx.rollback()", "a failing statement"] as const)(
    "leaves no job and no business row when the transaction ends by %s",
    async (ending) => {
      const result = await abortedTransaction(ending, viaHelper);
      expect(result.jobs).toEqual([]);
      expect(result.businessRows).toBe(0);
    },
  );

  it("leaves no job when the COMMIT itself fails (a deferred foreign key is checked at commit)", async () => {
    const tag = newTag();
    let seenBeforeCommit: number | undefined;
    const failure = await db
      .transaction(async (tx) => {
        await tx.execute(
          sql`insert into child (id, parent_id) values (${++nextBusinessId}, 999999)`,
        );
        await enqueue(boss, tx, QUEUE, { tag });
        seenBeforeCommit = (await jobsWithTag(tag)).length; // the statement above did not fail: the error comes at COMMIT
      })
      .then(
        () => undefined,
        (error: { cause?: { code?: string } }) => error.cause?.code,
      );
    expect(failure).toBe("23503");
    expect(seenBeforeCommit).toBe(0);
    expect(await jobsWithTag(tag)).toEqual([]);
  });

  it("NEGATIVE CONTROL: a job sent on a SEPARATE connection survives the rollback, and the same check sees it", async () => {
    // boss.send without the `db` option uses pg-boss's own pool, so it commits on its own.
    const outcome = await abortedTransaction("throws", (_tx, tag) => boss.send(QUEUE, { tag }));
    expect(outcome.businessRows).toBe(0); // the business write was rolled back ...
    expect(outcome.jobs).toHaveLength(1); // ... and the job exists anyway: the inconsistency the helper prevents
    expect(outcome.jobs[0]!.state).toBe("created");
  });
});

describe("ADR 0005 rule 1 (b): a job enqueued in a transaction that commits exists exactly once", () => {
  it("is invisible to other connections until the commit, then exists exactly once with its payload", async () => {
    const tag = newTag();
    const id = ++nextBusinessId;
    let returned: string | null = null;
    let seenBeforeCommit: number | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(sql`insert into business (id, note) values (${id}, 'written')`);
      returned = await enqueue(boss, tx, QUEUE, { tag, n: 7 });
      seenBeforeCommit = (await jobsWithTag(tag)).length; // another connection, transaction still open
    });
    expect(returned).toEqual(expect.any(String));
    expect(seenBeforeCommit).toBe(0);
    const jobs = await jobsWithTag(tag);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: returned, state: "created", data: { tag, n: 7 } });
    expect(await businessRows(id)).toBe(1);
  });

  it("NEGATIVE CONTROL: a job sent on a separate connection is visible BEFORE the commit (it is not in the transaction)", async () => {
    const tag = newTag();
    let seenBeforeCommit: number | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      await boss.send(QUEUE, { tag });
      seenBeforeCommit = (await jobsWithTag(tag)).length;
    });
    expect(seenBeforeCommit).toBe(1);
  });
});

describe("ADR 0005 rule 1 (c): concurrent transactions each enqueue their own job", () => {
  it("ten open transactions at once: the five that commit have one job each, the five that roll back have none", async () => {
    const run = newTag();
    const total = 10;
    let arrived = 0;
    let release!: () => void;
    const allArrived = new Promise<void>((resolve) => (release = resolve));

    const outcomes = await Promise.allSettled(
      Array.from({ length: total }, (_, n) =>
        db.transaction(async (tx) => {
          const id = await enqueue(boss, tx, QUEUE, { tag: run, n });
          if (++arrived === total) release(); // the last one in lets everyone go: all ten are open at once
          await allArrived;
          if (n % 2 === 1) throw new Error(`transaction ${n} rolls back`);
          return id;
        }),
      ),
    );

    const jobs = await jobsWithTag(run);
    const committed = outcomes.flatMap((outcome, n) => (outcome.status === "fulfilled" ? [n] : []));
    expect(committed).toEqual([0, 2, 4, 6, 8]);
    expect(jobs.map((job) => job.data.n).sort()).toEqual([0, 2, 4, 6, 8]); // exactly one each, none for the odd ones
    const returnedIds = outcomes.flatMap((outcome) =>
      outcome.status === "fulfilled" ? [outcome.value] : [],
    );
    expect(jobs.map((job) => job.id).sort()).toEqual([...returnedIds].sort()); // each job is the one its transaction returned
    expect(new Set(jobs.map((job) => job.id)).size).toBe(5);
  });
});

describe("hygiene", () => {
  it("pg-boss raised no error event during these tests", () => {
    expect(bossErrors).toEqual([]);
  });

  it("the helper's options type has no `db`, so a caller cannot enqueue on another connection (checked by tsc)", () => {
    // The assertion is a compile-time one: `pnpm typecheck` fails if `db` ever becomes accepted.
    expectTypeOf<EnqueueOptions>().not.toHaveProperty("db");
    expect(true).toBe(true);
  });
});
