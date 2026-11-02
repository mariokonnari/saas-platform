import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { bootstrapRoles } from "../src/roles/bootstrap.js";
import {
  adminUrl,
  createThrowawayDatabase,
  trackThrowawayDatabases,
  urlForDatabase,
} from "./support/database.js";
import {
  BOOTSTRAP_LOCK_DATABASE,
  BOOTSTRAP_LOCK_NAME,
  buildTemplate,
  dropRunDatabases,
  newRunId,
  withBootstrapLock,
} from "./support/harness.js";

// THE BOOTSTRAP LOCK (data foundation sub-step 7, decision D5, landing row "Make the bootstrap safe for concurrent
// runs", note N94). Two test runs on one server each build a template and bootstrap the same three ROLES, which belong
// to the server and not to a database. Without a lock they update the same rows of pg_authid and the loser gets
// "tuple concurrently updated". `bootstrapRoles` retries four times, so up to four together always finish and the
// fifth fails (measured, note N140); the lock removes the dependence on that bound.
//
// What is shown here, each with a control:
//   1. the lock is a SESSION-level advisory lock on the database `postgres`, held while `run` runs, and on no other
//      database (advisory locks are per database, so every run must use the same one);
//   2. two callers are serialized: the second waits for the first, and goes on when it is released;
//   3. the lock is released when `run` returns and when it throws, and a waiter that gives up says so;
//   4. the harness's own template build waits for it (so the lock is really around the role statements);
//   5. eight bootstraps started together, ten rounds, none fails. Eight is above the retry bound of four, so without
//      the lock about half of them fail in EVERY round (measured: 40 of 80); with it, none.
// The role names are private to this file (as in roles.test.ts): the real saas_* roles of the other tests are never
// touched. The passwords are made now and never written down (CLAUDE.md rule 15).

const SLOW = { timeout: 300_000 };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The tracker is used for the private ROLE NAMES only (it drops the roles at the end). The databases of the rounds are
// made and dropped here, untracked: the tracker remembers every database it ever created, and its leak check at the
// end opens one connection for each of them at once, which for 200 databases is "too many clients already".
const databases = trackThrowawayDatabases();
afterAll(() => databases.finish(), 120_000);

/** Asks, from a session on `database`, whether the bootstrap lock is free; takes it and gives it back when it is. */
async function lockIsFreeOn(database: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: urlForDatabase(database) });
  await client.connect();
  try {
    const { rows } = await client.query<{ got: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS got",
      [BOOTSTRAP_LOCK_NAME],
    );
    if (rows[0]!.got)
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [BOOTSTRAP_LOCK_NAME]);
    return rows[0]!.got;
  } finally {
    await client.end();
  }
}

/**
 * How many callers are WAITING for the bootstrap lock right now: ungranted advisory-lock requests on the database
 * that holds it, read from pg_locks. A test that says "this call is waiting" proves it with this, not with a pause: a
 * pause proves nothing when the work takes longer than the pause anyway.
 */
