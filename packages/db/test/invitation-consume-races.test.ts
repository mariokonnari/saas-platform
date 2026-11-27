import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  registerByInvitation,
  withOrganization,
  withUnscoped,
  withUser,
  type Database,
} from "../src/index.js";
import { AUDIT } from "./support/audit.js";
import { phc } from "./support/auth.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { address, invitationKit, sha256 } from "./support/invitation-kit.js";
import { waitingLocks } from "./support/locks.js";
import { openDatabase } from "./support/seed.js";

// The races of accept and register (orgs-and-invites stop 4b; ADR 0014 D2 and "Single use and expiry"), FORCED like membership-races: a
// holder takes a row lock, the first call starts and is seen waiting, then the second, and only then is the lock released. Waiters on a
// row lock are served in the order they came, so each race has ONE outcome, pinned here. No retry anywhere: a deadlock (40P01) would be a
// rejected promise, and every case asserts that both calls resolve.
//
// The verification of an unverified account is driven through the data calls of the real verify route (apps/api/src/auth/routes.ts:
// consume, which locks the users row first, then mark verified and store the credential), in one transaction, as the route does.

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
  const opened = openDatabase(clones, clone, 6);
  database = opened.database;
  closeDatabase = opened.close;
  kit = invitationKit(owner, () => database);
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

