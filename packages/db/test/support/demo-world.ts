import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import {
  createDemoOrganization,
  verifyMembership,
  type Database,
  type DemoSessionInput,
  type DemoSessionSwap,
  type VerifiedContext,
} from "../../src/index.js";
import type { CloneDatabase, trackClones } from "./harness.js";
import { addMember, newOrganization, newUser, openDatabase } from "./seed.js";

// Test support for the demo (going-public stop 6.1, register rows 35 to 38): a clone, a `Database` as the RUNTIME role, and the reads
// and set-up writes the demo tests need as the table owner (the migration role), so the leak suite's files write no SQL (decision D6).
// Every token and session id is random per run (CLAUDE.md rule 15).

export const AUDIT = Object.freeze({ correlationId: null });

/** Longer than a demo on purpose: a session clamped to the demo's end shows the clamp. */
export const WEEK_SECONDS = 7 * 24 * 60 * 60;

/** A new session as the API would make it: only the digest of a random id, and a random CSRF token. */
export function newDemoSession(absoluteSeconds = WEEK_SECONDS): DemoSessionInput {
  return {
    idHash: createHash("sha256").update(randomBytes(32).toString("base64url")).digest(),
    csrfToken: randomBytes(32).toString("base64url"),
    idleSeconds: 30 * 60,
    absoluteSeconds,
  };
}

/** A swap from the session whose digest is `current` to a new one. */
export const swapFrom = (current: Uint8Array, absoluteSeconds = WEEK_SECONDS): DemoSessionSwap => ({
  current,
  next: newDemoSession(absoluteSeconds),
});

/** A token of the worker's shape and the hash the invitation would store. */
export function newLinkToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: createHash("sha256").update(token).digest() };
}

export interface StartedDemo {
  organizationId: string;
  userId: string;
  expiresAt: Date;
  /** The digest of the visitor's session, as the API would hold it after the start. */
  session: Buffer;
}

export interface DemoPerson {
  user_id: string;
  email: string;
  name: string;
  role: string | null;
  demo_organization_id: string | null;
  verified: boolean;
  has_credential: boolean;
}

