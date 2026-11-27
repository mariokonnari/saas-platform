import { randomBytes } from "node:crypto";
import pg from "pg";
import { bootstrapRoles, applyDatabaseAccess } from "../../src/roles/bootstrap.js";
import { ROLE_NAMES } from "../../src/roles/names.js";
import { HarnessError, PER_FILE_CONNECTIONS } from "./budget.js";
import { adminUrl, findLeaks, urlForDatabase, type LeakCheckOptions } from "./database.js";
import { requireBuiltOps, roleUrlsFor, runOps } from "./ops-cli.js";

// The test database harness of ADR 0008 (step c2, decisions D3 to D5). In words:
//   once per test run (per workspace): build a TEMPLATE database with the real `ops migrate`;
//   once per test file:               make a CLONE of it, as its own database;
//   the tests connect as the RUNTIME role, setup that changes the schema is done as the MIGRATION role;
//   at the end of the file and of the run: drop what was made, and at the start, sweep what a crash left.
//
// Why a run's template cannot collide with another run's. Every name carries the run id, which holds the
// start time and 24 random bits (`saas_tpl_<time>_<rand>`, clones `saas_test_<time>_<rand>_<rand>`). Two runs
// at once, for instance two workspaces, therefore build two templates with two names and never touch each
// other's. They share only the roles (created idempotently, in one transaction under a lock per database) and
// the server's connection budget, which is the documented limit: each run computes its own cap, so two runs
// together can exceed the server. The sweep only drops what is older than an hour and has no session.

export const TEMPLATE_PREFIX = "saas_tpl_";
export const CLONE_PREFIX = "saas_test_";
/** `saas_tpl_<time36>_<6 hex>` for a template, `saas_test_<time36>_<6 hex>_<8 hex>` for a clone. */
const HARNESS_NAME = /^saas_(?:tpl|test)_([a-z0-9]+)_[0-9a-f]{6}(?:_[0-9a-f]{8})?$/;
const RUN_ID = /^[a-z0-9]+_[0-9a-f]{6}$/;

export type Role = "runtime" | "migration" | "erasure" | "admin";

export interface TemplateInfo {
  name: string;
  runId: string;
}

export interface CloneDatabase {
  name: string;
  /**
   * The connection strings of this clone. Tests use `runtime`, which is also the default of `connect`;
   * `migration` is for setup that changes the schema; `erasure` is only for the tests that show it reaches
   * nothing; `admin` (the superuser) is for the harness's own checks.
   */
  url: Record<Role, string>;
  /** Opens a client on this clone as `role`, the runtime role unless asked otherwise. The caller ends it. */
  connect(role?: Role): Promise<pg.Client>;
  drop(): Promise<void>;
}

export function newRunId(now = Date.now()): string {
  return `${now.toString(36)}_${randomBytes(3).toString("hex")}`;
}

/** Throws unless the name is a database this harness made: it never drops `saas_dev`, a spike database or anything else. */
export function assertHarnessDatabase(name: string | undefined): asserts name is string {
  if (name === undefined || !HARNESS_NAME.test(name)) {
    throw new Error(
      `Refusing "${name ?? ""}": only saas_tpl_* and saas_test_* databases of the harness are dropped.`,
    );
  }
}

