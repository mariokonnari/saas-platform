import { eq, sql } from "drizzle-orm";
import { AuthDataError, guarded } from "../auth-input.js";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import { userCredentials } from "../schema/tables.js";

// Password hashes (auth step, stop 1b; ADR 0013 D2; register row 28). The table is GLOBAL and holds one argon2id hash per
// user. This is the ONE place a password hash leaves the database, and only to the login and password-change code that
// verifies it; the hash is made and checked in packages/core (stop 2), never here. The time of a change is the DATABASE's now().

export interface CredentialsScope {
  /** The user's stored hash and when it last changed, or null when the user has no password yet (or the id names no user). */
  get(userId: string): Promise<{ passwordHash: string; passwordChangedAt: Date } | null>;

  /**
   * Stores the hash for the user: creates it, or replaces it and moves `password_changed_at` to now(). The hash must be an
   * argon2id string of at most 255 characters, which the database CHECK also holds; it is checked here first so a bad
   * value never reaches a PostgreSQL error message. Whether a credential may be replaced here (a valid reset token, a
   * verified current password) is the caller's rule, not this file's.
   */
  set(userId: string, passwordHash: string): Promise<void>;
}

const isArgon2idHash = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("$argon2id$") && value.length <= 255;

export function credentialsRepository(tx: Tx): CredentialsScope {
  return {
    get: (userId) =>
      guarded("credentials.get", async () => {
        if (!isUuid(userId)) return null;
        const [row] = await tx
          .select({
            passwordHash: userCredentials.passwordHash,
            passwordChangedAt: userCredentials.passwordChangedAt,
          })
          .from(userCredentials)
          .where(eq(userCredentials.userId, userId));
        return row ?? null;
      }),

    set: (userId, passwordHash) =>
      guarded("credentials.set", async () => {
        if (!isUuid(userId) || !isArgon2idHash(passwordHash)) {
          throw new AuthDataError("credentials.set", "INVALID_INPUT");
        }
        await tx
          .insert(userCredentials)
          .values({ userId, passwordHash })
          .onConflictDoUpdate({
            target: userCredentials.userId,
            set: { passwordHash, passwordChangedAt: sql`now()` },
          });
      }),
  };
}