export async function startDemoWorld(clones: ReturnType<typeof trackClones>, max = 4) {
  const clone: CloneDatabase = await clones.create();
  const owner: pg.Client = await clone.connect("migration");
  const opened = openDatabase(clones, clone, max);
  const database: Database = opened.database;
  const rows = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    (await owner.query<T>(text, values)).rows;

  return {
    clone,
    database,
    /** A new demo, through the real named function, with a fresh session for its visitor. */
    async start(absoluteSeconds = WEEK_SECONDS): Promise<StartedDemo> {
      const session = newDemoSession(absoluteSeconds);
      const started = await createDemoOrganization(database, session, AUDIT);
      return { ...started, session: Buffer.from(session.idHash) };
    },
    /** The people of an organization: membership role, demo row, verified, credential. */
    people: (organizationId: string) =>
      rows<DemoPerson>(
        `SELECT u.id AS user_id, u.email, u.name, m.role, dm.organization_id AS demo_organization_id,
                u.email_verified_at IS NOT NULL AS verified,
                EXISTS (SELECT 1 FROM user_credentials c WHERE c.user_id = u.id) AS has_credential
           FROM users u
           LEFT JOIN memberships m ON m.user_id = u.id AND m.organization_id = $1
           LEFT JOIN demo_members dm ON dm.user_id = u.id
          WHERE m.organization_id = $1 OR dm.organization_id = $1
          ORDER BY u.email`,
        [organizationId],
      ),
    demoRow: async (organizationId: string) =>
      (
        await rows<{ created_at: Date; expires_at: Date; exact: boolean }>(
          `SELECT created_at, expires_at, expires_at = created_at + interval '24 hours' AS exact
             FROM demo_organizations WHERE organization_id = $1`,
          [organizationId],
        )
      )[0],
    events: (organizationId: string) =>
      rows<{
        action: string;
        actor_type: string;
        actor_label: string | null;
        actor_user_id: string | null;
        actor_role: string | null;
        target_type: string;
        target_id: string | null;
        metadata: Record<string, unknown>;
      }>(
        `SELECT action, actor_type, actor_label, actor_user_id::text, actor_role, target_type, target_id::text, metadata
           FROM audit.audit_logs WHERE organization_id = $1 ORDER BY occurred_at, action, target_id`,
        [organizationId],
      ),
    subjects: (organizationId: string) =>
      rows<{ subject_kind: string; subject_user_id: string | null; email: string | null }>(
        `SELECT subject_kind, subject_user_id::text, email FROM audit.audit_subjects WHERE organization_id = $1`,
        [organizationId],
      ),
    sessionsOf: (userId: string) =>
      rows<{
        id_hash: Buffer;
        csrf_token: string;
        idle_expires_at: Date;
        absolute_expires_at: Date;
      }>(
        "SELECT id_hash, csrf_token, idle_expires_at, absolute_expires_at FROM sessions WHERE user_id = $1 ORDER BY created_at",
        [userId],
      ),
    allSessions: () =>
      rows<{ id_hash: Buffer; user_id: string }>(
        "SELECT id_hash, user_id::text FROM sessions ORDER BY id_hash",
      ),
    projectsOf: (organizationId: string) =>
      rows<{ id: string; name: string; created_by_user_id: string }>(
        "SELECT id, name, created_by_user_id FROM projects WHERE organization_id = $1 ORDER BY name",
        [organizationId],
      ),
    invitationsOf: (organizationId: string) =>
      rows<{ id: string; email: string; role: string; token_hash: Buffer | null }>(
        "SELECT id, email, role, token_hash FROM invitations WHERE organization_id = $1 ORDER BY email",
        [organizationId],
      ),
    inboxOf: (organizationId: string) =>
      rows<{ id: string; invitation_id: string; link_token: string }>(
        "SELECT id, invitation_id, link_token FROM demo_inbox WHERE organization_id = $1 ORDER BY created_at, id",
        [organizationId],
      ),
    /** What the worker of 6.3 will do: a token for the invitation, its hash stored, and (for a demo) its message in the inbox. */
    async sendInvitation(organizationId: string, invitationId: string, inbox = true) {
      const link = newLinkToken();
      await owner.query(
        "UPDATE invitations SET token_hash = $1 WHERE organization_id = $2 AND id = $3",
        [link.hash, organizationId, invitationId],
      );
      if (inbox)
        await owner.query(
          "INSERT INTO demo_inbox (organization_id, invitation_id, link_token) VALUES ($1, $2, $3)",
          [organizationId, invitationId, link.token],
        );
      return link;
    },
    /** An inbox row written directly as the table owner, which must be refused for a real organization (M16). */
    insertInboxRow: (organizationId: string, invitationId: string, token: string) =>
      owner.query(
        "INSERT INTO demo_inbox (organization_id, invitation_id, link_token) VALUES ($1, $2, $3)",
        [organizationId, invitationId, token],
      ),
    /** The demo's day moved 25 hours into the past (both times, so the CHECK holds): the demo is over. */
    expire: (organizationId: string) =>
      owner.query(
        `UPDATE demo_organizations SET created_at = created_at - interval '25 hours', expires_at = expires_at - interval '25 hours'
          WHERE organization_id = $1`,
        [organizationId],
      ),
    removeMembership: (organizationId: string, userId: string) =>
      owner.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        organizationId,
        userId,
      ]),
    /** A real person (no demo row), optionally a member of an organization: the set-up the API never allows for a demo. */
    async realPerson(
      organizationId?: string,
      role: "owner" | "admin" | "member" | "viewer" = "member",
    ) {
      const person = await newUser(owner, "A real person");
      if (organizationId !== undefined) await addMember(owner, organizationId, person.id, role);
      return person;
    },
    /** A real organization with an owner, a project and an invitation, to show a demo never touches it. */
    async realOrganization() {
      const organization = await newOrganization(owner);
      const person = await newUser(owner, "A real owner");
      await addMember(owner, organization.id, person.id, "owner");
      const { rows: invited } = await owner.query<{ id: string }>(
        "INSERT INTO invitations (organization_id, email, role, invited_by_user_id) VALUES ($1, $2, 'member', $3) RETURNING id",
        [organization.id, `real-${randomBytes(4).toString("hex")}@example.com`, person.id],
      );
      return { organizationId: organization.id, ownerId: person.id, invitationId: invited[0]!.id };
    },
    /** A session of a real person, made as the owner, to show a switch never ends someone else's session. */
    async sessionFor(userId: string): Promise<Buffer> {
      const session = newDemoSession();
      await owner.query(
        `INSERT INTO sessions (id_hash, user_id, csrf_token, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, now() + interval '30 minutes', now() + interval '7 days')`,
        [Buffer.from(session.idHash), userId, session.csrfToken],
      );
      return Buffer.from(session.idHash);
    },
    /** Every row of one organization, by table, as a snapshot to compare before and after. */
    async snapshot(organizationId: string) {
      const read = (sql: string) => rows(sql, [organizationId]);
      return {
        memberships: await read(
          "SELECT user_id, role FROM memberships WHERE organization_id = $1 ORDER BY user_id",
        ),
        projects: await read(
          "SELECT id, name, updated_at FROM projects WHERE organization_id = $1 ORDER BY id",
        ),
        invitations: await read(
          "SELECT id, email, role, token_hash FROM invitations WHERE organization_id = $1 ORDER BY id",
        ),
        events: await read(
          "SELECT id, action FROM audit.audit_logs WHERE organization_id = $1 ORDER BY id",
        ),
        demo: await read("SELECT * FROM demo_organizations WHERE organization_id = $1"),
        members: await read(
          "SELECT user_id FROM demo_members WHERE organization_id = $1 ORDER BY user_id",
        ),
        inbox: await read("SELECT * FROM demo_inbox WHERE organization_id = $1 ORDER BY id"),
      };
    },
    count: async (table: string) =>
      (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n,
    /** The database's now(), to compare expiries with. */
    now: async () => (await rows<{ now: Date }>("SELECT now() AS now"))[0]!.now,
    context: (userId: string, organizationId: string): Promise<VerifiedContext | null> =>
      verifyMembership(database, userId, organizationId),
    /** A runtime-role client of its own, for the grant checks. The caller ends it. */
    runtimeClient: () => clone.connect("runtime"),
    async stop() {
      await opened.close();
      await owner.end();
    },
  };
}

export type DemoWorld = Awaited<ReturnType<typeof startDemoWorld>>;
