import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type InvitationCreate,
  type VerifiedContext,
} from "../src/index.js";
import { AUDIT } from "./support/audit.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { testScopes } from "./support/job-registry.js";
import { waitingLocks } from "./support/locks.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";

// The races of the invitation writes (orgs-and-invites stop 4a; ADR 0014 D5 and "Required tests"), FORCED like membership-races: the
// table owner holds a row lock, the first call starts and is seen waiting, then the second, and only then is the lock released.
// Waiters on a row lock are served in the order they came, so each race has ONE outcome, pinned here. No retry anywhere: a deadlock
// (40P01) would be a rejected promise, and every case asserts that both calls resolve.
//
// The job against a revoke is forced on the INVITATION row, the only row the job locks (ADR 0014: it holds nothing else). The email side
// of the same race, through the real worker, is invitation-email.test.ts.

const SLOW = { timeout: 120_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const opened = openDatabase(clones, clone, 6);
  database = opened.database;
  closeDatabase = opened.close;
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

const address = () => `race-${randomBytes(6).toString("hex")}@example.test`;

async function team() {
  const organizationId = (await newOrganization(owner)).id;
  const ownerId = (await newUser(owner, "Owner")).id;
  const adminId = (await newUser(owner, "Admin")).id;
  await addMember(owner, organizationId, ownerId, "owner");
  await addMember(owner, organizationId, adminId, "admin");
  return {
    organizationId,
    owner: (await verifyMembership(database, ownerId, organizationId))!,
    admin: (await verifyMembership(database, adminId, organizationId))!,
  };
}

const create = (context: VerifiedContext, email: string) =>
  withOrganization(database, context, (scope) =>
    scope.invitations.create({ email, role: "member" }, AUDIT),
  );
const revoke = (context: VerifiedContext, id: string) =>
  withOrganization(database, context, (scope) => scope.invitations.revoke(id, AUDIT));
/** The job's transaction (the handler's step 1), without the email: find the live row, store a hash. */
const jobStep = async (organizationId: string, invitationId: string) => {
  const context = (await testScopes.issueJobContext(database, organizationId))!;
  return testScopes.withJob(database, context, async (scope) => {
    const found = await scope.invitations.findForSend(invitationId);
    if (found.status !== "ready") return "nothing to send";
    return (await scope.invitations.storeTokenHash(invitationId, randomBytes(32)))
      ? "hash stored"
      : "gone";
  });
};

async function untilWaiting(n: number): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if ((await waitingLocks(owner)) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${n} sessions waited on a lock`);
}

/** Holds `lockSql` in a transaction of the table owner, starts `first`, then `second`, each seen waiting, then releases. */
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
const LOCK_INVITATION = "SELECT id FROM invitations WHERE id = $1 FOR UPDATE";

const count = async (organizationId: string) =>
  (
    await owner.query<{ rows: number; created: number; jobs: number }>(
      `SELECT (SELECT count(*)::int FROM invitations WHERE organization_id = $1) AS rows,
              (SELECT count(*)::int FROM audit.audit_logs WHERE organization_id = $1 AND action = 'invite.created') AS created,
              (SELECT count(*)::int FROM pgboss.job WHERE name = 'invitation.send' AND data->>'organizationId' = $1::text) AS jobs`,
      [organizationId],
    )
  ).rows[0]!;

describe("two creates for one address, forced to interleave on the organization lock", () => {
  it(
    "the first wins; the second waits, then sees the first's row: invitation_pending; one row, one event, one job",
    SLOW,
    async () => {
      const t = await team();
      const email = address();
      const [first, second] = await forced(
        LOCK_ORGANIZATION,
        [t.organizationId],
        () => create(t.owner, email),
        () => create(t.admin, email.toUpperCase()),
      );
      expect(first.ok).toBe(true);
      expect(second).toEqual({ ok: false, reason: "invitation_pending" });
      expect(await count(t.organizationId)).toEqual({ rows: 1, created: 1, jobs: 1 });
    },
  );
});

describe("create against revoke of the same address, forced, both orders", () => {
  it(
    "revoke first: the row is gone when create runs, so create makes a new one",
    SLOW,
    async () => {
      const t = await team();
      const email = address();
      const made = (await create(t.owner, email)) as Extract<InvitationCreate, { ok: true }>;
      const [revoked, created] = await forced(
        LOCK_ORGANIZATION,
        [t.organizationId],
        () => revoke(t.admin, made.invitation.id),
        () => create(t.owner, email),
      );
      expect(revoked).toEqual({ ok: true });
      expect(created.ok).toBe(true);
      expect(await count(t.organizationId)).toEqual({ rows: 1, created: 2, jobs: 2 });
    },
  );

  it(
    "create first: the live row is still there, so create is invitation_pending, then revoke removes it",
    SLOW,
    async () => {
      const t = await team();
      const email = address();
      const made = (await create(t.owner, email)) as Extract<InvitationCreate, { ok: true }>;
      const [created, revoked] = await forced(
        LOCK_ORGANIZATION,
        [t.organizationId],
        () => create(t.owner, email),
        () => revoke(t.admin, made.invitation.id),
      );
      expect(created).toEqual({ ok: false, reason: "invitation_pending" });
      expect(revoked).toEqual({ ok: true });
      expect(await count(t.organizationId)).toEqual({ rows: 0, created: 1, jobs: 1 });
    },
  );
});

describe("the job against a revoke, forced on the invitation row, both orders", () => {
  it(
    "revoke first: the job then finds nothing, stores no hash, and has nothing to send",
    SLOW,
    async () => {
      const t = await team();
      const made = (await create(t.owner, address())) as Extract<InvitationCreate, { ok: true }>;
      const [revoked, job] = await forced(
        LOCK_INVITATION,
        [made.invitation.id],
        () => revoke(t.admin, made.invitation.id),
        () => jobStep(t.organizationId, made.invitation.id),
      );
      expect(revoked).toEqual({ ok: true });
      expect(job).toBe("nothing to send");
      expect((await count(t.organizationId)).rows).toBe(0);
    },
  );

  it(
    "job first: it stores its hash and commits; the revoke waits for it, then deletes the row and its hash (choice B: the email that follows carries a dead link)",
    SLOW,
    async () => {
      const t = await team();
      const made = (await create(t.owner, address())) as Extract<InvitationCreate, { ok: true }>;
      const [job, revoked] = await forced(
        LOCK_INVITATION,
        [made.invitation.id],
        () => jobStep(t.organizationId, made.invitation.id),
        () => revoke(t.admin, made.invitation.id),
      );
      expect(job).toBe("hash stored");
      expect(revoked).toEqual({ ok: true });
      const hashes = await owner.query(
        "SELECT 1 FROM invitations WHERE token_hash IS NOT NULL AND organization_id = $1",
        [t.organizationId],
      );
      expect(hashes.rowCount).toBe(0);
    },
  );

  it(
    "control: with no revoke, the job stores its hash and a second run replaces it (only the newest link works)",
    SLOW,
    async () => {
      const t = await team();
      const made = (await create(t.owner, address())) as Extract<InvitationCreate, { ok: true }>;
      const hashOf = async () =>
        (
          await owner.query<{ h: Buffer | null }>(
            "SELECT token_hash AS h FROM invitations WHERE id = $1",
            [made.invitation.id],
          )
        ).rows[0]!.h;
      expect(await jobStep(t.organizationId, made.invitation.id)).toBe("hash stored");
      const first = await hashOf();
      expect(await jobStep(t.organizationId, made.invitation.id)).toBe("hash stored");
      const second = await hashOf();
      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(second!.equals(first!)).toBe(false);
    },
  );
});
