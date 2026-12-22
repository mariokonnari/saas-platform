import { randomBytes } from "node:crypto";
import { DEMO_EMAIL_DOMAIN, INVITATION_ROLES, ROLES, type InvitationRole } from "@saas/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import { AuthDataError, asDigest } from "../auth-input.js";
import type { VerifiedContext } from "../context.js";
import { DataError, sqlState } from "../data-error.js";
import { asRole, isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import {
  demoInbox,
  demoMembers,
  demoOrganizations,
  invitations,
  memberships,
  organizations,
  projects,
  sessions,
  users,
} from "../schema/tables.js";
import { recordForDemoMember, recordForDemoSeed, type AuditRequest } from "./audit.js";
import { claimByToken, join, peekByToken } from "./invitations.js";
import { freshRole, lockOrganization } from "./organization-lock.js";
import { sessionsRepository } from "./sessions.js";

// THE DEMO (going-public stop 6, sub-step 6.1; ADR 0016's amendment of 2026-12-22; brief notes N448 to N450; register rows 35 to 37, and
// row 39 for this file's raw SQL). A visitor gets a private demo organization of their own, full of fictional people, and can switch
// between those people. Read it for five rules:
//
//   1. A DEMO IS ROWS OF ITS OWN ORGANIZATION. `demo_organizations` marks the organization and holds its end (24 hours, the database's
//      clock); `demo_members` marks a person as a passwordless member of exactly one demo. No column of users or sessions says "demo".
//   2. NO INPUT NAMES AN ORGANIZATION. The seed makes a new one; the switch and the demo accept find the caller's demo from the
//      caller's own user id (the one `withUser` was bound to), and everything they touch must be in THAT demo.
//   3. ONE REFUSAL. Every way a switch or a demo accept can fail (not a demo member, the demo over, a person or a token of another demo,
//      a real user, a removed member, a malformed id, a session that is not the caller's own) is the same `{ ok: false, reason:
//      "refused" }`, and every check comes before the first write, so a refusal writes nothing.
//   4. A SESSION NEVER OUTLIVES ITS DEMO. The new session is made by `sessions.create`, which clamps both expiries to the demo's end in
//      its own statement (sessions.ts rule 5), so the clamp is not this file's to forget.
//   5. EVERY CHANGE IS AUDITED. The seed's events are by the system actor `demo-seed` (C6 A); a switch, also the one inside a demo
//      accept, records `demo.identity_switched` by the person the visitor was, about the person they become (N449 Q2).
//
// The lock order is the one of ADR 0014: the organization row FOR UPDATE, then the invitation, the membership, the audit tables; the
// demo rows and the session after the organization. The users row of a person the accept makes is new, so nothing else can hold it.

/** The new session the caller made the id and CSRF token for: only the digest of the id reaches the database (as `sessions.create`). */
export interface DemoSessionInput {
  idHash: Uint8Array;
  csrfToken: string;
  idleSeconds: number;
  absoluteSeconds: number;
}

/** A session swap: the caller's own session (its digest) ends, and `next` begins for the person switched to. */
export interface DemoSessionSwap {
  current: Uint8Array;
  next: DemoSessionInput;
}

/** What a new demo gives its visitor: their organization, who they are in it (its owner), and when it ends. */
export interface DemoStart {
  organizationId: string;
  userId: string;
  expiresAt: Date;
}

/** The demo a user belongs to, read by their id (register row 36). `live` is decided by the database's clock. */
export interface DemoIdentity {
  organizationId: string;
  expiresAt: Date;
  live: boolean;
}

/** The answer of a switch and of a demo accept: who the visitor is now, or the one refusal. */
export type DemoSwitch =
  | { ok: true; organizationId: string; userId: string; expiresAt: Date }
  | { ok: false; reason: "refused" };

/** The named user-scoped functions of the demo (register rows 36 and 37), bound to the user `withUser` was given. */
export interface DemoUserScope {
  /** This user's demo, or null for a user who is not a demo member. */
  identity(): Promise<DemoIdentity | null>;
  /** "View as" (C4 A): becomes another person of the SAME live demo, who is still a member of it. */
  switchMember(
    targetUserId: string,
    swap: DemoSessionSwap,
    audit: AuditRequest,
  ): Promise<DemoSwitch>;
  /** "Join as the invitee" (C5 A): an invitation of the caller's own live demo, by the hash of its token, makes a new demo member. */
  acceptInvitation(
    tokenHash: Uint8Array,
    swap: DemoSessionSwap,
    audit: AuditRequest,
  ): Promise<DemoSwitch>;
}

/** One message of the Demo inbox: the invitation it is about and its raw link (register row 38). */
export interface DemoInboxMessage {
  id: string;
  invitationId: string;
  email: string;
  role: InvitationRole;
  linkToken: string;
  createdAt: Date;
  expiresAt: Date;
}

/** The Demo inbox of the context's organization (empty for a real one, which can hold no message: the key to demo_organizations). */
export interface DemoInboxScope {
  list(): Promise<DemoInboxMessage[]>;
}

const REFUSED = { ok: false, reason: "refused" } as const;

// THE SEED (C6 A). One person per role, in the order of ROLES (the visitor starts as the first, the owner); three projects; two
// pending invitations. Names and addresses are fictional; each address gets a random tag, because an address is unique across every
// demo (users is global). Roles are taken from the constants, never written by name (the role-name rule).
const SEED_PEOPLE = [
  { local: "maya.chen", name: "Maya Chen" },
  { local: "tomas.rivera", name: "Tomas Rivera" },
  { local: "priya.natarajan", name: "Priya Natarajan" },
  { local: "sam.okafor", name: "Sam Okafor" },
] as const;
const SEED_ORGANIZATION_NAME = "Lumen Works (demo)";
/** `by` is the index of the person in SEED_PEOPLE who created the project. */
const SEED_PROJECTS = [
  { name: "Website redesign", by: 0 },
  { name: "Customer onboarding", by: 1 },
  { name: "Mobile app beta", by: 2 },
] as const;
/** `role` is an index into INVITATION_ROLES; `by` the person who invites. */
const SEED_INVITATIONS = [
  { local: "jordan.lee", role: 1, by: 1 },
  { local: "alex.kim", role: 2, by: 0 },
] as const;

/** RFC 5321's limit for a local part: an invited address may be up to 254 characters, and the tag must still fit the users CHECK. */
const LOCAL_MAX = 64;

/** A fictional person's address: unique across demos by its 48-bit random tag, always at the reserved domain (N450), at most 90 characters. */
const demoAddress = (local: string) =>
  `${local.slice(0, LOCAL_MAX)}.${randomBytes(6).toString("hex")}@${DEMO_EMAIL_DOMAIN}`;

/** The local part of an invited address, as the name of the person the demo accept makes: "jordan.lee" becomes "Jordan Lee". */
function nameFromAddress(email: string): string {
  const local = email.slice(0, Math.max(0, email.lastIndexOf("@"))) || "Invitee";
  const words = local
    .split(/[._+-]+/)
    .filter((word) => word !== "")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  return (words.join(" ") || "Invitee").slice(0, 200);
}

/** The demo's own errors pass through; anything else leaves as a neutral DataError with no value (as `dataGuarded`). */
async function demoGuarded<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DataError || error instanceof AuthDataError) throw error;
    throw new DataError(operation, sqlState(error));
  }
}

