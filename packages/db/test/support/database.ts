import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

// Test helper (not library code): it is allowed to read the environment, packages/db itself is not.
// Tests that need PostgreSQL call these helpers and FAIL LOUDLY when the database is unreachable.
// There is no skip and no fallback, because a skipped database test looks like a pass (ADR 0008 rule 5).

const ENV_VARIABLE = "MIGRATION_DATABASE_URL";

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
 * The URL of the role that may create and drop databases and change schemas. Until step c2 creates the
 * real roles this is the development user from `.env` (see .env.example). In CI it comes from the workflow.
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
        "Copy .env.example to .env (see docs/local-development.md). These tests need a real PostgreSQL and do not skip.",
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
  const name = `${SPIKE_DATABASE_PREFIX}${randomBytes(6).toString("hex")}`;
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
