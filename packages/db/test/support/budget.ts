import pg from "pg";
import { adminUrl } from "./database.js";

// The connection budget of the test harness (step c2, decision D3, ADR 0008 rule 8). One PostgreSQL server
// has a fixed number of connections (`max_connections`), and every test file that runs at the same time
// holds some of them: the clone's admin and leak-check connections, the runtime pool, pg-boss's own pool, a
// probe. This module turns the server's limits into the number of test files that may run at once.
//
//   K = floor((max_connections - superuser_reserved_connections - reserved_connections - HEADROOM) / PER_FILE)
//
// PER_FILE is what one file may hold at most: the harness refuses a file that asks for more (`reserve`).
// HEADROOM is kept free for whatever else is connected: the development server, a psql session, pgAdmin.
// Two separate test runs at once on one server are NOT covered: each computes its own K, so together they can
// exceed the server. That is a documented limit, and a server-wide semaphore waits for the data foundation.

/** The connections one test file may hold at once, all pools and probes together. */
export const PER_FILE_CONNECTIONS = 20;
/** Connections kept free for anything that is not a test file. */
export const HEADROOM_CONNECTIONS = 10;

export class HarnessError extends Error {
  override name = "HarnessError";
}

export interface ServerLimits {
  maxConnections: number;
  superuserReserved: number;
  /** `reserved_connections` (PostgreSQL 16 and later): slots kept for a predefined role. 0 when absent. */
  reserved: number;
}

/**
 * How many test files may run at once, for a server with these limits. Throws, with the setting to change, when
 * the server has too few connections for even one file: a harness that quietly ran one file over budget would
 * defeat the point of the cap.
 */
export function connectionBudget(
  limits: ServerLimits,
  perFile = PER_FILE_CONNECTIONS,
  headroom = HEADROOM_CONNECTIONS,
): number {
  const available = limits.maxConnections - limits.superuserReserved - limits.reserved - headroom;
  const files = Math.floor(available / perFile);
  if (files < 1) {
    throw new HarnessError(
      `max_connections is ${limits.maxConnections}: after ${limits.superuserReserved + limits.reserved} reserved and ${headroom} kept free, ` +
        `${Math.max(available, 0)} are left, and one test file needs up to ${perFile}. Raise max_connections (compose.yaml: postgres -c max_connections=...).`,
    );
  }
  return files;
}

/** Reads the three settings from the server as the admin. */
export async function readServerLimits(url: string = adminUrl()): Promise<ServerLimits> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  try {
    const result = await client.query<{ name: string; setting: string }>(
      "SELECT name, setting FROM pg_settings WHERE name IN ('max_connections', 'superuser_reserved_connections', 'reserved_connections')",
    );
    const value = (name: string) =>
      Number(result.rows.find((row) => row.name === name)?.setting ?? 0);
    return {
      maxConnections: value("max_connections"),
      superuserReserved: value("superuser_reserved_connections"),
      reserved: value("reserved_connections"),
    };
  } finally {
    await client.end();
  }
}

/** The number of test files that may run at once on the server `url` points at. */
export async function maxWorkersFromServer(url?: string): Promise<number> {
  return connectionBudget(await readServerLimits(url));
}
