import { z } from "zod";

/**
 * The four roles of an organization member, from the most to the least powerful (ADR 0004). The role lives
 * on the membership, never on the user (ADR 0002 rule 3). This list is the single source: the database
 * CHECK constraint `memberships_role_check` is built from it by packages/db and a test compares the two, so
 * a fifth role cannot exist in the code and not in the database, or the other way round (ADR 0004 rule 7).
 * The permission matrix, `authorize` and the role-assignment rules are in authorization.ts (authorization foundation,
 * stop 1); eslint-rules/role-name.js keeps a copy of this list for the role-name lint ban, and a test compares the two.
 */
export const ROLES = ["owner", "admin", "member", "viewer"] as const;

export type Role = (typeof ROLES)[number];

export const roleSchema = z.enum(ROLES);
