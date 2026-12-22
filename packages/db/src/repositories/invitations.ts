import {
  authorize,
  INVITATION_ROLES,
  isDemoAddress,
  isReservedDemoAddress,
  mayInvite,
  mayRevokeInvitation,
  type InvitationRole,
  type JobQueues,
  type Permission,
  type Role,
} from "@saas/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { asDigest } from "../auth-input.js";
import { DataError, dataGuarded, sqlState } from "../data-error.js";
import { lockOrInsertByEmail, userHasAddress } from "../email.js";
import { asRole, isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import type { JobContext } from "../jobs/job-context.js";
import type { OrganizationJobs } from "../jobs/layer.js";
import type { Invitation } from "../models.js";
import {
  authTokens,
  demoOrganizations,
  invitations,
  memberships,
  organizations,
  users,
} from "../schema/tables.js";
import { recordEvent, recordForNewMembership, type AuditRequest } from "./audit.js";
import { credentialsRepository, isArgon2idHash } from "./credentials.js";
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
  /**
   * The address's domain is not allowed in this organization (going-public stop 6.2, M9): a demo organization invites only addresses at
   * the reserved demo domain, and a real one never invites an address under it (400 address_domain_refused).
   */
  | "address_domain"
  /** No invitation with this id in this organization (an id of another organization is the same as an id of nobody). */
  | "not_found";

export type InvitationCreate =
  | { ok: true; invitation: Invitation }
  | {
      ok: false;
      reason:
        "not_member" | "forbidden" | "already_member" | "invitation_pending" | "address_domain";
    };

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

        // The reserved demo domain (going-public stop 6.2, M9), under the organization's lock: a demo organization (a demo_organizations
        // row, which is never removed) invites only fictional people at `demo.example`, so a demo stores no real address and its accept
        // never meets a real account (N448 R6); a real organization never invites an address under that domain, which only the demo uses.
        const [demo] = await tx
          .select({ organizationId: demoOrganizations.organizationId })
          .from(demoOrganizations)
          .where(eq(demoOrganizations.organizationId, organizationId));
        if (demo === undefined ? isReservedDemoAddress(email) : !isDemoAddress(email)) {
          return { ok: false, reason: "address_domain" };
        }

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

// ---- ACCEPT AND REGISTER (orgs-and-invites stop 4b; register row 12, two named functions; ADR 0014 D2, D3, D6, D7, D8) ------------------
//
// Both consume an invitation by the HASH of the token in the link (the caller hashes it; the token itself never reaches this file). Every
// bad token, whatever the reason (unknown, expired, revoked, already used, not a digest), is the ONE refusal `invalid_invitation`, so a
// token holder learns nothing about which it was; the invited address is never in a result. Who wins when two consumers race is decided
// by the LIVE row selected FOR UPDATE under the organization's lock (ADR 0014 "Single use and expiry", the owner's choice A at stop 4b):
// the second waits for the lock, then finds nothing. The event is recorded BEFORE the delete (D7), so the writer still finds the row and
// copies the invitee's address into a NEW snapshot (D8; F5: a snapshot is never updated), and its author is the membership just inserted
// (the package-private writer, D6).
//
// THE LOCK ORDERS (ADR 0014 "The one lock order", and the amendment of stop 4b):
//   accept    the invitation read with no lock; the organizations row FOR UPDATE; the invitation row FOR UPDATE; the membership; the audit
//             tables. The person's users row is only read (D3), never locked.
//   register  the invitation read with no lock; the users row found or inserted and locked (FOR NO KEY UPDATE); its auth_tokens and
//             user_credentials; then the organizations row, the invitation row, the membership, the audit tables. Users BEFORE the
//             organization, the order of ADR 0013 (users, then tokens, credentials, sessions) followed by ADR 0014's.

/** Accept's answer. A refusal changes nothing. */
export type InvitationAccept =
  | { ok: true; organizationId: string }
  | {
      ok: false;
      /** Unknown, expired, revoked, used or malformed: the one 400 of ADR 0014. */
      reason:
        | "invalid_invitation"
        /** D3: the signed-in person's address is not the invited one. The invited address is never shown. */
        | "invitation_for_another_account"
        /** Already a member of the organization: nothing changes, and the invitation stays (ADR 0014; the owner's choice A at stop 4b). */
        | "already_member";
    };

/** Register's answer: the same `ok` for a new person and an adopted unverified account (D2). A refusal changes nothing. */
export type InvitationRegister =
  | { ok: true }
  | {
      ok: false;
      /** `password_rejected`: the caller's address check refused the password (verify's rule; orgs-and-invites stop 5). */
      reason: "invalid_invitation" | "log_in_to_accept" | "password_rejected";
    };

export interface InvitationAcceptScope {
  /** Accepts an invitation for the signed-in person (the user `withUser` was bound to): the membership, invite.accepted, the row gone. */
  accept(tokenHash: Uint8Array, audit: AuditRequest): Promise<InvitationAccept>;
}

export interface InvitationRegisterInput {
  /** SHA-256 of the token in the link. */
  tokenHash: Uint8Array;
  /** The name the invitee typed: the users CHECK (not blank, at most 200). */
  name: string;
  /** The argon2id hash of the invitee's password, computed by the caller OUTSIDE the transaction (no hash runs inside one). */
  passwordHash: string;
  /**
   * The rule of the password policy that needs the address (the password must not be the address or its local part), as verify applies it
   * after its consume (ADR 0013, N221): called with the invited address once the invitation is found, before any write. False refuses with
   * `password_rejected` and nothing is written. The address never leaves this function in a result.
   */
  passwordAllowedFor?: (email: string) => boolean;
}

export interface Pending {
  id: string;
  organizationId: string;
  email: string;
  role: InvitationRole;
}

const pendingColumns = {
  id: invitations.id,
  organizationId: invitations.organizationId,
  email: invitations.email,
  role: invitations.role,
};
const liveWithHash = (tokenHash: Buffer) =>
  and(eq(invitations.tokenHash, tokenHash), sql`${invitations.expiresAt} > now()`);
const INVALID = { ok: false, reason: "invalid_invitation" } as const;

/** The live invitation with this token, read with NO lock: an unknown token stops here, before any lock is taken. Also the demo accept's. */
export async function peekByToken(tx: Tx, tokenHash: Buffer): Promise<Pending | null> {
  const [row] = await tx.select(pendingColumns).from(invitations).where(liveWithHash(tokenHash));
  return row === undefined ? null : { ...row, role: asInvitationRole(row.role) };
}

/** Under the organization's lock: the same live invitation, its row locked. Null when another consumer or a revoke took it first. */
export async function claimByToken(
  tx: Tx,
  tokenHash: Buffer,
  organizationId: string,
): Promise<Pending | null> {
  const [row] = await tx
    .select(pendingColumns)
    .from(invitations)
    .where(and(eq(invitations.organizationId, organizationId), liveWithHash(tokenHash)))
    .for("update");
  return row === undefined ? null : { ...row, role: asInvitationRole(row.role) };
}

/**
 * The membership with the invited role, invite.accepted by it (before the delete, D7), then the invitation row deleted. Shared with the
 * demo accept (register row 37), whose invitee is a demo user it has just made; a Demo inbox message goes with the row (CASCADE, N450).
 */
export async function join(
  tx: Tx,
  invitation: Pending,
  userId: string,
  audit: AuditRequest,
  operation: string,
): Promise<void> {
  const [membership] = await tx
    .insert(memberships)
    .values({ organizationId: invitation.organizationId, userId, role: invitation.role })
    .returning({
      organizationId: memberships.organizationId,
      userId: memberships.userId,
      role: memberships.role,
    });
  if (membership === undefined) throw new DataError(operation, "UNKNOWN");
  await recordForNewMembership(
    tx,
    { ...membership, role: asRole(membership.role) },
    { action: "invite.accepted", targetId: invitation.id, metadata: { role: invitation.role } },
    audit,
  );
  const deleted = await tx
    .delete(invitations)
    .where(
      and(
        eq(invitations.organizationId, invitation.organizationId),
        eq(invitations.id, invitation.id),
      ),
    )
    .returning({ id: invitations.id });
  if (deleted.length !== 1) throw new DataError(operation, "UNKNOWN");
}

/** Accept, bound to the authenticated user's id (register row 12; reached only through withUser, API routes only). */
export function invitationAcceptRepository(tx: Tx, userId: string): InvitationAcceptScope {
  return {
    accept(tokenHash, audit) {
      return dataGuarded("invitations.accept", async () => {
        const hash = asDigest(tokenHash);
        if (hash === null) return INVALID;
        const seen = await peekByToken(tx, hash);
        if (seen === null) return INVALID;
        if (!(await lockOrganization(tx, seen.organizationId))) return INVALID;
        const claimed = await claimByToken(tx, hash, seen.organizationId);
        if (claimed === null) return INVALID;
        // D3 before anything else about the person: a different account learns nothing about who is a member.
        if (!(await userHasAddress(tx, userId, claimed.email)))
          return { ok: false, reason: "invitation_for_another_account" };
        if ((await freshRole(tx, claimed.organizationId, userId)) !== null)
          return { ok: false, reason: "already_member" };
        await join(tx, claimed, userId, audit, "invitations.accept");
        return { ok: true, organizationId: claimed.organizationId };
      });
    },
  };
}

/** Thrown inside register's transaction to roll it back and answer `result` (a user row inserted or adopted is undone). */
export class RegistrationRefusal extends Error {
  override name = "RegistrationRefusal";
  constructor(readonly result: Extract<InvitationRegister, { ok: false }>) {
    super(result.reason);
  }
}

/**
 * Register from the link (ADR 0014 D2 A and the adoption of N324), in the caller's transaction (database.ts rolls it back on a refusal).
 * A new address gets a verified user; an UNVERIFIED account is adopted: the same id, marked verified, the invitee's password and name,
 * and every live token of that user deleted, so its old verification link stops working. The answer is the same for both. A VERIFIED
 * account is `log_in_to_accept`, and the invitation stays. No session is created here: the person logs in next.
 */
export async function registerByInvitationIn(
  tx: Tx,
  input: InvitationRegisterInput,
  audit: AuditRequest,
): Promise<{ ok: true }> {
  // A failed statement leaves as the neutral DataError (its message would quote the address or the name); a refusal passes through so
  // that the caller rolls back and answers it.
  try {
    return await registerSteps(tx, input, audit);
  } catch (error) {
    if (error instanceof RegistrationRefusal || error instanceof DataError) throw error;
    throw new DataError("invitations.register", sqlState(error));
  }
}

async function registerSteps(
  tx: Tx,
  input: InvitationRegisterInput,
  audit: AuditRequest,
): Promise<{ ok: true }> {
  const operation = "invitations.register";
  const given = (input ?? {}) as Partial<InvitationRegisterInput>;
  const hash = asDigest(given.tokenHash);
  if (hash === null) throw new RegistrationRefusal(INVALID);
  if (typeof given.name !== "string" || !/\S/.test(given.name) || given.name.length > 200)
    throw new DataError(operation, "INVALID_INPUT");
  if (!isArgon2idHash(given.passwordHash)) throw new DataError(operation, "INVALID_INPUT");
  const name = given.name;
  const passwordHash = given.passwordHash;

  // 1. The invitation with no lock: an unknown token stops before any lock.
  const seen = await peekByToken(tx, hash);
  if (seen === null) throw new RegistrationRefusal(INVALID);
  if (given.passwordAllowedFor !== undefined && !given.passwordAllowedFor(seen.email))
    throw new RegistrationRefusal({ ok: false, reason: "password_rejected" });
  // 2. The users row of the invited address, found or inserted, and locked: the users row first (ADR 0013's order).
  const user = await lockOrInsertByEmail(tx, { email: seen.email, name });
  // A second register of the same token, or a revoke, may have committed while this waited for the row: read again (no lock).
  if ((await peekByToken(tx, hash)) === null) throw new RegistrationRefusal(INVALID);
  // 3. A verified account must log in to accept; nothing is changed and the invitation stays.
  if (user.emailVerifiedAt !== null)
    throw new RegistrationRefusal({ ok: false, reason: "log_in_to_accept" });
  // 4. Adopt or complete the row: its live tokens deleted (the old verification link dies), the credential, verified, the name.
  await tx.delete(authTokens).where(eq(authTokens.userId, user.id));
  await credentialsRepository(tx).set(user.id, passwordHash);
  const updated = await tx
    .update(users)
    .set({
      name,
      updatedAt: sql`now()`,
      emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())`,
    })
    .where(eq(users.id, user.id))
    .returning({ id: users.id });
  if (updated.length !== 1) throw new DataError(operation, "UNKNOWN");
  // 5. Then the organization (ADR 0014's order), the invitation under its lock, the membership, the event, the delete.
  if (!(await lockOrganization(tx, seen.organizationId))) throw new RegistrationRefusal(INVALID);
  const claimed = await claimByToken(tx, hash, seen.organizationId);
  if (claimed === null) throw new RegistrationRefusal(INVALID);
  // An unverified account cannot hold a membership (it has no session to accept with), so this is a broken invariant, not an answer.
  if ((await freshRole(tx, claimed.organizationId, user.id)) !== null)
    throw new DataError(operation, "UNKNOWN");
  await join(tx, claimed, user.id, audit, operation);
  return { ok: true };
}

/** What preview shows (ADR 0014): the organization's name and the role. Nothing about the invitee, the inviter or the expiry. */
export interface InvitationPreview {
  organizationName: string;
  role: InvitationRole;
}

/**
 * The third named function of register row 12 (orgs-and-invites stop 5): the public preview of a link. One read, no lock, nothing written:
 * the LIVE invitation with this token hash joined to its organization's name. Every bad token (unknown, expired, revoked, used, never sent,
 * malformed) is null, the one 400 of the route; the invited address is never read out.
 */
export async function previewInvitationIn(
  tx: Tx,
  tokenHash: Uint8Array,
): Promise<InvitationPreview | null> {
  const hash = asDigest(tokenHash);
  if (hash === null) return null;
  return dataGuarded("invitations.preview", async () => {
    const [row] = await tx
      .select({ organizationName: organizations.name, role: invitations.role })
      .from(invitations)
      .innerJoin(organizations, eq(organizations.id, invitations.organizationId))
      .where(liveWithHash(hash));
    return row === undefined
      ? null
      : { organizationName: row.organizationName, role: asInvitationRole(row.role) };
  });
}
