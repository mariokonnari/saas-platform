import { and, asc, eq } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { asRole, isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import type { Membership } from "../models.js";
import { memberships, users } from "../schema/tables.js";

// Memberships of ONE organization, read only: removing a member or changing a role needs the audit writer in the
// same transaction (ADR 0002 rule 8), and there is none yet, so neither path exists. A member list joins the
// global `users` table and takes exactly three of its columns: id, name and email (ADR 0002 rule 4). Nothing about
// a person's other organizations can come out of this file.

export interface MembershipsScope {
  /** One member of this organization by user id, or null when that user is not a member of it. */
  get(userId: string): Promise<Membership | null>;
  list(): Promise<Membership[]>;
}

const columns = {
  id: memberships.id,
  userId: memberships.userId,
  role: memberships.role,
  createdAt: memberships.createdAt,
  user: { id: users.id, name: users.name, email: users.email },
};

type Row = { id: string; userId: string; role: string; createdAt: Date; user: Membership["user"] };
const toMembership = (row: Row): Membership => ({ ...row, role: asRole(row.role) });

export function membershipsRepository(tx: Tx, context: VerifiedContext): MembershipsScope {
  const organizationId = context.organizationId;
  return {
    async get(userId) {
      if (!isUuid(userId)) return null;
      const [row] = await tx
        .select(columns)
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, userId)));
      return row ? toMembership(row) : null;
    },

    async list() {
      const rows = await tx
        .select(columns)
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(memberships.organizationId, organizationId))
        .orderBy(asc(memberships.createdAt), asc(memberships.id));
      return rows.map(toMembership);
    },
  };
}
