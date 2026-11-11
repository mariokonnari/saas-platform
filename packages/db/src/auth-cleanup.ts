import type { UnscopedScope } from "./repositories/scope.js";

// The auth cleanup (auth stop 6; ADR 0003 rule 7, ADR 0013 D4 and D5; note N229). Hygiene, never correctness: every read already
// refuses an expired session, token or window by the database's clock, so this only keeps the tables small.
//
// What it may touch is the TYPE of its argument: three repositories of the unscoped scope, which reaches global tables only (ADR 0005
// rule 8). No tenant table, and not `users`, is reachable from here, and a test records every key the pass reads at run time.
//
// How it holds locks. Each batch is ONE statement in ONE short transaction on ONE table, deleting at most `batchSize` rows that it
// locked with `FOR UPDATE SKIP LOCKED`. So the pass never WAITS for a lock a request holds (it skips that row), and holds no lock while
// it waits for anything. A deadlock needs two transactions that each wait for the other; this one never waits, so it cannot be one of
// them, whatever order the request paths take their locks in (the auth lock order, users first, is untouched: the pass takes no lock
// on `users`). A request may wait for a row this pass holds, for the length of one statement.

/** The part of the unscoped scope the pass may use. */
export type AuthCleanupScope = Pick<UnscopedScope, "sessions" | "authTokens" | "rateLimits">;

/** Runs `use` in one transaction of the unscoped scope: the worker's `context.unscoped`, or `withUnscoped` bound to a Database. */
export type AuthCleanupRunner = <T>(use: (scope: AuthCleanupScope) => Promise<T>) => Promise<T>;

export interface AuthCleanupOptions {
  /** At most this many rows per statement (`AUTH_CLEANUP_BATCH_SIZE` in production). */
  batchSize: number;
  /** A rate-limit window is deleted this long after it started (`RATE_LIMIT_CLEANUP_AFTER_SECONDS` in production). */
  rateLimitRetainSeconds: number;
  /** Checked between batches: a pass that is told to stop stops after the statement in flight, and throws the signal's reason. */
  signal?: AbortSignal;
}

/** Counts only: how many rows of each table were deleted, and how many statements it took. */
export interface AuthCleanupCounts {
  sessions: number;
  authTokens: number;
  rateLimits: number;
  batches: number;
}

/**
 * Deletes the expired sessions (either clock), the expired tokens (a consumed token waits for its expiry) and the rate-limit windows
 * that started more than `rateLimitRetainSeconds` ago, in batches, until a batch comes back short. Running it twice is harmless: the
 * second pass finds nothing (or only what expired in between). A row skipped because a request held it is left for the next pass.
 */
export async function cleanupExpiredAuth(
  unscoped: AuthCleanupRunner,
  { batchSize, rateLimitRetainSeconds, signal }: AuthCleanupOptions,
): Promise<AuthCleanupCounts> {
  const counts: AuthCleanupCounts = { sessions: 0, authTokens: 0, rateLimits: 0, batches: 0 };
  const drain = async (
    table: "sessions" | "authTokens" | "rateLimits",
    batch: (scope: AuthCleanupScope) => Promise<number>,
  ) => {
    for (;;) {
      signal?.throwIfAborted();
      const deleted = await unscoped(batch);
      counts.batches += 1;
      counts[table] += deleted;
      if (deleted < batchSize) return;
    }
  };
  await drain("sessions", (scope) => scope.sessions.deleteExpired(batchSize));
  await drain("authTokens", (scope) => scope.authTokens.deleteExpired(batchSize));
  await drain("rateLimits", (scope) =>
    scope.rateLimits.deleteExpired(rateLimitRetainSeconds, batchSize),
  );
  return counts;
}