/** Inserts one invitation with the four granted columns only (as register row 32: Drizzle's insert would name every column). */
async function insertInvitation(
  tx: Tx,
  organizationId: string,
  email: string,
  role: InvitationRole,
  invitedByUserId: string,
): Promise<string> {
  const inserted = await tx.execute<{ id: string }>(sql`
    INSERT INTO public.invitations (organization_id, email, role, invited_by_user_id)
    VALUES (${organizationId}::uuid, ${email}, ${role}, ${invitedByUserId}::uuid)
    RETURNING id::text AS id`);
  const row = inserted.rows[0];
  if (row === undefined) throw new DataError("demo.create", "UNKNOWN");
  return row.id;
}

/** A fictional person: verified (so no adoption path of N324 can apply), with no credential (so the login form never opens it). */
async function insertDemoPerson(
  tx: Tx,
  organizationId: string,
  person: { email: string; name: string },
  operation: string,
): Promise<string> {
  const [user] = await tx
    .insert(users)
    .values({ email: person.email, name: person.name, emailVerifiedAt: sql`now()` })
    .returning({ id: users.id });
  if (user === undefined) throw new DataError(operation, "UNKNOWN");
  await tx.insert(demoMembers).values({ userId: user.id, organizationId });
  return user.id;
}

/**
 * REGISTER ROW 35: a new demo organization and everything in it, in the caller's ONE transaction, with no organization context and no
 * session (the visitor has neither yet). It takes no input that names an organization or a person, writes rows of the new organization
 * only (and the new people's users rows), records every event by the system actor, and ends with the visitor's session as the owner.
 */
