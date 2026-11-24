import {
  authorize,
  INVITATION_ROLES,
  mayInvite,
  mayRevokeInvitation,
  type InvitationRole,
  type JobQueues,
  type Permission,
  type Role,
} from "@saas/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { DataError, dataGuarded } from "../data-error.js";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import type { JobContext } from "../jobs/job-context.js";
import type { OrganizationJobs } from "../jobs/layer.js";
import type { Invitation } from "../models.js";
import { invitations, memberships, users } from "../schema/tables.js";
import { recordEvent, type AuditRequest } from "./audit.js";
import { freshRole, lockOrganization } from "./organization-lock.js";

// Invitations of ONE organization (ADR 0014; orgs-and-invites stop 4a; exceptions-register row 32 for the one raw statement).
//
// THE ORGANIZATION SCOPE (a member's request): create, list, revoke. Every write follows the order of organization-lock.ts:
//   1. the organization row FOR UPDATE (the organization's one mutex: two creates for one address run one after the other);
//   2. the actor's role read AGAIN under it (F7: the hook's role may be stale);
//   3. the action's permission on that fresh role, before anything about the target is looked at;
//   4. the role-assignment rule (mayInvite, mayRevokeInvitation) on the fresh role;
//   5. the write and its event: INSERT, then `invite.created`, then the job; or `invite.revoked`, then DELETE (D7: the target
//      exists when it is recorded, and the writer copies the invitee's address from the row, D8).
// The answer of create is the same whether or not the address has an account: no step reads whether a user exists, only whether
// one is a MEMBER of this organization (`already_member`, which an admin can already see in the member list, ADR 0002 rule 5).
//
// THE INSERT IS ONE RAW STATEMENT ON PURPOSE (the owner's decision 2 at the approval of stop 3, note N347). The runtime role may
// INSERT only four columns of invitations (migration 0007), and Drizzle names every column of a table and sends DEFAULT for the
// others, which PostgreSQL refuses (42501, note N341). So the statement names exactly organization_id, email, role and
// invited_by_user_id: the id, created_at and expires_at can come only from their defaults (the database's clock), and no row is
// born with a token hash. Every other statement of this file is the query builder.
//
// THE JOB SCOPE (the invitation.send handler, through a JobContext): `findForSend` and `storeTokenHash`. Bound to the job's
// organization. `findForSend` also decides D15 HERE, in the data layer: the inviter's role read again, `invitation:create` on it,
// and `mayInvite` for the invited role. So the worker never reads a role (the guard "only the hook reads a role in the apps",
// tools/src/policy/authorization-reach.ts) and gets back only what it needs to send: the id, the address and the expiry.

/** An invitation as a member's list shows it. Never the token hash: only whether one was stored (`sent`, D15's "Not sent"). */
export type { Invitation };

export type InvitationRefusal =
  /** The actor is no longer a member of the organization. */
  | "not_member"
  /** The actor's role, read now, may not do this (the permission, or the role-assignment rules of ADR 0004). */
  | "forbidden"
  /** The address belongs to a member of this organization already (409, ADR 0014). */
  | "already_member"
  /** A live invitation to this address exists in this organization (409 invitation_pending). */
  | "invitation_pending"
  /** No invitation with this id in this organization (an id of another organization is the same as an id of nobody). */
  | "not_found";

export type InvitationCreate =
  | { ok: true; invitation: Invitation }
  | { ok: false; reason: "not_member" | "forbidden" | "already_member" | "invitation_pending" };

export type InvitationRevoke =
  { ok: true } | { ok: false; reason: "not_member" | "forbidden" | "not_found" };

export interface InvitationsScope {
  /** Invites an address with a role (`invitation:create`, mayInvite; never owner, D4). Records `invite.created`, enqueues the email. */
  create(
    input: { email: string; role: InvitationRole },
    audit: AuditRequest,
  ): Promise<InvitationCreate>;
  /** The organization's invitations, oldest first: live, expired ("Expired") and not yet sent ("Not sent"). */
  list(): Promise<Invitation[]>;
  /** Revokes an invitation (`invitation:revoke`, mayRevokeInvitation). Records `invite.revoked` before the delete. */
  revoke(invitationId: string, audit: AuditRequest): Promise<InvitationRevoke>;
}

/** What the job needs to send one invitation: the address lives only in the handler's memory, for the send. No role, no inviter. */
export interface InvitationToSend {
  id: string;
  email: string;
  expiresAt: Date;
}

/**
 * What `findForSend` found: `gone` (no live invitation with this id in the job's organization: deleted, revoked, expired, or an id of
 * another organization), `inviter_refused` (D15: the inviter was removed, lost `invitation:create`, or may no longer grant this role),
 * or `ready` with what the email needs.
 */
export type InvitationSendCheck =
  | { status: "gone" }
  | { status: "inviter_refused" }
  | { status: "ready"; invitation: InvitationToSend };

