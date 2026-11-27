import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DataError, withOrganization, withUser, type Database } from "../src/index.js";
import { AUDIT } from "./support/audit.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { address, invitationKit, newToken, sha256 } from "./support/invitation-kit.js";
import { addMember, newUser, openDatabase } from "./support/seed.js";

// Accept, signed in (orgs-and-invites stop 4b; register row 12, the first named function; ADR 0014 D3, D6, D7, D8 and "Single use and
// expiry"). Bound to the session's user through withUser. Every bad token is the ONE refusal; the invited address is never returned; a
// different account is refused (D3); an existing member changes nothing and the invitation stays (the owner's choice A). Each case reads
// back the membership, the event and its snapshot, and the invitation row, as the table owner.

const SLOW = { timeout: 120_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;
let kit: ReturnType<typeof invitationKit>;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const opened = openDatabase(clones, clone, 3);
  database = opened.database;
  closeDatabase = opened.close;
  kit = invitationKit(owner, () => database);
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

const accept = (userId: string, hash: Uint8Array) =>
  withUser(database, userId, (scope) => scope.invitations.accept(hash, AUDIT));
const membership = async (organizationId: string, userId: string) =>
  (
    await owner.query<{ role: string }>(
      "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
      [organizationId, userId],
    )
  ).rows[0]?.role ?? null;
const invitationExists = async (id: string) =>
  ((await owner.query("SELECT 1 FROM invitations WHERE id = $1", [id])).rowCount ?? 0) === 1;
const acceptedEvents = async (organizationId: string) =>
  (
    await owner.query<{
      actor_user_id: string;
      actor_role: string;
      target_id: string;
      metadata: Record<string, unknown>;
      target_email: string | null;
      target_user: string | null;
    }>(
      `SELECT l.actor_user_id, l.actor_role, l.target_id::text, l.metadata, s.email AS target_email, s.subject_user_id::text AS target_user
         FROM audit.audit_logs l LEFT JOIN audit.audit_subjects s
           ON s.audit_log_id = l.id AND s.organization_id = l.organization_id AND s.occurred_at = l.occurred_at AND s.subject_kind = 'target'
        WHERE l.organization_id = $1 AND l.action = 'invite.accepted'`,
      [organizationId],
    )
  ).rows;

/** A verified person whose address is `email`. */
async function personWith(email: string) {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO users (email, name, email_verified_at) VALUES ($1, $2, now()) RETURNING id",
    [email, `Person ${randomBytes(3).toString("hex")}`],
  );
  return rows[0]!.id;
}

describe("accept: the invited person joins with the invited role", () => {
  it.each(["admin", "member", "viewer"] as const)(
    "a %s invitation: the membership, invite.accepted by the new member with a NEW snapshot of the address, the invitation gone",
    SLOW,
    async (role) => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner, address(), role);
      const userId = await personWith(invitation.email);
      const result = await accept(userId, invitation.hash);
      expect(result).toEqual({ ok: true, organizationId: t.organizationId });
      expect(await membership(t.organizationId, userId)).toBe(role);
      expect(await invitationExists(invitation.id)).toBe(false);
      // The author is the membership just inserted (D6); the target snapshot is the address copied from the row before the delete (D7, D8).
      expect(await acceptedEvents(t.organizationId)).toEqual([
        {
          actor_user_id: userId,
          actor_role: role,
          target_id: invitation.id,
          metadata: { role },
          target_email: invitation.email,
          target_user: null,
        },
      ]);
    },
  );

  it("the address matches in any case (D3 compares lower() on both sides)", SLOW, async () => {
    const t = await kit.team();
    const invitation = await kit.pending(t.owner, address("Mixed.Case"));
    const userId = await personWith(invitation.email.toUpperCase());
    expect((await accept(userId, invitation.hash)).ok).toBe(true);
  });

  it("nothing in a result names the invited address", SLOW, async () => {
    const t = await kit.team();
    const invitation = await kit.pending(t.owner);
    const other = await newUser(owner, "Someone else");
    const refused = await accept(other.id, invitation.hash);
    expect(JSON.stringify(refused)).not.toContain(invitation.email);
    const userId = await personWith(invitation.email);
    expect(JSON.stringify(await accept(userId, invitation.hash))).not.toContain(invitation.email);
  });
});