/** When the run that made this database started, read back from its name, or undefined for any other name. */
export function startedAt(name: string): number | undefined {
  const match = HARNESS_NAME.exec(name);
  if (!match) return undefined;
  const time = Number.parseInt(match[1]!, 36);
  return Number.isFinite(time) ? time : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// The bootstrap lock (data foundation sub-step 7, decision D5, landing row "Make the bootstrap safe for concurrent
// runs", found in step c2, note N94).
//
// The problem. Every run builds its own template database, and `bootstrapRoles` sets the three roles. Roles belong to
// the SERVER, not to a database, so two runs at once change the same three rows of pg_authid, and PostgreSQL answers
// the loser with "tuple concurrently updated". `bootstrapRoles` already holds an advisory lock, but a transaction-level
// one, and advisory locks are per DATABASE: two runs have two template databases, so they take two different locks
// and never see each other.
//
// The fix. One lock on ONE database that every run shares and nobody drops: `postgres`, which exists on every server.
// It is a SESSION-level lock taken on a client of its own, opened for this and nothing else, and closed in `finally`:
// ending the session releases it, even if the process is killed (the server notices the dead connection), so a crashed
// run cannot hold it for ever.
//
// Why this does not break the scan against session-level advisory locks (tools/src/policy/db-sql-rules.ts, note N123):
// that scan covers packages/db/src and packages/db/drizzle, the code that ships. A session lock is banned there
// because on a POOLED connection it outlives the transaction and stays on a connection the next caller reuses
// (note N59). Here there is no pool: the connection is dedicated, and it is closed, not returned. The harness is test
// support, outside the scan, and a second test (tools/test/db-sql-rules.test.ts) holds that this is the ONLY session
// lock of test support besides the spike's own evidence of N59.
// ---------------------------------------------------------------------------------------------------------------

/** The database that holds the lock. Advisory locks are per database, so every run must use the same one. */
export const BOOTSTRAP_LOCK_DATABASE = "postgres";
/** The text the lock key is hashed from. */
export const BOOTSTRAP_LOCK_NAME = "saas-platform:harness-bootstrap";
/** Longer than any bootstrap takes even with several runs queued, short enough that a stuck holder is an error. */
const BOOTSTRAP_LOCK_WAIT_MS = 120_000;

/**
 * Runs `run` while holding the bootstrap lock. Used by `buildTemplate` around the role statements, and by nothing
 * else. Waits at most `waitMs` for the lock, then fails with a message instead of hanging (`lock_timeout` is given
 * to the connection at start, so no `SET` statement is needed).
 */
export async function withBootstrapLock<T>(
  run: () => Promise<T>,
  waitMs = BOOTSTRAP_LOCK_WAIT_MS,
): Promise<T> {
  const client = new pg.Client({
    connectionString: urlForDatabase(BOOTSTRAP_LOCK_DATABASE),
    options: `-c lock_timeout=${waitMs}`,
  });
  await client.connect();
  try {
    try {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [BOOTSTRAP_LOCK_NAME]);
    } catch (error) {
      if ((error as { code?: string }).code === "55P03") {
        throw new HarnessError(
          `waited ${waitMs / 1000} s for the bootstrap lock on database "${BOOTSTRAP_LOCK_DATABASE}": another test run holds it, or one died while holding it (a dead session would have released it)`,
        );
      }
      throw error;
    }
    return await run();
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function withAdmin<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/**
 * Builds the template of a run: an empty database, the three roles and their access (the same idempotent
 * function `ops bootstrap` runs), then the REAL `ops migrate` as a child process under the migration role,
 * which applies the reviewed migrations, installs pg-boss and grants the runtime role. Connections to the
 * template are then switched off, because PostgreSQL clones a database only while nobody is connected to it.
 * Refuses to start when apps/ops is not built, or is older than its sources (decision D4).
 */
export async function buildTemplate(runId: string): Promise<TemplateInfo> {
  if (!RUN_ID.test(runId)) throw new Error(`not a run id: ${runId}`);
  requireBuiltOps();
  const name = `${TEMPLATE_PREFIX}${runId}`;
  assertHarnessDatabase(name);
  await withAdmin((admin) => admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`));
  try {
    const urls = roleUrlsFor(name);
    // The role statements are the only part that touches the server's roles: one run at a time (see above).
    await withBootstrapLock(() =>
      bootstrapRoles({
        adminUrl: urlForDatabase(name),
        runtimeUrl: urls.runtime,
        migrationUrl: urls.migration,
        erasureUrl: urls.erasure,
      }),
    );
    const migrate = await runOps(["migrate"], { MIGRATION_DATABASE_URL: urls.migration });
    if (migrate.code !== 0) {
      throw new HarnessError(
        `ops migrate failed while building the template (exit ${migrate.code}): ${(migrate.stderr || migrate.stdout).trim()}`,
      );
    }
    await withAdmin((admin) =>
      admin.query(`ALTER DATABASE ${admin.escapeIdentifier(name)} WITH ALLOW_CONNECTIONS false`),
    );
  } catch (error) {
    await withAdmin((admin) =>
      admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(name)} WITH (FORCE)`),
    ).catch(() => undefined);
    throw error;
  }
  return { name, runId };
}

