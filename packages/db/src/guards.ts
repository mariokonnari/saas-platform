import { ROLES, type Role } from "@saas/shared";

// Two small checks that the data layer shares. Neither is a security boundary on its own: the database is the
// last line (a malformed uuid is refused by PostgreSQL, a fifth role by the CHECK of note N126). They exist so
// that a value that cannot name a row is "no row" and not an error that tells a caller something else.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for the canonical text of a uuid. Anything else (a path segment gone wrong, an injection attempt) names no row. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** The role in a membership row. The CHECK constraint allows only ROLES, so another value means a corrupted row: fail loudly. */
export function asRole(value: string): Role {
  if (!(ROLES as readonly string[]).includes(value)) {
    throw new Error("a membership holds a role that is not one of the four roles");
  }
  return value as Role;
}