export interface InvitationJobScope {
  /** The LIVE invitation with this id in the job's organization, its row locked until the transaction ends, and D15 decided on it. */
  findForSend(invitationId: string): Promise<InvitationSendCheck>;
  /** Stores the hash of a new token, replacing any earlier one (a retry makes the earlier link stop working). False when gone or expired. */
  storeTokenHash(invitationId: string, tokenHash: Buffer): Promise<boolean>;
}

/** The users CHECK on an address (migration 0006: no white space or control character, 3 to 254 characters), checked first. */
const ADDRESS = /^[^\s\p{Cc}]{3,254}$/u;
const INPUT_KEYS = ["email", "role"];
const HASH_BYTES = 32;

const listColumns = {
  id: invitations.id,
  email: invitations.email,
  role: invitations.role,
  invitedByUserId: invitations.invitedByUserId,
  createdAt: invitations.createdAt,
  expiresAt: invitations.expiresAt,
  sent: sql<boolean>`${invitations.tokenHash} IS NOT NULL`,
  expired: sql<boolean>`${invitations.expiresAt} <= now()`,
};

/** The role of a stored invitation. The CHECK allows only INVITATION_ROLES, so another value is a corrupted row: fail loudly. */
function asInvitationRole(value: string): InvitationRole {
  if (!isInvitationRole(value))
    throw new Error("an invitation holds a role that is not an invitation role");
  return value;
}

/** One of INVITATION_ROLES (the list itself, never a name written here: the role-name lint ban). */
function isInvitationRole(value: unknown): value is InvitationRole {
  return typeof value === "string" && (INVITATION_ROLES as readonly string[]).includes(value);
}

/** The input of create: exactly an address and a role, or INVALID_INPUT before any statement. */
function parseCreateInput(input: unknown): { email: string; role: InvitationRole } {
  const refuse = () => new DataError("invitations.create", "INVALID_INPUT");
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw refuse();
  if (Object.keys(input).some((key) => !INPUT_KEYS.includes(key))) throw refuse();
  const { email, role } = input as Record<string, unknown>;
  if (typeof email !== "string") throw refuse();
  const address = email.trim();
  if (!ADDRESS.test(address)) throw refuse();
  // D4: an invitation never grants owner. INVITATION_ROLES has no owner; the database CHECK is the second line.
  if (!isInvitationRole(role)) throw refuse();
  return { email: address, role };
}

