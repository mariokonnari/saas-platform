import { asc, eq } from "drizzle-orm";
import { DataError, dataGuarded } from "../data-error.js";
import { asRole, isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import type { MyOrganization, Organization } from "../models.js";
import { memberships, organizations } from "../schema/tables.js";
import { recordForNewMembership, type AuditRequest } from "./audit.js";
import { isOrganizationName } from "./organizations.js";

// THE NAMED USER-SCOPED FUNCTIONS (exceptions-register rows 10 and 11; the brief's "Unscoped context", part 2; orgs-and-invites
// stop 3). They touch tenant-owned rows (organizations, memberships) with no organization context, scoped instead by the
// authenticated user's id, which the caller binds once (`withUser`) and no function takes again. API routes only, never jobs:
// they are on `UserScope` alone, which no job is given (a job gets `withUnscoped`, the global tables), and a scan holds the
// callers of `withUser` to apps/api (tools/test/user-scope-callers.test.ts).
//
//   list   the person's own memberships with their organizations, read by memberships.user_id (memberships_user_id_idx).
//   create a new organization, its creator as the owner, and `membership.added {role: owner}`, in the caller's transaction;
//          the event is written by the package-private writer from the membership row just inserted (ADR 0014 D6).

export interface MyOrganizationsScope {
  /** The organizations the user belongs to, with the role they hold in each, by name. Nothing about any other person. */
  list(): Promise<MyOrganization[]>;
  /** Creates an organization with the user as its only owner, and records it. */
  create(input: { name: string }, audit: AuditRequest): Promise<Organization>;
}

const organizationColumns = {
  id: organizations.id,
  name: organizations.name,
  createdAt: organizations.createdAt,
  updatedAt: organizations.updatedAt,
};

export function myOrganizationsRepository(tx: Tx, userId: string): MyOrganizationsScope {
  return {
    list() {
      return dataGuarded("myOrganizations.list", async () => {
        const rows = await tx
          .select({
            id: organizations.id,
            name: organizations.name,
            role: memberships.role,
            joinedAt: memberships.createdAt,
          })
          .from(memberships)
          .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
          .where(eq(memberships.userId, userId))
          .orderBy(asc(organizations.name), asc(organizations.id));
        return rows.map((row) => ({ ...row, role: asRole(row.role) }));
      });
    },

    create(input, audit) {
      return dataGuarded("myOrganizations.create", async () => {
        const name = (input as { name?: unknown } | null)?.name;
        if (!isOrganizationName(name))
          throw new DataError("myOrganizations.create", "INVALID_INPUT");
        const [organization] = await tx
          .insert(organizations)
          .values({ name })
          .returning(organizationColumns);
        if (organization === undefined) throw new DataError("myOrganizations.create", "UNKNOWN");
        const [membership] = await tx
          .insert(memberships)
          .values({ organizationId: organization.id, userId, role: "owner" })
          .returning({
            organizationId: memberships.organizationId,
            userId: memberships.userId,
            role: memberships.role,
          });
        if (membership === undefined) throw new DataError("myOrganizations.create", "UNKNOWN");
        // The author is the row just inserted: the new organization's owner, never a value of the caller (D6).
        await recordForNewMembership(
          tx,
          { ...membership, role: asRole(membership.role) },
          { action: "membership.added", targetId: userId, metadata: { role: membership.role } },
          audit,
        );
        return organization;
      });
    },
  };
}

/** The user id a `withUser` call binds: a uuid, checked before any connection is taken. */
export function assertUserId(userId: unknown): asserts userId is string {
  if (!isUuid(userId)) throw new DataError("withUser", "INVALID_INPUT");
}
