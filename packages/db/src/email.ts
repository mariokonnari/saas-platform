import { eq, sql } from "drizzle-orm";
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
}

const columns = {
  id: users.id,
  email: users.email,
  name: users.name,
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
    async findById(id) {
      if (!isUuid(id)) return null;
      const [row] = await tx.select(columns).from(users).where(eq(users.id, id));
      return row ?? null;
    },

    findByEmail: (email) => byEmail(email.trim()),

    async ensureByEmail({ email, name }) {
      const address = email.trim();
      // A second transaction that inserts the same address waits here for the first to commit, then does nothing;
      // the select below runs as a new statement, so it sees the committed row.
      await tx.execute(
        sql`INSERT INTO ${users} (email, name) VALUES (${address}, ${name}) ON CONFLICT (lower(email)) DO NOTHING`,
      );
      const user = await byEmail(address);
      if (user === null) throw new Error("ensureByEmail: the user was neither inserted nor found");
      return user;
    },
  };
}
