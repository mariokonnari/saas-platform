import { and, eq, sql } from "drizzle-orm";
import { AuthDataError, guarded } from "../auth-input.js";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import { userCredentials, users } from "../schema/tables.js";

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

  /**
   * Replaces the hash only if the stored one is STILL `expectedHash`, the one the caller verified the current password against outside any
   * transaction (auth stop 5b, the owner's decision (8) in note N226). True when it replaced it; false when the user has no credential or a
   * reset, another change or a rehash replaced it in between, and then nothing is written. It locks the user's row first, as every path of
   * the auth layer does (the lock order, note N224): the users row, then the credential row, which the one UPDATE re-reads under its lock.
   */
  replaceIfUnchanged(userId: string, expectedHash: string, newHash: string): Promise<boolean>;
}

/** The stored-hash rule of the CHECK, checked first. Exported inside the package for register (orgs-and-invites stop 4b). */
export const isArgon2idHash = (value: unknown): value is string =>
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

    replaceIfUnchanged: (userId, expectedHash, newHash) =>
      guarded("credentials.replaceIfUnchanged", async () => {
        if (!isUuid(userId) || !isArgon2idHash(expectedHash) || !isArgon2idHash(newHash)) {
          throw new AuthDataError("credentials.replaceIfUnchanged", "INVALID_INPUT");
        }
        // The users row first (FOR NO KEY UPDATE, as `authTokens.issue` and `consume` take it), so a concurrent reset of this user is
        // either wholly before this statement or waits for it.
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId))
          .for("no key update");
        const replaced = await tx
          .update(userCredentials)
          .set({ passwordHash: newHash, passwordChangedAt: sql`now()` })
          .where(
            and(eq(userCredentials.userId, userId), eq(userCredentials.passwordHash, expectedHash)),
          )
          .returning({ userId: userCredentials.userId });
        return replaced.length === 1;
      }),
  };
}