export function invitationsRepository(
  tx: Tx,
  context: VerifiedContext,
  jobs: OrganizationJobs<JobQueues>,
): InvitationsScope {
  const organizationId = context.organizationId;
  const here = eq(invitations.organizationId, organizationId);

  /** Steps 1 to 3: the lock, the fresh role, the permission. The role, or the refusal. */
  const lockAndCheck = async (
    permission: Permission,
  ): Promise<{ role: Role } | { refusal: "not_member" | "forbidden" }> => {
    if (!(await lockOrganization(tx, organizationId))) return { refusal: "not_member" };
    const role = await freshRole(tx, organizationId, context.userId);
    if (role === null) return { refusal: "not_member" };
    if (!authorize({ userId: context.userId, role }, permission)) return { refusal: "forbidden" };
    return { role };
  };

  return {
    create(input, audit) {
      return dataGuarded("invitations.create", async () => {
        const { email, role } = parseCreateInput(input);
        const actor = await lockAndCheck("invitation:create");
        if ("refusal" in actor) return { ok: false, reason: actor.refusal };
        if (!mayInvite(actor.role, role)) return { ok: false, reason: "forbidden" };

        // A member of THIS organization only: whether the address has an account anywhere is never asked (ADR 0002 rule 5).
        const member = await tx
          .select({ id: memberships.id })
          .from(memberships)
          .innerJoin(users, eq(users.id, memberships.userId))
          .where(
            and(
              eq(memberships.organizationId, organizationId),
              sql`lower(${users.email}) = lower(${email})`,
            ),
          );
        if (member.length > 0) return { ok: false, reason: "already_member" };

        // One row per address and organization (the unique index on lower(email)). A live one is a 409; an expired one is
        // replaced in this transaction (ADR 0014 D9), with no event: it was recorded when it was created, and it grants nothing.
        const [existing] = await tx
          .select({ id: invitations.id, live: sql<boolean>`${invitations.expiresAt} > now()` })
          .from(invitations)
          .where(and(here, sql`lower(${invitations.email}) = lower(${email})`))
          .for("update");
        if (existing?.live === true) return { ok: false, reason: "invitation_pending" };
        if (existing !== undefined) {
          await tx.delete(invitations).where(and(here, eq(invitations.id, existing.id)));
        }

        // THE ONE RAW STATEMENT (register row 32): the four granted columns and nothing else.
        const inserted = await tx.execute<{
          id: string;
          email: string;
          role: string;
          invited_by_user_id: string;
          created_at: Date;
          expires_at: Date;
        }>(sql`
          INSERT INTO public.invitations (organization_id, email, role, invited_by_user_id)
          VALUES (${organizationId}::uuid, ${email}, ${role}, ${context.userId}::uuid)
          RETURNING id::text AS id, email, role, invited_by_user_id::text AS invited_by_user_id, created_at, expires_at`);
        const row = inserted.rows[0];
        if (row === undefined) throw new DataError("invitations.create", "UNKNOWN");

        // After the INSERT (D7): the writer finds the row in this organization and copies the address into the snapshot (D8).
        await recordEvent(
          tx,
          context,
          { action: "invite.created", targetId: row.id, metadata: { role } },
          audit,
        );
        // In THIS transaction (ADR 0005 rule 1): a rollback removes the job with the invitation. Ids only (rule 3).
        await jobs.enqueue("invitation.send", { invitationId: row.id });

        return {
          ok: true,
          invitation: {
            id: row.id,
            email: row.email,
            role: asInvitationRole(row.role),
            invitedByUserId: row.invited_by_user_id,
            createdAt: new Date(row.created_at),
            expiresAt: new Date(row.expires_at),
            sent: false,
            expired: false,
          },
        };
      });
    },

    list() {
      return dataGuarded("invitations.list", async () => {
        const rows = await tx
          .select(listColumns)
          .from(invitations)
          .where(here)
          .orderBy(asc(invitations.createdAt), asc(invitations.id));
        return rows.map((row) => ({ ...row, role: asInvitationRole(row.role) }));
      });
    },

    revoke(invitationId, audit) {
      return dataGuarded("invitations.revoke", async () => {
        if (!isUuid(invitationId)) throw new DataError("invitations.revoke", "INVALID_INPUT");
        const actor = await lockAndCheck("invitation:revoke");
        if ("refusal" in actor) return { ok: false, reason: actor.refusal };
        const [target] = await tx
          .select({ role: invitations.role })
          .from(invitations)
          .where(and(here, eq(invitations.id, invitationId)))
          .for("update");
        if (target === undefined) return { ok: false, reason: "not_found" };
        if (!mayRevokeInvitation(actor.role, asInvitationRole(target.role)))
          return { ok: false, reason: "forbidden" };
        // Before the DELETE (D7), so the writer still finds the row and copies the invitee's address (D8).
        await recordEvent(
          tx,
          context,
          { action: "invite.revoked", targetId: invitationId, metadata: {} },
          audit,
        );
        const deleted = await tx
          .delete(invitations)
          .where(and(here, eq(invitations.id, invitationId)))
          .returning({ id: invitations.id });
        if (deleted.length !== 1) throw new DataError("invitations.revoke", "UNKNOWN");
        return { ok: true };
      });
    },
  };
}

export function invitationJobRepository(tx: Tx, context: JobContext): InvitationJobScope {
  const here = eq(invitations.organizationId, context.organizationId);
  const live = sql`${invitations.expiresAt} > now()`;
  return {
    findForSend(invitationId) {
      return dataGuarded("invitations.findForSend", async () => {
        if (!isUuid(invitationId)) return { status: "gone" } as const;
        // Locked: a revoke that comes now waits for this transaction; one that committed first leaves nothing to find.
        const [row] = await tx
          .select({
            id: invitations.id,
            email: invitations.email,
            role: invitations.role,
            invitedByUserId: invitations.invitedByUserId,
            expiresAt: invitations.expiresAt,
          })
          .from(invitations)
          .where(and(here, eq(invitations.id, invitationId), live))
          .for("update");
        if (row === undefined) return { status: "gone" } as const;
        // D15, on the inviter's membership as it is NOW: removed, demoted below invitation:create, or below the role assignment rule
        // for the invited role (an owner demoted to admin no longer sends an admin invitation).
        const inviterRole = await freshRole(tx, context.organizationId, row.invitedByUserId);
        if (
          inviterRole === null ||
          !authorize({ userId: row.invitedByUserId, role: inviterRole }, "invitation:create") ||
          !mayInvite(inviterRole, asInvitationRole(row.role))
        )
          return { status: "inviter_refused" } as const;
        return {
          status: "ready",
          invitation: { id: row.id, email: row.email, expiresAt: row.expiresAt },
        } as const;
      });
    },

    storeTokenHash(invitationId, tokenHash) {
      return dataGuarded("invitations.storeTokenHash", async () => {
        if (!isUuid(invitationId) || !Buffer.isBuffer(tokenHash) || tokenHash.length !== HASH_BYTES)
          throw new DataError("invitations.storeTokenHash", "INVALID_INPUT");
        const updated = await tx
          .update(invitations)
          .set({ tokenHash })
          .where(and(here, eq(invitations.id, invitationId), live))
          .returning({ id: invitations.id });
        return updated.length === 1;
      });
    },
  };
}
