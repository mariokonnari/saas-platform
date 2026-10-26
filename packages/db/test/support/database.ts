import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

// Test helper (not library code): it is allowed to read the environment, packages/db itself is not.
// Tests that need PostgreSQL call these helpers and FAIL LOUDLY when the database is unreachable.
// There is no skip and no fallback, because a skipped database test looks like a pass (ADR 0008 rule 5).

const ENV_VARIABLE = "ADMIN_DATABASE_URL";

/** The repository root: the first folder above this file that holds pnpm-workspace.yaml (works from src and dist). */
function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`pnpm-workspace.yaml not found above ${import.meta.url}`);
    dir = parent;
  }
  return dir;
}
const repoRoot = findRepoRoot();

/** Prefix of every database the spike creates. The migrate command and the drop helper refuse any other. */
export const SPIKE_DATABASE_PREFIX = "spike_";

/**
 * The URL of the admin credential: the role that may create and drop databases and roles (register row 20).
 * It is the server's superuser from `.env` locally (see .env.example) and the service's user in CI, where it
 * comes from the workflow. Only test support and `ops bootstrap` read it; the roles of the application do not.
 */
export function adminUrl(): string {
  if (!process.env[ENV_VARIABLE]) {
    try {
      process.loadEnvFile(path.join(repoRoot, ".env"));
    } catch {
      // No .env file: the check below explains what to do.
    }
  }
  const url = process.env[ENV_VARIABLE];
  if (!url) {
    throw new Error(
      `${ENV_VARIABLE} is not set and no .env file was found at the repository root. ` +
        "Copy .env.example to .env, or add its ADMIN_DATABASE_URL and role URLs to your existing .env (see docs/local-development.md). " +
        "These tests need a real PostgreSQL and do not skip.",
    );
  }
  return url;
}