export async function createDemoOrganizationIn(
  tx: Tx,
  session: DemoSessionInput,
  audit: AuditRequest,
): Promise<DemoStart> {
  const operation = "demo.create";
  return demoGuarded(operation, async () => {
    const [organization] = await tx
      .insert(organizations)
      .values({ name: SEED_ORGANIZATION_NAME })
      .returning({ id: organizations.id });
    if (organization === undefined) throw new DataError(operation, "UNKNOWN");
    const organizationId = organization.id;

    // The ONE column the runtime role may insert (migration 0011): both times come from their defaults, the database's clock.
    const marked = await tx.execute<{ expires_at: Date }>(sql`
      INSERT INTO public.demo_organizations (organization_id) VALUES (${organizationId}::uuid)
      RETURNING expires_at`);
    const expiresAt = marked.rows[0]?.expires_at;
    if (expiresAt === undefined) throw new DataError(operation, "UNKNOWN");

    const people: string[] = [];
    for (const [index, person] of SEED_PEOPLE.entries()) {
      const userId = await insertDemoPerson(
        tx,
        organizationId,
        { email: demoAddress(person.local), name: person.name },
        operation,
      );
      const role = ROLES[index]!;
      await tx.insert(memberships).values({ organizationId, userId, role });
      await recordForDemoSeed(
        tx,
        organizationId,
        { action: "membership.added", targetId: userId, metadata: { role } },
        audit,
      );
      people.push(userId);
    }

    for (const project of SEED_PROJECTS) {
      const [row] = await tx
        .insert(projects)
        .values({ organizationId, name: project.name, createdByUserId: people[project.by]! })
        .returning({ id: projects.id });
      if (row === undefined) throw new DataError(operation, "UNKNOWN");
      await recordForDemoSeed(
        tx,
        organizationId,
        { action: "project.created", targetId: row.id, metadata: {} },
        audit,
      );
    }

    for (const invitation of SEED_INVITATIONS) {
      const role = INVITATION_ROLES[invitation.role]!;
      const id = await insertInvitation(
        tx,
        organizationId,
        `${invitation.local}@${DEMO_EMAIL_DOMAIN}`,
        role,
        people[invitation.by]!,
      );
      await recordForDemoSeed(
        tx,
        organizationId,
        { action: "invite.created", targetId: id, metadata: { role } },
        audit,
      );
    }

    // The visitor starts as the owner. `sessions.create` clamps the session to the demo's end (rule 4).
    const visitor = people[0]!;
    await sessionsRepository(tx).create({ ...session, userId: visitor });
    return { organizationId, userId: visitor, expiresAt: new Date(expiresAt) };
  });
}

/** The demo this user belongs to and its end, by the user's id. Null for a user who is not a demo member. */
async function demoOf(tx: Tx, userId: string): Promise<DemoIdentity | null> {
  const [row] = await tx
    .select({
      organizationId: demoMembers.organizationId,
      expiresAt: demoOrganizations.expiresAt,
      live: sql<boolean>`${demoOrganizations.expiresAt} > now()`,
    })
    .from(demoMembers)
    .innerJoin(demoOrganizations, eq(demoOrganizations.organizationId, demoMembers.organizationId))
    .where(eq(demoMembers.userId, userId));
  return row ?? null;
}

