import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { ROLE_NAMES } from "../src/roles/names.js";
import { openConnections } from "./support/database.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// Runnable spike, sub-step C, item 6 and 7: PostgreSQL advisory locks through SQL inside a Drizzle
// transaction (assumption 12, checklist S7; ADR 0006 rule 4), and no leaked connections.
//
// Since step c2, sub-step 3, this runs on the harness as the REAL runtime role (saas_runtime): the pool, the
// probe and the locks are the runtime role's, on a clone of the migrated template. The one table it needs is
// made by the migration role, which then grants the runtime role exactly data access on it, as a migration of
// the data foundation will.
//
// No sleeps. Two real connections are coordinated with barriers (promises that one side resolves when it
// reaches a known point). "Blocked" is not inferred from silence: the test asks the server, through
// pg_locks, whether the other backend is waiting for an advisory lock it has not been granted. The query is
// repeated until the answer is yes, and that loop is bounded by a count, not by time.

const template = inject("saasTemplate");
const clones = trackClones(template);
let database: CloneDatabase;
let pool: pg.Pool;
let db: NodePgDatabase;
let probe: pg.Client;

beforeAll(async () => {
  database = await clones.create();
  const owner = await database.connect("migration");
  try {
    await owner.query("CREATE TABLE ctl_counter (id int PRIMARY KEY, n int NOT NULL)");
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ctl_counter TO ${ROLE_NAMES.runtime}`,
    );
  } finally {
    await owner.end();
  }
  pool = clones.pool(database, "runtime", 4);
  db = drizzle({ client: pool });
  probe = await database.connect(); // a third connection that only observes, as the runtime role
  clones.reserve(1, "the probe");
}, 120_000);

afterAll(async () => {
  await probe?.end();
  await pool?.end();
  await clones.finish(); // fails if any connection is still open
}, 120_000);

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

let nextKey = 7_000_000;
const newKey = () => ++nextKey; // a different key per test, so no test can disturb another

/** Takes the lock inside a Drizzle transaction, through plain SQL. */
const lock = (tx: Pick<NodePgDatabase, "execute">, key: number) =>
  tx.execute(sql`select pg_advisory_xact_lock(${key}::bigint)`);

/** Asks the server whether another connection holds the key, without ever waiting for it. */
async function isHeldByAnother(key: number): Promise<boolean> {
  await probe.query("BEGIN");
  try {
    const result = await probe.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS got", [key]);
    return result.rows[0].got === false;
  } finally {
    await probe.query("ROLLBACK");
  }
}

/** True once the server reports that this backend is waiting for an advisory lock it was not granted. */
async function waitUntilWaiting(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 20_000; attempt++) {
    const result = await probe.query(
      "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND pid = $1",
      [pid],
    );
    if (result.rowCount === 1) return;
  }
  throw new Error(`Backend ${pid} never showed as waiting for an advisory lock.`);
}

async function advisoryLocksHeld(): Promise<number> {
  const result = await probe.query(
    "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
  );
  return result.rows[0].n as number;
}

type Ending = "commit" | "rollback" | "error";

/**
 * T1 takes the key and keeps it until told to end in the given way. T2 then asks for the same key.
 * Returns the order of events, and what the probe saw while T2 was waiting.
 */
async function contend(key: number, ending: Ending) {
  const events: string[] = [];
  const t1Holds = deferred();
  const t1MayEnd = deferred();
  const t2Started = deferred<number>();
  let heldWhileWaiting: boolean | undefined;

  const t1 = db
    .transaction(async (tx) => {
      await lock(tx, key);
      events.push("t1 holds the lock");
      t1Holds.resolve();
      await t1MayEnd.promise;
      events.push(`t1 ends by ${ending}`);
      if (ending === "rollback") tx.rollback();
      if (ending === "error") throw new Error("boom");
    })
    .catch(() => undefined); // a rollback and an error both surface as a rejection

  await t1Holds.promise;

  const t2 = db.transaction(async (tx) => {
    const pid = (await tx.execute(sql`select pg_backend_pid() as pid`)).rows[0]!.pid as number;
    t2Started.resolve(pid);
    await lock(tx, key);
    events.push("t2 holds the lock");
  });

  try {
    await waitUntilWaiting(await t2Started.promise);
    events.push("server shows t2 waiting");
    heldWhileWaiting = await isHeldByAnother(key);
  } finally {
    t1MayEnd.resolve();
  }
  await t1;
  await t2;
  return { events, heldWhileWaiting, heldAfter: await isHeldByAnother(key) };
}

describe("6. advisory lock taken through SQL inside a Drizzle transaction", () => {
  it.each(["commit", "rollback", "error"] as const)(
    "a second transaction waits on the same key until the first ends by %s, then proceeds",
    async (ending) => {
      const result = await contend(newKey(), ending);
      expect(result.events).toEqual([
        "t1 holds the lock",
        "server shows t2 waiting", // t2 had NOT been granted the lock while t1 held it
        `t1 ends by ${ending}`,
        "t2 holds the lock", // only after t1 ended
      ]);
      expect(result.heldWhileWaiting).toBe(true);
      expect(result.heldAfter).toBe(false); // and t2's own lock went with its transaction
    },
  );

  it("a transaction on a DIFFERENT key is not blocked while the first key is held", async () => {
    const held = newKey();
    const other = newKey();
    const t1Holds = deferred();
    const t1MayEnd = deferred();
    const t1 = db.transaction(async (tx) => {
      await lock(tx, held);
      t1Holds.resolve();
      await t1MayEnd.promise;
    });
    await t1Holds.promise;
    try {
      // A guard, not a wait: if this were blocked the statement fails after 2 s instead of hanging the run.
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await lock(tx, other);
      });
      expect(await isHeldByAnother(held)).toBe(true); // t1 was still holding the first key all along
      expect(await isHeldByAnother(other)).toBe(false);
    } finally {
      t1MayEnd.resolve();
    }
    await t1;
  });

  it("mutual exclusion protects a read-modify-write: two concurrent increments end at 2", async () => {
    await probe.query("INSERT INTO ctl_counter VALUES (1, 0)");
    const key = newKey();
    const t1HasRead = deferred();
    const t1MayWrite = deferred();
    const t2Started = deferred<number>();

    const read = async (tx: Pick<NodePgDatabase, "execute">) =>
      (await tx.execute(sql`select n from ctl_counter where id = 1`)).rows[0]!.n as number;
    const write = (tx: Pick<NodePgDatabase, "execute">, n: number) =>
      tx.execute(sql`update ctl_counter set n = ${n} where id = 1`);

    const t1 = db.transaction(async (tx) => {
      await lock(tx, key);
      const n = await read(tx);
      t1HasRead.resolve();
      await t1MayWrite.promise;
      await write(tx, n + 1);
    });
    await t1HasRead.promise;
    const t2 = db.transaction(async (tx) => {
      t2Started.resolve(
        (await tx.execute(sql`select pg_backend_pid() as pid`)).rows[0]!.pid as number,
      );
      await lock(tx, key); // waits here until t1 has committed
      await write(tx, (await read(tx)) + 1);
    });
    await waitUntilWaiting(await t2Started.promise);
    t1MayWrite.resolve();
    await t1;
    await t2;

    const final = await probe.query("SELECT n FROM ctl_counter WHERE id = 1");
    expect(final.rows[0].n).toBe(2);
  });

  it("CONTROL: without the lock the same two increments lose an update and end at 1", async () => {
    await probe.query("INSERT INTO ctl_counter VALUES (2, 0)");
    const bothHaveRead = [deferred(), deferred()];
    const read = async (tx: Pick<NodePgDatabase, "execute">) =>
      (await tx.execute(sql`select n from ctl_counter where id = 2`)).rows[0]!.n as number;
    const incrementAfterBothRead = (index: number) =>
      db.transaction(async (tx) => {
        const n = await read(tx);
        bothHaveRead[index]!.resolve();
        await Promise.all(bothHaveRead.map((barrier) => barrier.promise)); // both read 0 before anyone writes
        await tx.execute(sql`update ctl_counter set n = ${n + 1} where id = 2`);
      });
    await Promise.all([incrementAfterBothRead(0), incrementAfterBothRead(1)]);
    const final = await probe.query("SELECT n FROM ctl_counter WHERE id = 2");
    expect(final.rows[0].n).toBe(1);
  });

  it("no lock survives a transaction on a pooled connection (the lock is transaction-level)", async () => {
    const oneConnection = clones.pool(database, "runtime", 1);
    try {
      const key = newKey();
      const local = drizzle({ client: oneConnection });
      await local.transaction(async (tx) => {
        await lock(tx, key);
      });
      await local.transaction(async (tx) => {
        await lock(tx, key); // the same connection takes it again at once: it was released at commit
      });
      expect(await advisoryLocksHeld()).toBe(0);
    } finally {
      await oneConnection.end();
    }
  });

  it("CONTROL: a SESSION-level lock taken in a transaction outlives it and sticks to the pooled connection", async () => {
    const oneConnection = clones.pool(database, "runtime", 1);
    const key = newKey();
    try {
      const local = drizzle({ client: oneConnection });
      await local.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_lock(${key}::bigint)`);
      });
      expect(await advisoryLocksHeld()).toBe(1); // still held, by an idle connection nobody is using
      expect(await isHeldByAnother(key)).toBe(true);
      await local.execute(sql`select pg_advisory_unlock(${key}::bigint)`); // clean up
      expect(await advisoryLocksHeld()).toBe(0);
    } finally {
      await oneConnection.end();
    }
  });
});

