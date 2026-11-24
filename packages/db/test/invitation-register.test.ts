import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  DataError,
  registerByInvitation,
  withOrganization,
  withUnscoped,
  type Database,
} from "../src/index.js";
import { AUDIT } from "./support/audit.js";
import { phc } from "./support/auth.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { address, invitationKit, newToken, sha256 } from "./support/invitation-kit.js";
import { waitingLocks } from "./support/locks.js";
import { openDatabase } from "./support/seed.js";

// Register from the link (orgs-and-invites stop 4b; register row 12, the second named function; ADR 0014 D2 A and the adoption of N324).
// A new person: a verified user, a credential and the membership in one transaction. An UNVERIFIED account: adopted (the same id, verified,
// the invitee's password and name, its old verification link dead), with the same answer. A VERIFIED account: log_in_to_accept, the
// invitation stays. No session is ever created. The lock order (the users row before the organization) is read from the locks.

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
  const opened = openDatabase(clones, clone, 4);
  database = opened.database;
  closeDatabase = opened.close;
  kit = invitationKit(owner, () => database);
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

const register = (hash: Uint8Array, name: string, passwordHash = phc()) =>
  registerByInvitation(database, { tokenHash: hash, name, passwordHash }, AUDIT);

interface UserState {
  id: string;
  name: string;
  verified: boolean;
  credential: string | null;
  liveTokens: number;
  sessions: number;
}
async function userByEmail(email: string): Promise<UserState | null> {
  const { rows } = await owner.query<UserState>(
    `SELECT u.id, u.name, u.email_verified_at IS NOT NULL AS verified,
            (SELECT password_hash FROM user_credentials c WHERE c.user_id = u.id) AS credential,
            (SELECT count(*)::int FROM auth_tokens t WHERE t.user_id = u.id) AS "liveTokens",
            (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id) AS sessions
       FROM users u WHERE lower(u.email) = lower($1)`,
    [email],
  );
  return rows[0] ?? null;
}
const usersWith = async (email: string) =>
  (
    await owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM users WHERE lower(email) = lower($1)",
      [email],
    )
  ).rows[0]!.n;
const memberRole = async (organizationId: string, userId: string) =>
  (
    await owner.query<{ role: string }>(
      "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
      [organizationId, userId],
    )
  ).rows[0]?.role ?? null;
const invitationExists = async (id: string) =>
  ((await owner.query("SELECT 1 FROM invitations WHERE id = $1", [id])).rowCount ?? 0) === 1;
const acceptedBy = async (organizationId: string) =>
  (
    await owner.query<{ actor_user_id: string; target_id: string }>(
      "SELECT actor_user_id, target_id::text FROM audit.audit_logs WHERE organization_id = $1 AND action = 'invite.accepted'",
      [organizationId],
    )
  ).rows;

describe("a new person", () => {
  it(
    "one transaction: a verified user with the typed name, the credential, the membership, invite.accepted; no session",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner, address(), "viewer");
      const passwordHash = phc();
      expect(await register(invitation.hash, "New Person", passwordHash)).toEqual({ ok: true });
      const user = (await userByEmail(invitation.email))!;
      expect(user).toMatchObject({
        name: "New Person",
        verified: true,
        credential: passwordHash,
        liveTokens: 0,
        sessions: 0,
      });
      expect(await memberRole(t.organizationId, user.id)).toBe("viewer");
      expect(await invitationExists(invitation.id)).toBe(false);
      expect(await acceptedBy(t.organizationId)).toEqual([
        { actor_user_id: user.id, target_id: invitation.id },
      ]);
    },
  );
});

describe("an UNVERIFIED account at the invited address is adopted (N324)", () => {
  it(
    "the same id and no new row; verified; the invitee's password and name; every live token deleted; the membership names the adopted user",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const before = await kit.unverifiedAccount(invitation.email, "Whoever Signed Up");
      const passwordHash = phc();
      expect(await register(invitation.hash, "The Invitee", passwordHash)).toEqual({ ok: true });
      expect(await usersWith(invitation.email)).toBe(1);
      const user = (await userByEmail(invitation.email))!;
      expect(user).toEqual({
        id: before.id,
        name: "The Invitee",
        verified: true,
        credential: passwordHash,
        liveTokens: 0,
        sessions: 0,
      });
      expect(await memberRole(t.organizationId, before.id)).toBe("member");
      expect(await acceptedBy(t.organizationId)).toEqual([
        { actor_user_id: before.id, target_id: invitation.id },
      ]);
    },
  );

  it(
    "the old verification link is dead afterwards: consuming it finds nothing (ADR 0013's one 400)",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const account = await kit.unverifiedAccount(invitation.email, "Signed Up");
      await register(invitation.hash, "The Invitee");
      const consumed = await withUnscoped(database, (scope) =>
        scope.authTokens.consume("email_verification", sha256(account.verificationToken)),
      );
      expect(consumed).toBeNull();
    },
  );

  it("the answer is identical for a new person and an adopted account", SLOW, async () => {
    const t = await kit.team();
    const fresh = await kit.pending(t.owner);
    const adopted = await kit.pending(t.owner);
    await kit.unverifiedAccount(adopted.email, "Signed Up");
    const a = await register(fresh.hash, "One");
    const b = await register(adopted.hash, "Two");
    expect(a).toEqual(b);
    expect(a).toEqual({ ok: true });
  });

  it(
    "the pre-hijack case: an attacker signs up the victim's address with a name of their choosing; the victim registers through the invitation; the name is the victim's and the attacker's link is dead",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const attacker = await kit.unverifiedAccount(invitation.email, "Attacker's Chosen Name");
      await register(invitation.hash, "Victim");
      expect((await userByEmail(invitation.email))!.name).toBe("Victim");
      expect(
        await withUnscoped(database, (scope) =>
          scope.authTokens.consume("email_verification", sha256(attacker.verificationToken)),
        ),
      ).toBeNull();
    },
  );
});