async function untilWaiting(n: number): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if ((await waitingLocks(owner)) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${n} sessions waited on a lock`);
}

/** Holds `lockSql` in a transaction, starts `first`, then `second`, each seen waiting, then releases. Both must resolve. */
async function forced<A, B>(
  lockSql: string,
  values: unknown[],
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  const holder = await clone.connect("migration");
  try {
    await holder.query("BEGIN");
    await holder.query(lockSql, values);
    const one = first();
    await untilWaiting(1);
    const two = second();
    await untilWaiting(2);
    await holder.query("COMMIT");
    return await Promise.all([one, two]);
  } finally {
    await holder.end();
  }
}
const LOCK_ORGANIZATION = "SELECT id FROM organizations WHERE id = $1 FOR UPDATE";
const LOCK_USER = "SELECT id FROM users WHERE id = $1 FOR UPDATE";

const accept = (userId: string, hash: Uint8Array) =>
  withUser(database, userId, (scope) => scope.invitations.accept(hash, AUDIT));
const register = (hash: Uint8Array, name: string) =>
  registerByInvitation(database, { tokenHash: hash, name, passwordHash: phc() }, AUDIT);
async function verifiedPerson(email: string) {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO users (email, name, email_verified_at) VALUES ($1, 'Invitee', now()) RETURNING id",
    [email],
  );
  return rows[0]!.id;
}
/** The verify route's data steps, in its one transaction: consume (the users row first), mark verified, store the credential. */
const verify = (token: string) =>
  withUnscoped(database, async (scope) => {
    const consumed = await scope.authTokens.consume("email_verification", sha256(token));
    if (consumed === null) return "invalid";
    await scope.users.markEmailVerified(consumed.userId);
    await scope.credentials.set(consumed.userId, phc());
    return "verified";
  });
const counts = async (organizationId: string, email: string) =>
  (
    await owner.query<{ users: number; members: number; invitations: number; accepted: number }>(
      `SELECT (SELECT count(*)::int FROM users WHERE lower(email) = lower($2)) AS users,
              (SELECT count(*)::int FROM memberships m JOIN users u ON u.id = m.user_id
                WHERE m.organization_id = $1 AND lower(u.email) = lower($2)) AS members,
              (SELECT count(*)::int FROM invitations WHERE organization_id = $1 AND lower(email) = lower($2)) AS invitations,
              (SELECT count(*)::int FROM audit.audit_logs WHERE organization_id = $1 AND action = 'invite.accepted') AS accepted`,
      [organizationId, email],
    )
  ).rows[0]!;

describe("accept against revoke, forced on the organization lock, both orders", () => {
  it(
    "accept first: the person joins; the revoke then finds nothing (not_found)",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const userId = await verifiedPerson(invitation.email);
      const [accepted, revoked] = await forced(
        LOCK_ORGANIZATION,
        [t.organizationId],
        () => accept(userId, invitation.hash),
        () =>
          withOrganization(database, t.admin, (scope) =>
            scope.invitations.revoke(invitation.id, AUDIT),
          ),
      );
      expect(accepted).toEqual({ ok: true, organizationId: t.organizationId });
      expect(revoked).toEqual({ ok: false, reason: "not_found" });
      expect(await counts(t.organizationId, invitation.email)).toEqual({
        users: 1,
        members: 1,
        invitations: 0,
        accepted: 1,
      });
    },
  );

  it(
    "revoke first: the invitation is gone; the accept then gets the one refusal and nobody joins",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const userId = await verifiedPerson(invitation.email);
      const [revoked, accepted] = await forced(
        LOCK_ORGANIZATION,
        [t.organizationId],
        () =>
          withOrganization(database, t.admin, (scope) =>
            scope.invitations.revoke(invitation.id, AUDIT),
          ),
        () => accept(userId, invitation.hash),
      );
      expect(revoked).toEqual({ ok: true });
      expect(accepted).toEqual({ ok: false, reason: "invalid_invitation" });
      expect(await counts(t.organizationId, invitation.email)).toEqual({
        users: 1,
        members: 0,
        invitations: 0,
        accepted: 0,
      });
    },
  );
});

describe("two accepts of one token, forced on the organization lock", () => {
  it(
    "the first joins; the second waits, then finds nothing: the one refusal; one membership, one event",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const userId = await verifiedPerson(invitation.email);
      const [first, second] = await forced(
        LOCK_ORGANIZATION,
        [t.organizationId],
        () => accept(userId, invitation.hash),
        () => accept(userId, invitation.hash),
      );
      expect(first).toEqual({ ok: true, organizationId: t.organizationId });
      expect(second).toEqual({ ok: false, reason: "invalid_invitation" });
      expect(await counts(t.organizationId, invitation.email)).toEqual({
        users: 1,
        members: 1,
        invitations: 0,
        accepted: 1,
      });
    },
  );
});

describe("register against a normal sign-up of the same NEW address, both orders", () => {
  it(
    "sign-up first (its transaction still open): register waits on its insert, then ADOPTS the row it made; one users row",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const signUp = withUnscoped(database, async (scope) => {
        const user = await scope.users.ensureByEmail({
          email: invitation.email,
          name: "Sign-up Name",
        });
        await gate;
        return user;
      });
      for (
        let i = 0;
        i < 400 && (await counts(t.organizationId, invitation.email)).users === 0;
        i += 1
      ) {
        // The sign-up's insert is not committed yet, so it is not counted; wait for it to be in flight instead.
        if (
          (
            await owner.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'",
            )
          ).rowCount
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const registering = register(invitation.hash, "Registrant");
      await untilWaiting(1);
      release();
      const [signedUp, registered] = await Promise.all([signUp, registering]);
      expect(registered).toEqual({ ok: true });
      const row = await owner.query<{ id: string; name: string; verified: boolean }>(
        "SELECT id, name, email_verified_at IS NOT NULL AS verified FROM users WHERE lower(email) = lower($1)",
        [invitation.email],
      );
      expect(row.rows).toEqual([{ id: signedUp.id, name: "Registrant", verified: true }]);
      expect(await counts(t.organizationId, invitation.email)).toMatchObject({
        users: 1,
        members: 1,
        invitations: 0,
      });
    },
  );

  it(
    "register first (held at the organization lock with its new users row): the sign-up's insert waits, then does nothing and finds the verified user; one users row",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const [registered, signedUp] = await forced(
        LOCK_ORGANIZATION,
        [t.organizationId],
        () => register(invitation.hash, "Registrant"),
        () =>
          withUnscoped(database, (scope) =>
            scope.users.ensureByEmail({ email: invitation.email, name: "Sign-up Name" }),
          ),
      );
      expect(registered).toEqual({ ok: true });
      expect(signedUp).toMatchObject({ name: "Registrant" });
      expect(signedUp.emailVerifiedAt).not.toBeNull();
      expect(await counts(t.organizationId, invitation.email)).toMatchObject({
        users: 1,
        members: 1,
        invitations: 0,
      });
    },
  );
});

describe("register against the unverified account's own verification, forced on the users row, both orders", () => {
  it(
    "register first: it adopts the row and deletes its tokens; the verification then finds no token (the route's one 400)",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const account = await kit.unverifiedAccount(invitation.email, "Signed Up");
      const [registered, verified] = await forced(
        LOCK_USER,
        [account.id],
        () => register(invitation.hash, "Registrant"),
        () => verify(account.verificationToken),
      );
      expect(registered).toEqual({ ok: true });
      expect(verified).toBe("invalid");
      expect(await counts(t.organizationId, invitation.email)).toMatchObject({
        users: 1,
        members: 1,
        invitations: 0,
      });
    },
  );

  it(
    "verification first: the account is verified; register then answers log_in_to_accept and the invitation stays",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner);
      const account = await kit.unverifiedAccount(invitation.email, "Signed Up");
      const [verified, registered] = await forced(
        LOCK_USER,
        [account.id],
        () => verify(account.verificationToken),
        () => register(invitation.hash, "Registrant"),
      );
      expect(verified).toBe("verified");
      expect(registered).toEqual({ ok: false, reason: "log_in_to_accept" });
      expect(await counts(t.organizationId, invitation.email)).toMatchObject({
        users: 1,
        members: 0,
        invitations: 1,
      });
    },
  );
});

describe("register against a second register of the same token, forced on the users row", () => {
  it(
    "the first registers; the second waits for the row, then finds the invitation gone: the one refusal, one users row, one membership",
    SLOW,
    async () => {
      const t = await kit.team();
      const invitation = await kit.pending(t.owner, address());
      const account = await kit.unverifiedAccount(invitation.email, "Signed Up");
      const [first, second] = await forced(
        LOCK_USER,
        [account.id],
        () => register(invitation.hash, "First"),
        () => register(invitation.hash, "Second"),
      );
      expect(first).toEqual({ ok: true });
      expect(second).toEqual({ ok: false, reason: "invalid_invitation" });
      expect(await counts(t.organizationId, invitation.email)).toEqual({
        users: 1,
        members: 1,
        invitations: 0,
        accepted: 1,
      });
      const name = await owner.query<{ name: string }>("SELECT name FROM users WHERE id = $1", [
        account.id,
      ]);
      expect(name.rows[0]!.name).toBe("First");
    },
  );
});
