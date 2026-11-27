import {
  authorize,
  mayChangeRole,
  mayRemoveMember,
  removesLastOwner,
  roleSchema,
  type Role,
} from "@saas/shared";
import { and, asc, eq } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { DataError, dataGuarded } from "../data-error.js";
import { asRole, isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import type { Membership } from "../models.js";
import { memberships, users } from "../schema/tables.js";
import { recordEvent, type AuditRequest } from "./audit.js";
import { freshRole, lockOrganization, ownerCount } from "./organization-lock.js";

// Memberships of ONE organization. A member list joins the global `users` table and takes exactly three of its columns: id,
// name and email (ADR 0002 rule 4). Nothing about a person's other organizations can come out of this file.
//
// The three writes (orgs-and-invites stop 3; ADR 0002 rules 7 to 9, ADR 0014 D5 and D7) follow ONE order, written out in
// organization-lock.ts: the organization row first, the actor's role read again under it (F7), the target's row, the owner
// count, then the event: after the UPDATE of a role change, before the DELETE of a removal or a departure. Each decides on the
// rows as they are under the lock, never on the role the group's hook saw. A refusal is a result, not an error, so the route
// can answer it; a database failure leaves as the neutral DataError (operation and SQLSTATE only).

/** Why a membership write was refused. */
export type MembershipRefusal =
  /** The actor is no longer a member of the organization (removed since the hook read their membership). */
  | "not_member"
  /** The actor's role, read now, may not do this (the permission, or the role-assignment rules of ADR 0004). */
  | "forbidden"
  /** The target is not a member of this organization (an id of another organization is the same as an id of nobody). */
  | "not_found"
  /** A member removing themselves: that is leave, a separate action (ADR 0014 D5). */
  | "self"
  /** The change would leave the organization with no owner (ADR 0002 rule 9). */
  | "last_owner";

export type MembershipWrite = { ok: true } | { ok: false; reason: MembershipRefusal };

export interface MembershipsScope {
  /** One member of this organization by user id, or null when that user is not a member of it. */
  get(userId: string): Promise<Membership | null>;
  list(): Promise<Membership[]>;
  /**
   * Gives a member another role (`member:update_role`, mayChangeRole). Records `role.changed {from, to}` after the update. The input is the
   * parsed request body handed whole (`{ role }`, orgs-and-invites stop 5), so no route reads a role: exactly that one key.
   */
  changeRole(userId: string, input: { role: Role }, audit: AuditRequest): Promise<MembershipWrite>;
  /** Removes another member (`member:remove`, mayRemoveMember). Records `membership.removed {role}` before the delete. */
  remove(userId: string, audit: AuditRequest): Promise<MembershipWrite>;
  /** The actor leaves the organization (`member:leave`). Records `membership.removed {role}` about themselves, before the delete. */
  leave(audit: AuditRequest): Promise<MembershipWrite>;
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
const refused = (reason: MembershipRefusal): MembershipWrite => ({ ok: false, reason });
const done: MembershipWrite = { ok: true };

export function membershipsRepository(tx: Tx, context: VerifiedContext): MembershipsScope {
  const organizationId = context.organizationId;
  /** This organization, and this person in it. */
  const row = (userId: string) =>
    and(eq(memberships.organizationId, organizationId), eq(memberships.userId, userId));

  /** Steps 1 and 2 of every write: the lock, then the actor's role as it is now (null when they are gone). */
  const lockAndReadActor = async (): Promise<Role | null> => {
    if (!(await lockOrganization(tx, organizationId))) return null;
    return freshRole(tx, organizationId, context.userId);
  };

  return {
    get(userId) {
      return dataGuarded("memberships.get", async () => {
        if (!isUuid(userId)) return null;
        const [found] = await tx
          .select(columns)
          .from(memberships)
          .innerJoin(users, eq(users.id, memberships.userId))
          .where(row(userId));
        return found ? toMembership(found) : null;
      });
    },

    list() {
      return dataGuarded("memberships.list", async () => {
        const rows = await tx
          .select(columns)
          .from(memberships)
          .innerJoin(users, eq(users.id, memberships.userId))
          .where(eq(memberships.organizationId, organizationId))
          .orderBy(asc(memberships.createdAt), asc(memberships.id));
        return rows.map(toMembership);
      });
    },

    changeRole(userId, input, audit) {
      return dataGuarded("memberships.changeRole", async () => {
        const given = input as unknown;
        const exact =
          typeof given === "object" &&
          given !== null &&
          !Array.isArray(given) &&
          Object.keys(given).join() === "role";
        const newRole = roleSchema.safeParse(exact ? (given as { role: unknown }).role : undefined);
        if (!isUuid(userId) || !newRole.success)
          throw new DataError("memberships.changeRole", "INVALID_INPUT");
        const actorRole = await lockAndReadActor();
        if (actorRole === null) return refused("not_member");
        // The permission first, on the fresh role: a role without it learns nothing about who is a member.
        if (!authorize({ userId: context.userId, role: actorRole }, "member:update_role"))
          return refused("forbidden");
        const targetRole = await freshRole(tx, organizationId, userId, true);
        if (targetRole === null) return refused("not_found");
        if (!mayChangeRole(actorRole, targetRole, newRole.data)) return refused("forbidden");
        if (removesLastOwner(targetRole, newRole.data, await ownerCount(tx, organizationId)))
          return refused("last_owner");
        const updated = await tx
          .update(memberships)
          .set({ role: newRole.data })
          .where(row(userId))
          .returning({ id: memberships.id });
        if (updated.length !== 1) throw new DataError("memberships.changeRole", "UNKNOWN");
        await recordEvent(
          tx,
          context,
          {
            action: "role.changed",
            targetId: userId,
            metadata: { from: targetRole, to: newRole.data },
          },
          audit,
        );
        return done;
      });
    },

    remove(userId, audit) {
      return dataGuarded("memberships.remove", async () => {
        if (!isUuid(userId)) throw new DataError("memberships.remove", "INVALID_INPUT");
        const actorRole = await lockAndReadActor();
        if (actorRole === null) return refused("not_member");
        if (!authorize({ userId: context.userId, role: actorRole }, "member:remove"))
          return refused("forbidden");
        if (userId === context.userId) return refused("self");
        const targetRole = await freshRole(tx, organizationId, userId, true);
        if (targetRole === null) return refused("not_found");
        if (!mayRemoveMember(actorRole, targetRole)) return refused("forbidden");
        if (removesLastOwner(targetRole, null, await ownerCount(tx, organizationId)))
          return refused("last_owner");
        // Before the DELETE (D7): the writer checks that the target is still a member of this organization.
        await recordEvent(
          tx,
          context,
          { action: "membership.removed", targetId: userId, metadata: { role: targetRole } },
          audit,
        );
        const deleted = await tx
          .delete(memberships)
          .where(row(userId))
          .returning({ id: memberships.id });
        if (deleted.length !== 1) throw new DataError("memberships.remove", "UNKNOWN");
        return done;
      });
    },

    leave(audit) {
      return dataGuarded("memberships.leave", async () => {
        const actorRole = await lockAndReadActor();
        if (actorRole === null) return refused("not_member");
        if (!authorize({ userId: context.userId, role: actorRole }, "member:leave"))
          return refused("forbidden");
        // The actor's own row, locked: it is the one this write deletes.
        await freshRole(tx, organizationId, context.userId, true);
        if (removesLastOwner(actorRole, null, await ownerCount(tx, organizationId)))
          return refused("last_owner");
        await recordEvent(
          tx,
          context,
          {
            action: "membership.removed",
            targetId: context.userId,
            metadata: { role: actorRole },
          },
          audit,
        );
        const deleted = await tx
          .delete(memberships)
          .where(row(context.userId))
          .returning({ id: memberships.id });
        if (deleted.length !== 1) throw new DataError("memberships.leave", "UNKNOWN");
        return done;
      });
    },
  };
}