/**
 * The caller as a member of their own demo: the membership joined to the caller's demo_members row of the SAME organization (M3: a
 * real user who is a member of a demo organization is not a demo caller). Null when the user is not a demo member, or no longer a
 * member of their demo.
 */
async function demoCaller(
  tx: Tx,
  userId: string,
): Promise<(DemoIdentity & { role: string }) | null> {
  const [row] = await tx
    .select({
      organizationId: memberships.organizationId,
      role: memberships.role,
      expiresAt: demoOrganizations.expiresAt,
      live: sql<boolean>`${demoOrganizations.expiresAt} > now()`,
    })
    .from(memberships)
    .innerJoin(
      demoMembers,
      and(
        eq(demoMembers.userId, memberships.userId),
        eq(demoMembers.organizationId, memberships.organizationId),
      ),
    )
    .innerJoin(demoOrganizations, eq(demoOrganizations.organizationId, memberships.organizationId))
    .where(eq(memberships.userId, userId));
  return row ?? null;
}

/**
 * The caller's own live session, locked until the transaction ends: by its digest AND its user, so a digest of someone else's session
 * finds nothing. Checked BEFORE anything is written, so a refusal here leaves nothing behind.
 */
async function lockOwnSession(tx: Tx, userId: string, current: Uint8Array): Promise<Buffer | null> {
  const digest = asDigest(current);
  if (digest === null) return null;
  const [row] = await tx
    .select({ userId: sessions.userId })
    .from(sessions)
    .where(
      and(
        eq(sessions.idHash, digest),
        eq(sessions.userId, userId),
        sql`${sessions.idleExpiresAt} > now()`,
        sql`${sessions.absoluteExpiresAt} > now()`,
      ),
    )
    .for("update");
  return row === undefined ? null : digest;
}

/** The rest of every switch: the caller's session (locked by `lockOwnSession`) ends, the target's begins (clamped), and the event. */
async function swapSession(
  tx: Tx,
  caller: { userId: string; organizationId: string; role: string },
  targetUserId: string,
  current: Buffer,
  next: DemoSessionInput,
  audit: AuditRequest,
  operation: string,
): Promise<void> {
  const ended = await tx
    .delete(sessions)
    .where(and(eq(sessions.idHash, current), eq(sessions.userId, caller.userId)))
    .returning({ userId: sessions.userId });
  // The row is locked by this transaction, so it cannot have gone: a broken invariant, not an answer.
  if (ended.length !== 1) throw new DataError(operation, "UNKNOWN");
  await sessionsRepository(tx).create({ ...next, userId: targetUserId });
  await recordForDemoMember(
    tx,
    { organizationId: caller.organizationId, userId: caller.userId, role: asRole(caller.role) },
    { action: "demo.identity_switched", targetId: targetUserId, metadata: {} },
    audit,
  );
}

