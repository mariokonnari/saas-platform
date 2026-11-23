import { OWNER_ROLE, type Role } from "@saas/shared";
import { and, count, eq } from "drizzle-orm";
import { asRole } from "../guards.js";
import type { Tx } from "../handle.js";
import { memberships, organizations } from "../schema/tables.js";

// The organization's one mutex and the fresh reads every membership write decides on (ADR 0014 D5 and F7, orgs-and-invites
// stop 3). Read it as the order of every such write:
//
//   1. lockOrganization: the organizations row FOR UPDATE, FIRST. Every write that changes a membership, an invitation row
//      or the organization's settings takes it, so two of them in one organization run one after the other and cannot cross.
//   2. freshRole: the actor's membership read AGAIN under that lock. The group's hook read the role outside the transaction
//      (verifyMembership), so a member removed or demoted since then is refused here, on the row as it is now.
//   3. the target's membership row, locked FOR UPDATE when the write will delete or change it, then the owner count.
//   4. the event (audit_logs, then audit_subjects) after an UPDATE, before a DELETE (ADR 0014 D7).
//
// Query builder only: no raw SQL, so no exception from the in-package rules.

/** Locks the organization's row until the transaction ends. False when the organization does not exist. */
export async function lockOrganization(tx: Tx, organizationId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .for("update");
  return rows.length === 1;
}

/** A member's role as it is now, or null when they are not a member. `lock` also locks their row (a write will change it). */
export async function freshRole(
  tx: Tx,
  organizationId: string,
  userId: string,
  lock = false,
): Promise<Role | null> {
  const query = tx
    .select({ role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, userId)));
  const rows = lock ? await query.for("update") : await query;
  return rows[0] === undefined ? null : asRole(rows[0].role);
}

/** How many owners the organization has now. Read under the organization lock, so nothing changes it until commit. */
export async function ownerCount(tx: Tx, organizationId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(memberships)
    .where(and(eq(memberships.organizationId, organizationId), eq(memberships.role, OWNER_ROLE)));
  return row?.n ?? 0;
}
