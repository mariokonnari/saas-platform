import { and, eq, ne, sql } from "drizzle-orm";
import {
  AuthDataError,
  asDigest,
  guarded,
  requireCsrfToken,
  requireBatch,
  requireDigest,
  requireSeconds,
} from "../auth-input.js";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import type { SessionIdentity } from "../models.js";
import { demoMembers, demoOrganizations, sessions } from "../schema/tables.js";

// Sessions (auth step, stop 1b; ADR 0003 and ADR 0013; register row 25). A session is identity only: it names a user and
// nothing else, and the table is GLOBAL (no organization, no role). Four rules shape every function in this file.
//
//   1. THE DATABASE CLOCK. "Now" is `now()` inside the statement, never a Date from the application: one clock for every API
//      instance, nothing to skew, and a test moves time by backdating rows as the migration role. (`now()` is the start
//      of the transaction, so everything one request does in one transaction shares one instant.)
//   2. ONLY HASHES AND IDS. The cookie value never reaches this file: the caller hashes it (SHA-256, in packages/core) and
//      passes the digest. Nothing here returns a hash, a cookie or a raw secret; `csrfToken` is the one secret that comes
//      back, because the client has to send it (ADR 0013 D3), and it is useless without the cookie.
//   3. A MALFORMED VALUE IS NOTHING. A digest that is not 32 bytes finds no session. A write or a revocation with a
//      malformed digest is refused with a fixed message instead (silently doing nothing on a revocation would leave a
//      session alive). No error carries a value: see auth-input.ts.
//   4. THE IDLE EXPIRY NEVER PASSES THE ABSOLUTE ONE. The CHECK `sessions_idle_before_absolute_check` says so in the
//      database; this file says it in the statement too (`least(...)`), so the CHECK is the net and not the mechanism.
//   5. A DEMO USER'S SESSION NEVER OUTLIVES ITS DEMO (going-public stop 6, C2 A; register row 36). `create` reads the end of the
//      user's demo IN the INSERT (`least(..., demo_organizations.expires_at)`), so every way of making a session (login, the demo
//      start, the switch, the demo accept) is clamped and no caller can forget it. For a user who is not a demo member the
//      subquery is NULL, and `least` ignores a NULL: nothing changes for them. The read is by user id, which register row 36
//      records as an exception to ADR 0001 rule 5 (a tenant-owned row read with no organization context).

export interface SessionsScope {
  /**
   * Stores a session. The expiries are the database's now() plus the two lifetimes; an idle lifetime longer than the
   * absolute one is clamped to it. `csrfToken` is 32 random bytes as 43 base64url characters (ADR 0013 D3).
   */
  create(input: {
    idHash: Uint8Array;
    userId: string;
    csrfToken: string;
    idleSeconds: number;
    absoluteSeconds: number;
  }): Promise<void>;

  /**
   * The session for this digest if it is alive NOW (neither expiry has passed), else null. Alive sessions slide: when
   * `last_seen_at` is at least `touchEverySeconds` old, one conditional UPDATE sets it to now and moves the idle expiry to
   * `least(now() + idleSeconds, absolute_expires_at)`. Within the interval nothing is written (ADR 0003 rule 5: no write per
   * request). The returned expiry is the one stored after the slide.
   */
  findValid(
    idHash: Uint8Array,
    options: { touchEverySeconds: number; idleSeconds: number },
  ): Promise<SessionIdentity | null>;

  /** Logout: removes one session. True if there was one. Idempotent, and a malformed digest removes nothing. */
  delete(idHash: Uint8Array): Promise<boolean>;

  /**
   * "Log out everywhere", and the revocation after a password change or a reset: removes the sessions of ONE user, and
   * `keep` (the caller's own digest) survives when given. Returns how many were removed. A user id that is not a uuid
   * names no user, so it removes none; a `keep` that is not a digest is refused, not ignored.
   */
  deleteAllForUser(userId: string, keep?: Uint8Array): Promise<number>;

  /**
   * Hygiene (ADR 0003 rule 7; auth stop 6): removes AT MOST `limit` sessions whose idle or absolute expiry has passed, and returns how
   * many. Rows another transaction holds are SKIPPED, not waited for (`FOR UPDATE SKIP LOCKED`), so the cleanup never waits on a
   * request and cannot be part of a deadlock (note N229); the next batch or the next firing takes them. Correctness never depends on it.
   */
  deleteExpired(limit: number): Promise<number>;
}