describe("every bad token is the one refusal, and nothing changes (ADR 0014: one 400)", () => {
  it(
    "unknown, expired, revoked, used and malformed tokens all answer exactly { ok: false, reason: invalid_invitation }",
    SLOW,
    async () => {
      const t = await kit.team();
      const user = await newUser(owner, "Holder");
      const answers: unknown[] = [];
      // Unknown.
      answers.push(await accept(user.id, sha256(newToken())));
      // Expired.
      const expired = await kit.pending(t.owner, user.email);
      await owner.query(
        "UPDATE invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1",
        [expired.id],
      );
      answers.push(await accept(user.id, expired.hash));
      // Revoked.
      const t2 = await kit.team();
      const revoked = await kit.pending(t2.owner, user.email);
      await withOrganization(database, t2.owner, (scope) =>
        scope.invitations.revoke(revoked.id, AUDIT),
      );
      answers.push(await accept(user.id, revoked.hash));
      // Used: accepted once by its person, then again.
      const t3 = await kit.team();
      const used = await kit.pending(t3.owner);
      const usedBy = await personWith(used.email);
      expect((await accept(usedBy, used.hash)).ok).toBe(true);
      answers.push(await accept(usedBy, used.hash));
      // Malformed: not 32 bytes, not bytes.
      answers.push(await accept(user.id, Buffer.alloc(31)));
      answers.push(await accept(user.id, "a token" as unknown as Uint8Array));
      for (const answer of answers)
        expect(answer).toEqual({ ok: false, reason: "invalid_invitation" });
      expect(await membership(t.organizationId, user.id)).toBeNull();
      expect(await membership(t2.organizationId, user.id)).toBeNull();
      expect(await invitationExists(expired.id)).toBe(true);
    },
  );

  it(
    "a token with no hash stored yet (the job has not run) is also the one refusal",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      await owner.query("UPDATE invitations SET token_hash = NULL WHERE id = $1", [invitation.id]);
      const userId = await personWith(invitation.email);
      expect(await accept(userId, invitation.hash)).toEqual({
        ok: false,
        reason: "invalid_invitation",
      });
    },
  );
});

describe("D3: the invitation is bound to the invited address", () => {
  it(
    "a different signed-in account: invitation_for_another_account, nothing written, the invitation stays",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const other = await newUser(owner, "Not the invitee");
      expect(await accept(other.id, invitation.hash)).toEqual({
        ok: false,
        reason: "invitation_for_another_account",
      });
      expect(await membership(t.organizationId, other.id)).toBeNull();
      expect(await invitationExists(invitation.id)).toBe(true);
      expect(await acceptedEvents(t.organizationId)).toEqual([]);
      // Control: the invited person can still accept it.
      expect((await accept(await personWith(invitation.email), invitation.hash)).ok).toBe(true);
    },
  );

  it(
    "a member of the organization holding another address's token is refused by D3 first (learns nothing about membership)",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      expect(await accept(t.adminUser.id, invitation.hash)).toEqual({
        ok: false,
        reason: "invitation_for_another_account",
      });
    },
  );
});

describe("an existing member: nothing changes, and the invitation stays (the owner's choice A at stop 4b)", () => {
  it(
    "already_member; the role is unchanged, no event, the invitation row is still there",
    SLOW,
    async () => {
      const t = await kit.team();
      // Unreachable through create (it refuses a member's address), so the row is seeded as the owner for an existing viewer.
      const viewer = await newUser(owner, "Viewer");
      await owner.query("UPDATE users SET email_verified_at = now() WHERE id = $1", [viewer.id]);
      await addMember(owner, t.organizationId, viewer.id, "viewer");
      const token = newToken();
      const { rows } = await owner.query<{ id: string }>(
        `INSERT INTO invitations (organization_id, email, role, invited_by_user_id, token_hash)
       VALUES ($1, $2, 'admin', $3, $4) RETURNING id`,
        [t.organizationId, viewer.email, t.ownerUser.id, sha256(token)],
      );
      expect(await accept(viewer.id, sha256(token))).toEqual({
        ok: false,
        reason: "already_member",
      });
      expect(await membership(t.organizationId, viewer.id)).toBe("viewer");
      expect(await invitationExists(rows[0]!.id)).toBe(true);
      expect(await acceptedEvents(t.organizationId)).toEqual([]);
    },
  );
});

describe("input", () => {
  it("withUser refuses a user id that is not a uuid before any connection", SLOW, async () => {
    const t = await kit.team();
    const invitation = await kit.pending(t.owner);
    await expect(accept("not-a-uuid", invitation.hash)).rejects.toBeInstanceOf(DataError);
  });
});