/** The same server, another database. */
export function urlForDatabase(databaseName: string, base: string = adminUrl()): string {
  const url = new URL(base);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function describeTarget(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname}:${parsed.port || "5432"} as ${decodeURIComponent(parsed.username)}`;
}

/** Connects once and returns the server version, or throws a message that says how to fix it. */
export async function requireDatabase(): Promise<string> {
  const url = adminUrl();
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    const result = await client.query<{ server_version: string }>("SHOW server_version");
    return result.rows[0]!.server_version;
  } catch (error) {
    throw new Error(
      `PostgreSQL is not reachable at ${describeTarget(url)}: ${(error as Error).message}. ` +
        "Start it with `docker compose up -d --wait` (see docs/local-development.md). " +
        "These tests need a real PostgreSQL and do not skip.",
      { cause: error },
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Throws unless the name is a throwaway database: the prefix, then lowercase letters, digits and underscores. */
export function assertSpikeDatabaseName(name: string | undefined): asserts name is string {
  if (name === undefined || !new RegExp(`^${SPIKE_DATABASE_PREFIX}[a-z0-9_]+$`).test(name)) {
    throw new Error(
      `Refusing "${name ?? ""}": only ${SPIKE_DATABASE_PREFIX}* databases are throwaway.`,
    );
  }
}

export interface ThrowawayDatabase {
  name: string;
  url: string;
  /** Opens a client on this database. The caller ends it. */
  connect(): Promise<pg.Client>;
  drop(): Promise<void>;
}

/** Creates an empty database that exists only for one test file, and returns the way to drop it. */
export async function createThrowawayDatabase(): Promise<ThrowawayDatabase> {
  await requireDatabase();
  await sweepOnce();
  // The creation time is part of the name (base 36), so a database left behind by a killed run can be recognised as stale.
  const name = `${SPIKE_DATABASE_PREFIX}${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  assertSpikeDatabaseName(name);
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`); // the name is generated above: letters and digits only
  } finally {
    await admin.end();
  }
  const url = urlForDatabase(name);
  return {
    name,
    url,
    async connect() {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      return client;
    },
    async drop() {
      await dropDatabase(name);
    },
  };
}

export async function dropDatabase(name: string): Promise<void> {
  assertSpikeDatabaseName(name);
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

/** True if a database with this name exists on the server. */
export async function databaseExists(name: string): Promise<boolean> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    const result = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    return result.rowCount === 1;
  } finally {
    await admin.end();
  }
}

/** Prefix of every role the spike creates. Roles belong to the whole server, not to one database. */
export const SPIKE_ROLE_PREFIX = "spike_role_";

export function assertSpikeRoleName(name: string | undefined): asserts name is string {
  if (name === undefined || !new RegExp(`^${SPIKE_ROLE_PREFIX}[a-z0-9]+_[0-9a-f]{8}$`).test(name)) {
    throw new Error(
      `Refusing role "${name ?? ""}": only ${SPIKE_ROLE_PREFIX}* roles are throwaway.`,
    );
  }
}

export interface ThrowawayRole {
  name: string;
  /** The connection string of this role for a database. The password is fake and only ever local. */
  urlFor(database: Pick<ThrowawayDatabase, "url">): string;
}

/**
 * Creates a login role that stands in for a restricted runtime role: not a superuser, no CREATEDB, no
 * CREATEROLE, and no privilege on anything until a test grants it. The real roles arrive in step c2.
 */
export async function createThrowawayRole(): Promise<ThrowawayRole> {
  const name = `${SPIKE_ROLE_PREFIX}${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  assertSpikeRoleName(name);
  const password = "fake-not-a-secret";
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    await admin.query(
      `CREATE ROLE ${name} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
    );
  } finally {
    await admin.end();
  }
  return {
    name,
    urlFor(database) {
      const url = new URL(database.url);
      url.username = name;
      url.password = password;
      return url.toString();
    },
  };
}

/** Drops a throwaway role. The databases it has privileges in must be dropped first. */
export async function dropRole(name: string): Promise<void> {
  assertSpikeRoleName(name);
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    await admin.query(`DROP ROLE IF EXISTS ${name}`);
  } finally {
    await admin.end();
  }
}

/** How many client connections are open to a database right now (the admin connection is not counted). */
export async function openConnections(name: string): Promise<number> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    const result = await admin.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND backend_type = 'client backend' AND pid <> pg_backend_pid()",
      [name],
    );
    return result.rows[0].n as number;
  } finally {
    await admin.end();
  }
}

/** How many times the leak check looks before it calls a session a leak. A count, never a sleep. */
export const LEAK_POLLS = 100;

export interface LeakCheckOptions {
  /** At most this many looks (default `LEAK_POLLS`). */
  polls?: number;
  /**
   * Called after a look that still found a session and before the next look, with the number of that look
   * (1 for the first). A test uses it to end a client at a known poll, so the check can be shown to wait for a
   * session that goes away and to give up on one that does not, without a clock.
   */
  onPoll?: (poll: number) => void | Promise<void>;
}

interface Session {
  pid: number;
  state: string | null;
  applicationName: string;
  lastQuery: string;
  clientPort: number | null;
  ageMs: number | null;
  inStateMs: number | null;
}

/** The client sessions of these databases as the server lists them, from one short-lived admin connection. */
async function listSessions(names: string[]): Promise<Map<string, Session[]>> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    const result = await admin.query(
      `SELECT datname, pid, state, application_name, left(query, 120) AS last_query, client_port,
              round(extract(epoch FROM now() - backend_start) * 1000)::int AS age_ms,
              round(extract(epoch FROM now() - state_change) * 1000)::int AS in_state_ms
         FROM pg_stat_activity
        WHERE datname = ANY($1::text[]) AND backend_type = 'client backend' AND pid <> pg_backend_pid()
        ORDER BY datname, pid`,
      [names],
    );
    const byDatabase = new Map<string, Session[]>();
    for (const row of result.rows) {
      const session: Session = {
        pid: row.pid,
        state: row.state,
        applicationName: row.application_name,
        lastQuery: row.last_query,
        clientPort: row.client_port,
        ageMs: row.age_ms,
        inStateMs: row.in_state_ms,
      };
      byDatabase.set(row.datname, [...(byDatabase.get(row.datname) ?? []), session]);
    }
    return byDatabase;
  } finally {
    await admin.end();
  }
}

const describeSession = (s: Session): string =>
  `pid ${s.pid}, state ${s.state ?? "unknown"}, application_name "${s.applicationName}", last query "${s.lastQuery}", ` +
  `backend age ${s.ageMs ?? "?"} ms, ${s.inStateMs ?? "?"} ms in this state, client port ${s.clientPort ?? "?"}`;

/**
 * The shared leak check of the harness and of the spike tracker: one line per database that still has a client
 * session, or an empty list. A client that has closed its socket is not gone from the server the same instant
 * (the backend is still on its way out for a few milliseconds, and for longer when the server is busy), so a
 * session found on the first look is looked for again, at most `polls` times in all, and is a leak only if it is
 * still listed after the last look. Each line says what the session is, so a failure explains itself. When a
 * session needed more than one look and then went away, a warning says so, which keeps the race visible.
 */
export async function findLeaks(
  names: string[],
  options: LeakCheckOptions = {},
): Promise<string[]> {
  const polls = options.polls ?? LEAK_POLLS;
  if (names.length === 0) return [];
  let sessions = new Map<string, Session[]>();
  for (let poll = 1; poll <= polls; poll++) {
    sessions = await listSessions(names);
    if (sessions.size === 0) {
      if (poll > 1) {
        console.warn(
          `harness: a session was still listed on look ${poll - 1} and was gone on look ${poll}: the server had not finished closing a connection the client had already closed (a teardown race, note N94).`,
        );
      }
      return [];
    }
    if (poll < polls) await options.onPoll?.(poll);
  }
  return [...sessions].map(
    ([name, rows]) =>
      `${name}: ${rows.length} open connection(s), still listed after ${polls} look(s): ${rows.map(describeSession).join("; ")}`,
  );
}

/**
 * The throwaway databases of one test file. `finish()` first checks that no connection to any of them is
 * still open, then drops them (even when the check fails). Dropping with FORCE would hide a leaked
 * connection, so the check comes first: "no leaked connections after the tests" is a test, not a hope.
 */
export function trackThrowawayDatabases(options: LeakCheckOptions = {}) {
  const created: ThrowawayDatabase[] = [];
  const roles: ThrowawayRole[] = [];
  return {
    async create(): Promise<ThrowawayDatabase> {
      const database = await createThrowawayDatabase();
      created.push(database);
      return database;
    },
    /** A throwaway role, dropped by `finish()` after the databases it has privileges in. */
    async createRole(): Promise<ThrowawayRole> {
      const role = await createThrowawayRole();
      roles.push(role);
      return role;
    },
    /**
     * Three names for the roles of one bootstrap, none of them created yet. The roles that exist by then are
     * dropped by `finish()`, after the databases. The real names (saas_runtime and so on) are never used
     * where a test changes a role: a test that did would disturb every other test and the development server.
     */
    roleNames(): { runtime: string; migration: string; erasure: string } {
      const make = () => {
        const name = `${SPIKE_ROLE_PREFIX}${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
        assertSpikeRoleName(name);
        roles.push({ name, urlFor: () => "" });
        return name;
      };
      return { runtime: make(), migration: make(), erasure: make() };
    },
    async finish(): Promise<void> {
      try {
        const leaks = await findLeaks(
          created.map((database) => database.name),
          options,
        );
        if (leaks.length > 0)
          throw new Error(`Leaked connections after the tests: ${leaks.join("; ")}`);
      } finally {
        await Promise.all(created.map((database) => database.drop()));
        // One at a time: dropping several roles at once makes PostgreSQL fail with "tuple concurrently deleted".
        for (const role of roles) await dropRole(role.name);
      }
    },
  };
}

/** When a throwaway database was created, read back from its name, or undefined for any other name. */
export function createdAt(name: string): number | undefined {
  const match = new RegExp(`^${SPIKE_DATABASE_PREFIX}([a-z0-9]+)_[0-9a-f]{8}$`).exec(name);
  if (!match) return undefined;
  const time = Number.parseInt(match[1]!, 36);
  return Number.isFinite(time) ? time : undefined;
}

/**
 * Drops throwaway databases that a killed or hung run left behind: older than `maxAgeMs`, and with no open
 * session. A database whose age cannot be read, or that anyone is connected to, is never touched.
 * Returns the names it dropped.
 */
export async function dropStaleThrowawayDatabases(
  maxAgeMs = 60 * 60 * 1000,
  now = Date.now(),
): Promise<string[]> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  const dropped: string[] = [];
  try {
    const listed = await admin.query<{ datname: string; sessions: number }>(
      `SELECT d.datname, (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname = d.datname) AS sessions
         FROM pg_database d WHERE d.datname ~ '^spike_'`,
    );
    for (const { datname, sessions } of listed.rows) {
      const created = createdAt(datname);
      if (created === undefined || sessions > 0 || now - created < maxAgeMs) continue;
      assertSpikeDatabaseName(datname);
      await admin.query(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
      dropped.push(datname);
    }
  } finally {
    await admin.end();
  }
  return dropped;
}

let swept = false;
/** Once per test process, so the first database a test file creates also cleans up after earlier runs. */
async function sweepOnce(): Promise<void> {
  if (swept) return;
  swept = true;
  await dropStaleThrowawayDatabases();
  await dropStaleThrowawayRoles();
}

/**
 * Drops throwaway roles that a killed run left behind, older than `maxAgeMs`. A role that still has
 * privileges in a database that exists cannot be dropped, and is left alone. Returns the names it dropped.
 */
export async function dropStaleThrowawayRoles(
  maxAgeMs = 60 * 60 * 1000,
  now = Date.now(),
): Promise<string[]> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  const dropped: string[] = [];
  try {
    const listed = await admin.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname ~ '^${SPIKE_ROLE_PREFIX}'`,
    );
    for (const { rolname } of listed.rows) {
      const match = new RegExp(`^${SPIKE_ROLE_PREFIX}([a-z0-9]+)_[0-9a-f]{8}$`).exec(rolname);
      const created = match ? Number.parseInt(match[1]!, 36) : Number.NaN;
      if (!Number.isFinite(created) || now - created < maxAgeMs) continue;
      try {
        await admin.query(`DROP ROLE IF EXISTS ${rolname}`);
        dropped.push(rolname);
      } catch {
        // Still referenced by a database that exists: its own database will be swept first next time.
      }
    }
  } finally {
    await admin.end();
  }
  return dropped;
}
