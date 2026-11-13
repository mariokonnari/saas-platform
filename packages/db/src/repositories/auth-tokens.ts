import { AUTH_TOKEN_PURPOSES, type AuthTokenPurpose } from "@saas/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  AuthDataError,
  asDigest,
  guarded,
  requireBatch,
  requireDigest,
  requireSeconds,
} from "../auth-input.js";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import { authTokens, users } from "../schema/tables.js";

// Single-use emailed tokens: email verification and password reset (auth step, stop 1b; ADR 0013 D1; register row 26).
// The table is GLOBAL. The token itself is made in packages/core (later stops) and sent by email; this file only ever sees
// its SHA-256, so a leaked table opens no link. The rules, each proven by a test:
//
//   * SINGLE USE, ATOMICALLY. What decides is ONE statement, `UPDATE ... WHERE <live> RETURNING`. When two requests present the
//     same token at the same moment, the second UPDATE waits for the first's row lock, looks at the row again, finds
//     `consumed_at` set, and updates nothing: exactly one wins. A separate SELECT and UPDATE would let both pass the check.
//   * ONE LOCK ORDER (note N224, ADR 0013): the users row first, then the auth_tokens row. `issue` and `consume` both take the
//     user's row with FOR NO KEY UPDATE before they touch a token. The opposite orders deadlocked (40P01, proved by a forced
//     interleaving). `consume` reads the token's user first with no lock, only to know which row to lock; the UPDATE still decides.
//   * THE PURPOSE IS PART OF THE KEY. A verification token is not a reset token: every lookup names the purpose.
//   * THE DATABASE CLOCK. Expiry is `expires_at > now()` inside the statement, never an application date.
//   * ONE LIVE TOKEN PER USER AND PURPOSE. `issue` replaces the live one (a resend invalidates the first link, ADR 0005);
//     the partial unique index of migration 0003 is the net under it.
//   * NOTHING BUT HASHES AND IDS CROSS THIS FILE, and no error carries a value (auth-input.ts).

export interface AuthTokensScope {
  /**
   * Stores a token for a user and purpose and replaces the user's live token of that purpose, in the caller's
   * transaction. It expires `ttlSeconds` after the database's now(). Concurrent calls for one user are serialized on the
   * user's row, so the last one to commit leaves exactly one live token. An unknown user is refused (`NO_SUCH_USER`).
   */
  issue(input: {
    userId: string;
    purpose: AuthTokenPurpose;
    tokenHash: Uint8Array;
    ttlSeconds: number;
  }): Promise<void>;

  /**
   * Uses a token: marks it consumed and returns whose it was, or null when it is unknown, of another purpose, expired,
   * already consumed, or not a digest. All of those are the same answer, so a caller cannot tell them apart.
   */
  consume(purpose: AuthTokenPurpose, tokenHash: Uint8Array): Promise<{ userId: string } | null>;

  /**
   * Hygiene (auth stop 6): removes AT MOST `limit` tokens whose expiry has passed, and returns how many. A CONSUMED token is kept until
   * its expiry (at most 24 hours; note N229). Rows another transaction holds are skipped, never waited for (`FOR UPDATE SKIP LOCKED`).
   */
  deleteExpired(limit: number): Promise<number>;
}

const isPurpose = (value: unknown): value is AuthTokenPurpose =>
  typeof value === "string" && (AUTH_TOKEN_PURPOSES as readonly string[]).includes(value);

export function authTokensRepository(tx: Tx): AuthTokensScope {
  return {
    issue: (input) =>
      guarded("authTokens.issue", async () => {
        const tokenHash = requireDigest("authTokens.issue", input.tokenHash);
        if (!isUuid(input.userId) || !isPurpose(input.purpose)) {
          throw new AuthDataError("authTokens.issue", "INVALID_INPUT");
        }
        const ttl = requireSeconds("authTokens.issue", input.ttlSeconds);

        // Serialize the issuers of one user: FOR NO KEY UPDATE conflicts with itself but not with the key-share lock
        // that a foreign key check takes, so a session insert for this user is not blocked. (It needs UPDATE on at
        // least one column of users, which the runtime role has for email_verified_at.)
        const locked = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, input.userId))
          .for("no key update");
        if (locked.length === 0) throw new AuthDataError("authTokens.issue", "NO_SUCH_USER");

        await tx
          .delete(authTokens)
          .where(
            and(
              eq(authTokens.userId, input.userId),
              eq(authTokens.purpose, input.purpose),
              isNull(authTokens.consumedAt),
            ),
          );
        await tx.insert(authTokens).values({
          tokenHash,
          userId: input.userId,
          purpose: input.purpose,
          expiresAt: sql`now() + make_interval(secs => ${ttl}::double precision)`,
        });
      }),

    consume: (purpose, tokenHash) =>
      guarded("authTokens.consume", async () => {
        const digest = asDigest(tokenHash);
        if (digest === null || !isPurpose(purpose)) return null;
        const live = and(
          eq(authTokens.tokenHash, digest),
          eq(authTokens.purpose, purpose),
          isNull(authTokens.consumedAt),
          sql`${authTokens.expiresAt} > now()`,
        );
        // Which user to lock: no lock here, so an unknown or dead token stops before any lock.
        const [owner] = await tx.select({ userId: authTokens.userId }).from(authTokens).where(live);
        if (owner === undefined) return null;
        // The users row first (the rule above). Like `issue`, this needs UPDATE on at least one column of users.
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, owner.userId))
          .for("no key update");
        const [row] = await tx
          .update(authTokens)
          .set({ consumedAt: sql`now()` })
          .where(live)
          .returning({ userId: authTokens.userId });
        return row === undefined ? null : { userId: row.userId };
      }),

    deleteExpired: (limit) =>
      guarded("authTokens.deleteExpired", async () => {
        const batch = requireBatch("authTokens.deleteExpired", limit);
        const expired = sql`${authTokens.expiresAt} < now()`;
        // As in sessions.ts: the inner SELECT picks and locks the batch and skips rows another transaction holds; the DELETE removes those.
        const result = await tx
          .delete(authTokens)
          .where(
            sql`ctid = any(array(select ctid from ${authTokens} where ${expired} limit ${batch} for update skip locked)) and ${expired}`,
          );
        return result.rowCount ?? 0;
      }),
  };
}