async function waitersForTheLock(): Promise<number> {
  const client = new pg.Client({ connectionString: urlForDatabase("postgres") });
  await client.connect();
  try {
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = 'postgres')`,
    );
    return rows[0]!.n;
  } finally {
    await client.end();
  }
}

/** Waits until `count` callers are waiting for the lock, or fails after `timeoutMs`. */
async function untilWaiting(count: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((await waitersForTheLock()) < count) {
    if (Date.now() > deadline)
      throw new Error(
        `nobody is waiting for the bootstrap lock (wanted ${count}) after ${timeoutMs} ms`,
      );
    await pause(50);
  }
}

/** A promise that a test resolves by hand, to hold the lock for exactly as long as it wants. */
function latch() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

describe("the bootstrap lock", SLOW, () => {
  it("[lock] is a session lock on the database postgres, held while run runs, and on no other database", async () => {
    expect(BOOTSTRAP_LOCK_DATABASE).toBe("postgres");
    expect(await lockIsFreeOn("postgres")).toBe(true); // the control: nobody holds it before
    let duringOnPostgres: boolean | undefined;
    let duringOnOther: boolean | undefined;
    await withBootstrapLock(async () => {
      duringOnPostgres = await lockIsFreeOn("postgres");
      duringOnOther = await lockIsFreeOn("template1"); // another database of the same server
    });
    expect(duringOnPostgres).toBe(false); // held, on postgres
    expect(duringOnOther).toBe(true); // and a lock of another database is unaffected: it is per database
    expect(await lockIsFreeOn("postgres")).toBe(true); // released afterwards
  });

  it("[lock] two callers are serialized: the second waits for the first and goes on when it is released", async () => {
    const events: string[] = [];
    const firstHasIt = latch();
    const letFirstGo = latch();
    const first = withBootstrapLock(async () => {
      events.push("first has the lock");
      firstHasIt.open();
      await letFirstGo.opened;
      events.push("first is done");
    });
    let second: Promise<void> | undefined;
    try {
      await firstHasIt.opened;
      second = withBootstrapLock(async () => {
        events.push("second has the lock");
      });
      await untilWaiting(1); // the second is WAITING, seen in pg_locks, and has not run
      expect(events).toEqual(["first has the lock"]);
    } finally {
      letFirstGo.open(); // always: a failed assertion must not leave the lock held for the tests that follow
    }
    await Promise.all([first, second]);
    expect(events).toEqual(["first has the lock", "first is done", "second has the lock"]);
  });

  it("[lock] is released when run throws, and returns what run returns", async () => {
    await expect(
      withBootstrapLock(async () => {
        throw new Error("the role statements failed");
      }),
    ).rejects.toThrow("the role statements failed");
    expect(await lockIsFreeOn("postgres")).toBe(true);
    expect(await withBootstrapLock(async () => 42)).toBe(42);
    expect(await lockIsFreeOn("postgres")).toBe(true);
  });

  it("[lock] a waiter that gives up says which lock it waited for, and the holder is not disturbed", async () => {
    const holderHasIt = latch();
    const letHolderGo = latch();
    const holder = withBootstrapLock(async () => {
      holderHasIt.open();
      await letHolderGo.opened;
      return "holder finished";
    });
    try {
      await holderHasIt.opened;
      await expect(withBootstrapLock(async () => "never", 400)).rejects.toThrow(
        /bootstrap lock on database "postgres"/,
      );
    } finally {
      letHolderGo.open();
    }
    expect(await holder).toBe("holder finished");
    expect(await lockIsFreeOn("postgres")).toBe(true);
  });

  it("[lock] the harness's own template build waits for the lock: it is around the role statements", async () => {
    const runId = newRunId();
    const holderHasIt = latch();
    const letHolderGo = latch();
    const holder = withBootstrapLock(async () => {
      holderHasIt.open();
      await letHolderGo.opened;
    });
    let build: Promise<Awaited<ReturnType<typeof buildTemplate>>> | undefined;
    try {
      await holderHasIt.opened;
      build = buildTemplate(runId);
      // The build creates its database and then asks for the lock: it shows as a waiter. If buildTemplate did not
      // take the lock, nobody would ever wait and this fails after 20 s.
      await untilWaiting(1);
      letHolderGo.open();
      await holder;
      const template = await build;
      expect(template.runId).toBe(runId);
      expect(await dropRunDatabases(runId)).toContain(template.name);
    } finally {
      // Whatever happened: the lock is released, and a template that was built is not left behind.
      letHolderGo.open();
      await holder.catch(() => undefined);
      if (build) {
        await build.catch(() => undefined);
        await dropRunDatabases(runId).catch(() => undefined);
      }
    }
  });
});

describe("bootstraps started together", SLOW, () => {
  /** The URL of one of the private roles on one database, with a password made now. */
  const roleUrl = (user: string, password: string, database: string) => {
    const url = new URL(adminUrl());
    url.username = user;
    url.password = password;
    url.pathname = `/${database}`;
    return url.toString();
  };

  /** `count` bootstraps of the same three roles, each on a database of its own, started at the same moment. */
  async function round(
    count: number,
    names: { runtime: string; migration: string; erasure: string },
  ) {
    const passwords = {
      runtime: randomBytes(9).toString("hex"),
      migration: randomBytes(9).toString("hex"),
      erasure: randomBytes(9).toString("hex"),
    };
    const created = await Promise.all(
      Array.from({ length: count }, () => createThrowawayDatabase()),
    );
    try {
      const results = await Promise.allSettled(
        created.map((database) =>
          // The same function the harness uses around the role statements of every run.
          withBootstrapLock(() =>
            bootstrapRoles({
              adminUrl: urlForDatabase(database.name),
              runtimeUrl: roleUrl(names.runtime, passwords.runtime, database.name),
              migrationUrl: roleUrl(names.migration, passwords.migration, database.name),
              erasureUrl: roleUrl(names.erasure, passwords.erasure, database.name),
            }),
          ),
        ),
      );
      return results.flatMap((result) =>
        result.status === "rejected" ? [String(result.reason)] : [],
      );
    } finally {
      await Promise.all(created.map((database) => database.drop()));
    }
  }

  it("[lock] four bootstraps together, ten rounds: none fails (the scenario of the landing row)", async () => {
    const names = databases.roleNames();
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect(await round(4, names), `round ${attempt}`).toEqual([]);
    }
  });

  it("[lock] eight bootstraps together, ten rounds: none fails (above the retry bound of four, where half fail without the lock)", async () => {
    const names = databases.roleNames();
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect(await round(8, names), `round ${attempt}`).toEqual([]);
    }
  });
});
