import { sql } from "drizzle-orm";
import {
  AuthDataError,
  guarded,
  requireBatch,
  requireDigest,
  requireSeconds,
} from "../auth-input.js";
import type { Tx } from "../handle.js";
import { rateLimits } from "../schema/tables.js";

// Rate-limit counters (auth step, stop 1b; ADR 0013 D4; register row 27). The table is GLOBAL, and its key is a HASH of an
// IP address or of a submitted email (computed in packages/core): this file takes a digest and a bucket name and never
// sees the value that was hashed.
//
// One hit is ONE statement: `INSERT ... ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count`. Twenty requests at once
// take turns on the row lock and get 1, 2, ... 20: no increment is lost, which a SELECT followed by an UPDATE would
// lose. The window is a FIXED window: its start is computed by the DATABASE, `to_timestamp(floor(epoch(now()) / seconds) *
// seconds)`, so every API instance agrees on it, a test backdates a window with plain arithmetic, and the known weakness
// (a burst at a window boundary can see up to twice the limit) is the one the ADR states.

export interface RateLimitHit {
  /** The count in the current window INCLUDING this hit. */
  count: number;
  /** When the current window started (the database's clock). */
  windowStart: Date;
  /** Whole seconds until the window ends: what `Retry-After` says. At least 1. */
  resetsInSeconds: number;
}

export interface RateLimitsScope {
  /** Counts one attempt in `bucket` for the key, and says where that leaves the window. The caller compares `count` with its limit. */
  hit(input: { bucket: string; keyHash: Uint8Array; windowSeconds: number }): Promise<RateLimitHit>;

  /**
   * Hygiene: removes the counters whose window started more than `retainSeconds` ago. The table does not store a window's
   * length, so the caller says how long to keep a window: at least the longest one in use. AT MOST `limit` rows (auth stop 6), and
   * rows another transaction holds are skipped, never waited for (`FOR UPDATE SKIP LOCKED`).
   */
  deleteExpired(retainSeconds: number, limit: number): Promise<number>;
}

const BUCKET = /^[a-z][a-z-]{0,39}$/;
/** A window longer than a month is a unit mistake. */
const MAX_WINDOW_SECONDS = 31 * 24 * 3600;

export function rateLimitsRepository(tx: Tx): RateLimitsScope {
  return {
    hit: (input) =>
      guarded("rateLimits.hit", async () => {
        if (typeof input.bucket !== "string" || !BUCKET.test(input.bucket)) {
          throw new AuthDataError("rateLimits.hit", "INVALID_INPUT");
        }
        const keyHash = requireDigest("rateLimits.hit", input.keyHash);
        const seconds = requireSeconds("rateLimits.hit", input.windowSeconds, MAX_WINDOW_SECONDS);
        const start = sql`to_timestamp(floor(extract(epoch from now()) / ${seconds}::double precision) * ${seconds}::double precision)`;
        const [row] = await tx
          .insert(rateLimits)
          .values({ bucket: input.bucket, keyHash, windowStart: start, count: 1 })
          .onConflictDoUpdate({
            target: [rateLimits.bucket, rateLimits.keyHash, rateLimits.windowStart],
            set: { count: sql`${rateLimits.count} + 1` },
          })
          .returning({
            count: rateLimits.count,
            windowStart: rateLimits.windowStart,
            resetsIn: sql<number>`greatest(1, ceil(extract(epoch from (${rateLimits.windowStart} + make_interval(secs => ${seconds}::double precision) - now()))))::int`,
          });
        if (row === undefined) throw new AuthDataError("rateLimits.hit", "UNKNOWN");
        return { count: row.count, windowStart: row.windowStart, resetsInSeconds: row.resetsIn };
      }),

    deleteExpired: (retainSeconds, limit) =>
      guarded("rateLimits.deleteExpired", async () => {
        const retain = requireSeconds("rateLimits.deleteExpired", retainSeconds);
        const batch = requireBatch("rateLimits.deleteExpired", limit);
        const old = sql`${rateLimits.windowStart} < now() - make_interval(secs => ${retain}::double precision)`;
        // As in sessions.ts: at most `limit` rows, and a counter a request is incrementing right now is skipped, never waited for.
        const result = await tx
          .delete(rateLimits)
          .where(
            sql`ctid = any(array(select ctid from ${rateLimits} where ${old} limit ${batch} for update skip locked)) and ${old}`,
          );
        return result.rowCount ?? 0;
      }),
  };
}