/** Register rows 36 and 37: bound to the authenticated user's id; reached only through `withUser` (API routes only). */
export function demoUserRepository(tx: Tx, userId: string): DemoUserScope {
  return {
    identity() {
      return demoGuarded("demo.identity", async () => {
        if (!isUuid(userId)) return null;
        return demoOf(tx, userId);
      });
    },

    switchMember(targetUserId, swap, audit) {
      return demoGuarded("demo.switch", async (): Promise<DemoSwitch> => {
        if (!isUuid(userId) || !isUuid(targetUserId)) return REFUSED;
        const seen = await demoCaller(tx, userId);
        if (seen === null || !seen.live) return REFUSED;
        const current = await lockOwnSession(tx, userId, swap.current);
        if (current === null) return REFUSED;
        if (!(await lockOrganization(tx, seen.organizationId))) return REFUSED;
        // Under the lock, the caller's role again (a removal or a demotion that committed first is seen).
        const role = await freshRole(tx, seen.organizationId, userId);
        if (role === null) return REFUSED;
        // The target: a member of the caller's demo organization (M1) who is a demo member of it (M2).
        const [target] = await tx
          .select({ userId: memberships.userId })
          .from(memberships)
          .innerJoin(
            demoMembers,
            and(
              eq(demoMembers.userId, memberships.userId),
              eq(demoMembers.organizationId, memberships.organizationId),
            ),
          )
          .where(
            and(
              eq(memberships.organizationId, seen.organizationId),
              eq(memberships.userId, targetUserId),
            ),
          );
        if (target === undefined) return REFUSED;
        const caller = { userId, organizationId: seen.organizationId, role };
        await swapSession(tx, caller, target.userId, current, swap.next, audit, "demo.switch");
        return {
          ok: true,
          organizationId: seen.organizationId,
          userId: target.userId,
          expiresAt: seen.expiresAt,
        } as const;
      });
    },

    acceptInvitation(tokenHash, swap, audit) {
      return demoGuarded("demo.accept", async (): Promise<DemoSwitch> => {
        const hash = asDigest(tokenHash);
        if (hash === null || !isUuid(userId)) return REFUSED;
        const seen = await demoCaller(tx, userId);
        if (seen === null) return REFUSED;
        // M10: no accept after the demo's end, whatever the invitation's own expiry says.
        if (!seen.live) return REFUSED;
        const current = await lockOwnSession(tx, userId, swap.current);
        if (current === null) return REFUSED;
        // The token is compared only by its hash (the stored one; never demo_inbox's raw link), live, with no lock yet.
        const invitation = await peekByToken(tx, hash);
        if (invitation === null) return REFUSED;
        // M11: an invitation of the caller's own demo only.
        if (invitation.organizationId !== seen.organizationId) return REFUSED;
        if (!(await lockOrganization(tx, invitation.organizationId))) return REFUSED;
        const claimed = await claimByToken(tx, hash, invitation.organizationId);
        if (claimed === null) return REFUSED;
        const role = await freshRole(tx, seen.organizationId, userId);
        if (role === null) return REFUSED;
        // The invitee: a new fictional person of THIS demo, at the reserved domain, with no credential.
        const local = claimed.email.slice(0, Math.max(0, claimed.email.lastIndexOf("@")));
        const invitee = await insertDemoPerson(
          tx,
          claimed.organizationId,
          { email: demoAddress(local || "invitee"), name: nameFromAddress(claimed.email) },
          "demo.accept",
        );
        // The membership, invite.accepted by it, the invitation deleted (and its inbox message with it), as register-by-invitation.
        await join(tx, claimed, invitee, audit, "demo.accept");
        const caller = { userId, organizationId: seen.organizationId, role };
        await swapSession(tx, caller, invitee, current, swap.next, audit, "demo.accept");
        return {
          ok: true,
          organizationId: seen.organizationId,
          userId: invitee,
          expiresAt: seen.expiresAt,
        } as const;
      });
    },
  };
}

/** The Demo inbox of ONE organization: the context's (register row 38: a row is read only through its own organization's scope). */
export function demoInboxRepository(tx: Tx, context: VerifiedContext): DemoInboxScope {
  return {
    list() {
      return demoGuarded("demoInbox.list", async () => {
        const rows = await tx
          .select({
            id: demoInbox.id,
            invitationId: demoInbox.invitationId,
            email: invitations.email,
            role: invitations.role,
            linkToken: demoInbox.linkToken,
            createdAt: demoInbox.createdAt,
            expiresAt: invitations.expiresAt,
          })
          .from(demoInbox)
          .innerJoin(
            invitations,
            and(
              eq(invitations.organizationId, demoInbox.organizationId),
              eq(invitations.id, demoInbox.invitationId),
            ),
          )
          // M14: this organization's messages only.
          .where(eq(demoInbox.organizationId, context.organizationId))
          .orderBy(asc(demoInbox.createdAt), asc(demoInbox.id));
        return rows.map((row) => ({ ...row, role: asInvitationRole(row.role) }));
      });
    },
  };
}

function asInvitationRole(value: string): InvitationRole {
  if (!(INVITATION_ROLES as readonly string[]).includes(value))
    throw new Error("an invitation holds a role that is not an invitation role");
  return value as InvitationRole;
}