describe("a VERIFIED account at the invited address: log_in_to_accept, nothing changes", () => {
  it(
    "the name, the credential and the verification stay; no membership; the invitation stays",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const original = phc();
      const { rows } = await owner.query<{ id: string }>(
        "INSERT INTO users (email, name, email_verified_at) VALUES ($1, 'Already Here', now()) RETURNING id",
        [invitation.email],
      );
      await owner.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
        rows[0]!.id,
        original,
      ]);
      expect(await register(invitation.hash, "Someone Else")).toEqual({
        ok: false,
        reason: "log_in_to_accept",
      });
      expect(await userByEmail(invitation.email)).toMatchObject({
        name: "Already Here",
        verified: true,
        credential: original,
      });
      expect(await memberRole(t.organizationId, rows[0]!.id)).toBeNull();
      expect(await invitationExists(invitation.id)).toBe(true);
    },
  );
});

describe("every bad token is the one refusal, and a refusal leaves no users row behind", () => {
  it(
    "unknown, expired, revoked, used and malformed: { ok: false, reason: invalid_invitation }, and no user is created for the address",
    SLOW,
    async () => {
      const t = await kit.team();
      const answers: unknown[] = [];
      answers.push(await register(sha256(newToken()), "Unknown"));
      const expired = await kit.pending(t.owner);
      await owner.query(
        "UPDATE invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1",
        [expired.id],
      );
      answers.push(await register(expired.hash, "Expired"));
      const revoked = await kit.pending(t.owner);
      await withOrganization(database, t.owner, (scope) =>
        scope.invitations.revoke(revoked.id, AUDIT),
      );
      answers.push(await register(revoked.hash, "Revoked"));
      const used = await kit.pending(t.owner);
      expect((await register(used.hash, "First")).ok).toBe(true);
      answers.push(await register(used.hash, "Second"));
      answers.push(await register(Buffer.alloc(31), "Malformed"));
      for (const answer of answers)
        expect(answer).toEqual({ ok: false, reason: "invalid_invitation" });
      expect(await usersWith(expired.email)).toBe(0);
      expect(await usersWith(revoked.email)).toBe(0);
      expect(await invitationExists(expired.id)).toBe(true);
    },
  );

  it("nothing in a result names the invited address", SLOW, async () => {
    const t = await kit.team();
    const invitation = await kit.pending(t.owner);
    expect(JSON.stringify(await register(invitation.hash, "Someone"))).not.toContain(
      invitation.email,
    );
  });
});

describe("input, checked before any statement", () => {
  it.each([
    ["a blank name", "   ", phc()],
    ["a name of 201 characters", "x".repeat(201), phc()],
    ["a password that is not an argon2id hash", "A Person", "plain-text-is-refused"],
  ])("%s: INVALID_INPUT, and nothing is written", SLOW, async (_, name, passwordHash) => {
    const t = await kit.team();
    const invitation = await kit.pending(t.owner);
    await expect(register(invitation.hash, name, passwordHash)).rejects.toBeInstanceOf(DataError);
    expect(await usersWith(invitation.email)).toBe(0);
    expect(await invitationExists(invitation.id)).toBe(true);
  });
});

describe("the lock order, read from the locks: the users row BEFORE the organization (ADR 0013's order, then ADR 0014's)", () => {
  async function holding(
    sql: string,
    values: unknown[],
    probe: (probe: pg.Client) => Promise<void>,
  ) {
    const holder = await clone.connect("migration");
    const checker = await clone.connect("migration");
    try {
      await holder.query("BEGIN");
      await holder.query(sql, values);
      await probe(checker);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await checker.end();
    }
  }
  const nowait = async (checker: pg.Client, sql: string, values: unknown[]) => {
    await checker.query("BEGIN");
    try {
      await checker.query(sql, values);
      return "free";
    } catch (error) {
      return (error as { code?: string }).code === "55P03" ? "held" : String(error);
    } finally {
      await checker.query("ROLLBACK");
    }
  };

  it(
    "while the organization is held, register waits there ALREADY holding the users row; while the users row is held, it waits there holding no organization",
    SLOW,
    async () => {
      const t = await kit.team();
      const first = await kit.pending(t.owner);
      const account = await kit.unverifiedAccount(first.email, "Signed Up");
      let pending: Promise<unknown> | undefined;
      await holding(
        "SELECT id FROM organizations WHERE id = $1 FOR UPDATE",
        [t.organizationId],
        async (checker) => {
          pending = register(first.hash, "The Invitee");
          for (let i = 0; i < 400 && (await waitingLocks(checker)) < 1; i += 1)
            await new Promise((r) => setTimeout(r, 25));
          expect(
            await nowait(checker, "SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT", [
              account.id,
            ]),
          ).toBe("held");
        },
      );
      expect(await pending).toEqual({ ok: true });

      const second = await kit.pending(t.owner);
      const other = await kit.unverifiedAccount(second.email, "Signed Up Too");
      await holding(
        "SELECT id FROM users WHERE id = $1 FOR UPDATE",
        [other.id],
        async (checker) => {
          pending = register(second.hash, "Invitee Two");
          for (let i = 0; i < 400 && (await waitingLocks(checker)) < 1; i += 1)
            await new Promise((r) => setTimeout(r, 25));
          expect(
            await nowait(checker, "SELECT id FROM organizations WHERE id = $1 FOR UPDATE NOWAIT", [
              t.organizationId,
            ]),
          ).toBe("free");
        },
      );
      expect(await pending).toEqual({ ok: true });
    },
  );
});