/**
 * One clone of the template, as its own database. PostgreSQL does not copy the access list of a database
 * when it clones one, so the CONNECT grants are applied again here (the schema-level grants live inside the
 * template and come along).
 */
export async function createClone(template: TemplateInfo): Promise<CloneDatabase> {
  assertHarnessDatabase(template.name);
  const name = `${CLONE_PREFIX}${template.runId}_${randomBytes(4).toString("hex")}`;
  assertHarnessDatabase(name);
  await withAdmin(async (admin) => {
    await admin.query(
      `CREATE DATABASE ${admin.escapeIdentifier(name)} TEMPLATE ${admin.escapeIdentifier(template.name)}`,
    );
    try {
      await applyDatabaseAccess(admin, name, ROLE_NAMES);
    } catch (error) {
      await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(name)} WITH (FORCE)`);
      throw error;
    }
  });
  const roles = roleUrlsFor(name);
  const url: Record<Role, string> = {
    runtime: roles.runtime,
    migration: roles.migration,
    erasure: roles.erasure,
    admin: urlForDatabase(name),
  };
  return {
    name,
    url,
    async connect(role: Role = "runtime") {
      const client = new pg.Client({ connectionString: url[role] });
      await client.connect();
      return client;
    },
    async drop() {
      await dropDatabase(name);
    },
  };
}

export async function dropDatabase(name: string): Promise<void> {
  assertHarnessDatabase(name);
  await withAdmin((admin) =>
    admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(name)} WITH (FORCE)`),
  );
}

export async function databaseExists(name: string): Promise<boolean> {
  return withAdmin(async (admin) => {
    const result = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    return result.rowCount === 1;
  });
}

/**
 * Drops harness databases that a killed or hung run left behind: older than `maxAgeMs` and with no open
 * session. A database that is younger, that anyone is connected to, or whose name is not a harness name is
 * never touched. Returns the names it dropped.
 *
 * The drop has NO `FORCE` (the test-reliability branch, note N292; the throwaway sweep's fix, N288): the listing is
 * already stale when the drop runs (another run's global setup, or the browser suite's, may sweep at the same time),
 * so a database listed with no session can have gained one since. PostgreSQL then refuses the drop (55006, object in
 * use) and the sweep skips it, instead of ending that session. `beforeDrop` is a seam for the test of that window.
 */
export async function sweepStaleDatabases(
  maxAgeMs = 60 * 60 * 1000,
  now = Date.now(),
  { beforeDrop }: { beforeDrop?: (name: string) => Promise<void> } = {},
): Promise<string[]> {
  return withAdmin(async (admin) => {
    const listed = await admin.query<{ datname: string; sessions: number }>(
      `SELECT d.datname, (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname = d.datname) AS sessions
         FROM pg_database d WHERE d.datname ~ '^saas_(tpl|test)_'`,
    );
    const dropped: string[] = [];
    for (const { datname, sessions } of listed.rows) {
      const started = startedAt(datname);
      if (started === undefined || sessions > 0 || now - started < maxAgeMs) continue;
      assertHarnessDatabase(datname);
      await beforeDrop?.(datname);
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(datname)}`);
      } catch (error) {
        // Somebody connected after the listing: theirs now, not stale. Any other error is a real one.
        if ((error as { code?: unknown }).code === "55006") continue;
        throw error;
      }
      dropped.push(datname);
    }
    return dropped;
  });
}

/** The clones of one run, by its id (never by a name): the browser suite's seed and rate-limit reads find its one clone this way. */
export async function runClones(runId: string): Promise<string[]> {
  if (!RUN_ID.test(runId)) throw new Error(`not a run id: ${runId}`);
  return withAdmin(async (admin) => {
    const listed = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname ~ $1 ORDER BY datname",
      [`^saas_test_${runId}_[0-9a-f]{8}$`],
    );
    return listed.rows.map(({ datname }) => {
      assertHarnessDatabase(datname);
      return datname;
    });
  });
}

/** Drops the template and every clone of one run, at the end of the run. Returns the names it dropped. */
export async function dropRunDatabases(runId: string): Promise<string[]> {
  if (!RUN_ID.test(runId)) throw new Error(`not a run id: ${runId}`);
  return withAdmin(async (admin) => {
    const listed = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname ~ $1 ORDER BY datname",
      [`^saas_(tpl|test)_${runId}(_[0-9a-f]{8})?$`],
    );
    const dropped: string[] = [];
    for (const { datname } of listed.rows) {
      assertHarnessDatabase(datname);
      await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(datname)} WITH (FORCE)`);
      dropped.push(datname);
    }
    return dropped;
  });
}

