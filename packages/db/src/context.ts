import type { Role } from "@saas/shared";
import { and, eq } from "drizzle-orm";
import { dataGuarded } from "./data-error.js";
import { asRole, isUuid } from "./guards.js";
import { readOnce, type Database } from "./handle.js";
import { memberships } from "./schema/tables.js";

// The verified context (ADR 0011 rule 3, register row 23). Think of one reception desk: you show your badge once,
// here, and get a sealed visitor pass; every door of the building (a repository) opens only for a pass the desk
// itself issued. This file is the desk, and it has two locks.
//
//   Compile time: the type below carries a brand, so a string, or an object a developer assembled, is a type error.
//   Run time: a brand is erased, and a caller in plain JavaScript or behind a cast can ignore it. So every context
//   this file issues is frozen and recorded in a WeakSet that nothing else can reach, and `assertIssued` (used
//   by `withOrganization`) refuses any object that is not in it: a forged literal, a cast value, a spread COPY of
//   a real context (the copy is a different object), null, undefined.

declare const verified: unique symbol;

/**
 * Proof that one user is a member of one organization. `role` is the same membership row. The data layer never
 * reads it: whether the role may do the thing is the authorization function's job, not the scoping layer's
 * (ADR 0004 rule 6).
 */
export type VerifiedContext = Readonly<{ organizationId: string; userId: string; role: Role }> & {
  readonly [verified]: true;
};

/** Every context this module has issued. Module-private: no export reaches it, so nothing else can add to it. */
const issued = new WeakSet<object>();

/**
 * The ONLY code that builds a VerifiedContext. `organizationId` is the one tenant id in the package that comes from
 * outside, typically the path of a request, so it is never trusted: one query asks whether this user has a
 * membership in that organization. An organization that does not exist and a user who is not a member find no row,
 * and both take exactly this path and return `null` (ADR 0011: one lookup, no separate "does it exist" query, so
 * the answer and its timing do not tell a stranger which organizations exist). A value that is not a uuid cannot
 * name an organization either, so it returns `null` as well, without a query that PostgreSQL would refuse with a
 * different error.
 *
 * The context is built from the ROW, not from the arguments, so what it carries is what the database says.
 *
 * A failed statement leaves as a `DataError` (`verifyMembership failed (SQLSTATE)`) and nothing else: no message of the
 * cause, so no organization or user id reaches a log line (authorization foundation stop 2; the frozen pending list of
 * query-functions-guarded.test.ts lost this entry in the same change).
 */
export async function verifyMembership(
  database: Database,
  userId: string,
  organizationId: string,
): Promise<VerifiedContext | null> {
  if (!isUuid(userId) || !isUuid(organizationId)) return null;
  const rows = await dataGuarded("verifyMembership", () =>
    readOnce(database, (db) =>
      db
        .select({
          userId: memberships.userId,
          organizationId: memberships.organizationId,
          role: memberships.role,
        })
        .from(memberships)
        .where(and(eq(memberships.userId, userId), eq(memberships.organizationId, organizationId)))
        .limit(1),
    ),
  );
  const row = rows[0];
  if (row === undefined) return null;
  const context = Object.freeze({
    organizationId: row.organizationId,
    userId: row.userId,
    role: asRole(row.role),
  }) as VerifiedContext;
  issued.add(context);
  return context;
}

/** Throws unless `context` is an object that `verifyMembership` issued. Called before a connection is taken. */
export function assertIssued(context: unknown): asserts context is VerifiedContext {
  if (typeof context !== "object" || context === null || !issued.has(context)) {
    throw new Error(
      "withOrganization needs a context issued by verifyMembership: a missing, forged or cast object is refused",
    );
  }
}