export function sessionsRepository(tx: Tx): SessionsScope {
  return {
    create: (input) =>
      guarded("sessions.create", async () => {
        const idHash = requireDigest("sessions.create", input.idHash);
        if (!isUuid(input.userId)) throw new AuthDataError("sessions.create", "INVALID_INPUT");
        const csrfToken = requireCsrfToken("sessions.create", input.csrfToken);
        const absolute = requireSeconds("sessions.create", input.absoluteSeconds);
        const idle = Math.min(requireSeconds("sessions.create", input.idleSeconds), absolute);
        // Rule 5: the end of the user's demo, or NULL when the user is not a demo member.
        const demoEnd = sql`(select ${demoOrganizations.expiresAt} from ${demoMembers}
          join ${demoOrganizations} on ${demoOrganizations.organizationId} = ${demoMembers.organizationId}
          where ${demoMembers.userId} = ${input.userId}::uuid)`;
        await tx.insert(sessions).values({
          idHash,
          userId: input.userId,
          csrfToken,
          idleExpiresAt: sql`least(now() + make_interval(secs => ${idle}::double precision), ${demoEnd})`,
          absoluteExpiresAt: sql`least(now() + make_interval(secs => ${absolute}::double precision), ${demoEnd})`,
        });
      }),

    findValid: (idHash, options) =>
      guarded("sessions.findValid", async () => {
        const touchEvery = requireSeconds("sessions.findValid", options.touchEverySeconds);
        const idle = requireSeconds("sessions.findValid", options.idleSeconds);
        const digest = asDigest(idHash);
        if (digest === null) return null;

        // Expiry is checked at READ, on both clocks, in the statement: a session the cleanup has not reached is still refused.
        const alive = and(
          eq(sessions.idHash, digest),
          sql`${sessions.idleExpiresAt} > now()`,
          sql`${sessions.absoluteExpiresAt} > now()`,
        );
        const [row] = await tx
          .select({
            userId: sessions.userId,
            csrfToken: sessions.csrfToken,
            idleExpiresAt: sessions.idleExpiresAt,
            absoluteExpiresAt: sessions.absoluteExpiresAt,
          })
          .from(sessions)
          .where(alive);
        if (row === undefined) return null;

        // The slide: only when the last one is old enough, decided inside this one statement (two requests that both
        // see an old value each write the same kind of value, which is harmless), and clamped to the absolute expiry.
        const [slid] = await tx
          .update(sessions)
          .set({
            lastSeenAt: sql`now()`,
            idleExpiresAt: sql`least(now() + make_interval(secs => ${idle}::double precision), ${sessions.absoluteExpiresAt})`,
          })
          .where(
            and(
              alive,
              sql`${sessions.lastSeenAt} <= now() - make_interval(secs => ${touchEvery}::double precision)`,
            ),
          )
          .returning({ idleExpiresAt: sessions.idleExpiresAt });

        return {
          userId: row.userId,
          csrfToken: row.csrfToken,
          idleExpiresAt: slid?.idleExpiresAt ?? row.idleExpiresAt,
          absoluteExpiresAt: row.absoluteExpiresAt,
        };
      }),

    delete: (idHash) =>
      guarded("sessions.delete", async () => {
        const digest = asDigest(idHash);
        if (digest === null) return false;
        const result = await tx.delete(sessions).where(eq(sessions.idHash, digest));
        return (result.rowCount ?? 0) > 0;
      }),

    deleteAllForUser: (userId, keep) =>
      guarded("sessions.deleteAllForUser", async () => {
        // A revocation: a malformed `keep` must not turn into "no exception" or into "nothing deleted".
        const kept =
          keep === undefined ? undefined : requireDigest("sessions.deleteAllForUser", keep);
        if (!isUuid(userId)) return 0;
        const owned = eq(sessions.userId, userId);
        const result = await tx
          .delete(sessions)
          .where(kept === undefined ? owned : and(owned, ne(sessions.idHash, kept)));
        return result.rowCount ?? 0;
      }),

    deleteExpired: (limit) =>
      guarded("sessions.deleteExpired", async () => {
        const batch = requireBatch("sessions.deleteExpired", limit);
        // idle <= absolute holds by CHECK, so the first test finds every expired row; the second is the belt to that braces.
        const expired = sql`(${sessions.idleExpiresAt} < now() or ${sessions.absoluteExpiresAt} < now())`;
        // The inner SELECT picks and locks the batch, skipping rows another transaction holds; the DELETE then removes exactly those
        // (it holds their locks already, so it waits on nothing) and checks the expiry again.
        const result = await tx
          .delete(sessions)
          .where(
            sql`ctid = any(array(select ctid from ${sessions} where ${expired} limit ${batch} for update skip locked)) and ${expired}`,
          );
        return result.rowCount ?? 0;
      }),
  };
}