/**
 * The clones of one test file. `finish()` first closes the pools it handed out, then checks that no connection
 * to any clone is still open (the shared check of database.ts, which looks again for a session that is still on
 * its way out), then drops the clones (even when the check fails). Dropping with FORCE would hide a leaked
 * connection, so the check comes first: "no leaked connections after the tests" is a test, not a hope.
 *
 * A file may hold at most PER_FILE_CONNECTIONS connections at once: this is what the cap of the harness
 * (`maxWorkers`, computed in budget.ts) multiplies. `pool` and `reserve` enforce it, so a test that opens a
 * bigger pool fails with a message instead of quietly breaking the budget. The budget counts connections
 * held AT ONCE: `reserve` returns the function that gives its share back (a pool gives it back when it is
 * ended), so a file whose tests each open and close their pools is not charged for all of them together.
 */
export function trackClones(template: TemplateInfo, options: LeakCheckOptions = {}) {
  const clones: CloneDatabase[] = [];
  const pools: pg.Pool[] = [];
  // The clone's admin connection while it is made, and the leak check, are short but real.
  let reserved = 2;
  function reserve(connections: number, what: string): () => void {
    if (reserved + connections > PER_FILE_CONNECTIONS) {
      throw new HarnessError(
        `${what} would bring this test file to ${reserved + connections} connections, over the budget of ${PER_FILE_CONNECTIONS} per file. Use smaller pools.`,
      );
    }
    reserved += connections;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      reserved -= connections;
    };
  }
  return {
    async create(): Promise<CloneDatabase> {
      const clone = await createClone(template);
      clones.push(clone);
      return clone;
    },
    reserve,
    /**
     * A pool on a clone, as the runtime role unless asked otherwise, counted against the file's budget until
     * it is ended.
     */
    pool(clone: CloneDatabase, role: Role = "runtime", max = 4): pg.Pool {
      const give = reserve(max, `a pool of ${max}`);
      const pool = new pg.Pool({ connectionString: clone.url[role], max });
      const end = pool.end.bind(pool) as () => Promise<void>;
      pool.end = (async () => {
        give();
        // pg's Pool.end() resolves as soon as it has asked every client to close: it drops them from its list and
        // calls client.end() without waiting, so the sockets are still open and the server still lists the sessions
        // (measured: with a pool of 12, in most rounds, for up to about 60 ms). The pool emits "remove" once per
        // client when that client's socket has closed, so end() here resolves when all of them have.
        let pending = pool.totalCount;
        const closed = new Promise<void>((resolve) => {
          if (pending === 0) resolve();
          pool.on("remove", () => {
            pending -= 1;
            if (pending <= 0) resolve();
          });
        });
        await end();
        await closed;
      }) as typeof pool.end;
      pools.push(pool);
      return pool;
    },
    async finish(): Promise<void> {
      try {
        await Promise.all(pools.splice(0).map((pool) => pool.end().catch(() => undefined)));
        const leaks = await findLeaks(
          clones.map((clone) => clone.name),
          options,
        );
        if (leaks.length > 0)
          throw new Error(`Leaked connections after the tests: ${leaks.join("; ")}`);
      } finally {
        await Promise.all(clones.splice(0).map((clone) => clone.drop()));
      }
    },
  };
}