describe("6b. lock_timeout on a waiting advisory lock (ADR 0006 wants a short timeout)", () => {
  it("aborts the waiting statement with 55P03, and the holder is untouched", async () => {
    const key = newKey();
    const t1Holds = deferred();
    const t1MayEnd = deferred();
    const t1 = db.transaction(async (tx) => {
      await lock(tx, key);
      t1Holds.resolve();
      await t1MayEnd.promise;
    });
    await t1Holds.promise;
    try {
      let failure: { code?: string; message?: string } | undefined;
      try {
        await db.transaction(async (tx) => {
          await tx.execute(sql`set local lock_timeout = '150ms'`);
          await lock(tx, key);
        });
      } catch (error) {
        let current = error as { cause?: unknown; code?: string; message?: string };
        while (current.cause) current = current.cause as typeof current;
        failure = current;
      }
      expect(failure?.code).toBe("55P03"); // lock_not_available
      expect(failure?.message).toMatch(/lock timeout/);
      expect(await isHeldByAnother(key)).toBe(true); // t1 still holds it
    } finally {
      t1MayEnd.resolve();
    }
    await t1;
    expect(await isHeldByAnother(key)).toBe(false);
  });

  it("SET LOCAL is gone after the transaction, so the next user of the pooled connection waits normally", async () => {
    const oneConnection = clones.pool(database, "runtime", 1);
    try {
      const local = drizzle({ client: oneConnection });
      await local.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '150ms'`);
      });
      const next = await local.transaction(async (tx) => tx.execute(sql`show lock_timeout`));
      expect(next.rows[0]).toEqual({ lock_timeout: "0" });
    } finally {
      await oneConnection.end();
    }
  });

  it("CONTROL: a plain SET (session level) leaks to the next user of the pooled connection", async () => {
    const oneConnection = clones.pool(database, "runtime", 1);
    try {
      const local = drizzle({ client: oneConnection });
      await local.transaction(async (tx) => {
        await tx.execute(sql`set lock_timeout = '123ms'`);
      });
      const next = await local.transaction(async (tx) => tx.execute(sql`show lock_timeout`));
      expect(next.rows[0]).toEqual({ lock_timeout: "123ms" });
    } finally {
      await oneConnection.end();
    }
  });
});

// Creating and force-dropping a database takes a second or more when every workspace's tests run at once,
// so this group gets the same generous timeout as the other groups that create databases.
describe("7. no leaked connections", { timeout: 120_000 }, () => {
  it("a pool that ran failing and rolled-back transactions has no checked-out client afterwards", async () => {
    const local = clones.pool(database, "runtime", 2);
    const drizzleLocal = drizzle({ client: local });
    try {
      await drizzleLocal.transaction(async (tx) => tx.execute(sql`select 1`));
      await drizzleLocal
        .transaction(async () => {
          throw new Error("fails inside the callback");
        })
        .catch(() => undefined);
      await drizzleLocal
        .transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          tx.rollback();
        })
        .catch(() => undefined);
      await drizzleLocal
        .transaction(async (tx) => tx.execute(sql`select * from no_such_table`))
        .catch(() => undefined);
      expect(local.totalCount).toBe(local.idleCount); // every client went back to the pool
      expect(local.waitingCount).toBe(0);
    } finally {
      await local.end();
    }
  });

  it("after a pool is ended, the server shows no connection from it", async () => {
    const local = clones.pool(database, "runtime", 3);
    await Promise.all([1, 2, 3].map((n) => local.query("select $1::int", [n])));
    const opened = local.totalCount; // how many connections this pool really holds
    expect(opened).toBeGreaterThan(0);
    const before = await openConnections(database.name);
    await local.end();
    const after = await openConnections(database.name);
    expect(before - after).toBe(opened); // all of them, and only them, are gone
  });

  it("CONTROL: a client that is never ended is reported as a leak, and the helper that finishes the tests fails", async () => {
    const tracker = trackClones(template);
    const throwaway = await tracker.create();
    const leaked = await throwaway.connect();
    leaked.on("error", () => undefined); // dropping the database later ends this connection by force
    expect(await openConnections(throwaway.name)).toBe(1);
    await expect(tracker.finish()).rejects.toThrow(
      /Leaked connections after the tests: .*1 open connection/,
    );
  });
});
