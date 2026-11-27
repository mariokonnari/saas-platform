import { and, eq, sql } from "drizzle-orm";
import { guarded } from "./auth-input.js";
import { isUuid } from "./guards.js";
import type { Tx } from "./handle.js";
import type { User } from "./models.js";
import { users } from "./schema/tables.js";

// The users of the unscoped scope, and the ONE place that owns the email lookup and insert (register row 17,
// ADR 0007 amendment A13). `users` is global, so nothing here is scoped by an organization.
//
// Why raw SQL, and why only here. Email is unique without regard to case through a unique index on
// lower(email) (note N58), and the stored case is kept as typed. So:
//   - a lookup is `lower(email) = lower($1)` on BOTH sides, and a plain `email = $1` finds nothing for another
//     case (the pitfall the spike showed); every lookup lives in this file so no caller can get it wrong;
//   - an insert-if-absent is `INSERT ... ON CONFLICT (lower(email)) DO NOTHING`. Drizzle's onConflictDoUpdate
//     cannot take an expression as its target (it throws inside its own code; a test shows it), so the
//     statement is written out.
//
// It NEVER overwrites (decision D4). An upsert that updated `name` would let anyone who signs up with a victim's
// address rewrite the victim's name: on a global table, that is a takeover vector. Whether an account already
// existed is not reported either: callers such as sign-up must not reveal it (ADR 0002 rule 5).
//
// Every function is `guarded` (note N224): Drizzle writes the statement and its parameters into the message of the error it wraps, so an
// unguarded failure here would carry an address into a log line. A test enumerates the scope's functions and holds this.

export interface UsersScope {
  findById(id: string): Promise<User | null>;
  /** Case-insensitive, and the address is trimmed. */
  findByEmail(email: string): Promise<User | null>;
  /**
   * Inserts the user if no user has this address in any case, and returns the user that has it: the new one, or
   * the existing one UNCHANGED (the name given here is ignored when the address already exists). The address is
   * trimmed and stored as typed. Two concurrent calls make one row.
   */
  ensureByEmail(input: { email: string; name: string }): Promise<User>;
  /**
   * Records that the person proved the address: sets `email_verified_at` to the database's now() the FIRST time and keeps
   * that time on every later call. True if the user exists. It writes that one column and nothing else: the runtime role
   * has no UPDATE on name, email or `updated_at` (migration 0004). `updated_at` is deliberately NOT touched: it means "the
   * profile changed", verification is an event with its own timestamp, and the grant stays at one column (note N195).
   */
  markEmailVerified(userId: string): Promise<boolean>;
}

const columns = {
  id: users.id,
  email: users.email,
  name: users.name,
  emailVerifiedAt: users.emailVerifiedAt,
  createdAt: users.createdAt,
};

export function usersScope(tx: Tx): UsersScope {
  const byEmail = async (email: string): Promise<User | null> => {
    const [row] = await tx
      .select(columns)
      .from(users)
      .where(sql`lower(${users.email}) = lower(${email})`)
      .limit(1);
    return row ?? null;
  };

  return {
    findById: (id) =>
      guarded("users.findById", async () => {
        if (!isUuid(id)) return null;
        const [row] = await tx.select(columns).from(users).where(eq(users.id, id));
        return row ?? null;
      }),

    findByEmail: (email) => guarded("users.findByEmail", () => byEmail(email.trim())),

    ensureByEmail: ({ email, name }) =>
      guarded("users.ensureByEmail", async () => {
        const address = email.trim();
        // A second transaction that inserts the same address waits here for the first to commit, then does nothing;
        // the select below runs as a new statement, so it sees the committed row.
        await tx.execute(
          sql`INSERT INTO ${users} (email, name) VALUES (${address}, ${name}) ON CONFLICT (lower(email)) DO NOTHING`,
        );
        const user = await byEmail(address);
        if (user === null) throw new Error("the user was neither inserted nor found");
        return user;
      }),

    markEmailVerified: (userId) =>
      guarded("users.markEmailVerified", async () => {
        if (!isUuid(userId)) return false;
        // coalesce keeps the FIRST verification time: a second click on an old link changes nothing.
        const rows = await tx
          .update(users)
          .set({ emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())` })
          .where(eq(users.id, userId))
          .returning({ id: users.id });
        return rows.length > 0;
      }),
  };
}

// ---- For the named functions of the invitations (orgs-and-invites stop 4b; register row 12). Package-internal: not on UsersScope,
// which is what the unscoped context and every job get. The address rules of this file hold here too: trimmed, lower() on both sides.

/** A users row as register needs it, locked FOR NO KEY UPDATE until the transaction ends (ADR 0013's order: the users row first). */
export interface LockedUser {
  id: string;
  emailVerifiedAt: Date | null;
}

/**
 * Finds the user with this address, in any case, or inserts one with `name`, and LOCKS the row (FOR NO KEY UPDATE). A concurrent insert of
 * the same address (a sign-up) makes the INSERT wait for it and then do nothing, and the SELECT then finds and locks the committed row; a
 * concurrent holder of the row makes the SELECT wait. Never overwrites (D4): the name of an existing row is the caller's to change.
 */
export async function lockOrInsertByEmail(
  tx: Tx,
  input: { email: string; name: string },
): Promise<LockedUser> {
  const address = input.email.trim();
  await tx.execute(
    sql`INSERT INTO ${users} (email, name) VALUES (${address}, ${input.name}) ON CONFLICT (lower(email)) DO NOTHING`,
  );
  const [row] = await tx
    .select({ id: users.id, emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(sql`lower(${users.email}) = lower(${address})`)
    .for("no key update");
  if (row === undefined) throw new Error("the user was neither inserted nor found");
  return row;
}

/** True when the user's address equals `email` in any case (ADR 0014 D3: an invitation is bound to the invited address). No lock. */
export async function userHasAddress(tx: Tx, userId: string, email: string): Promise<boolean> {
  const rows = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), sql`lower(${users.email}) = lower(${email.trim()})`));
  return rows.length === 1;
}
