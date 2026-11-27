import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withOrganization, type OrganizationScope } from "../../src/index.js";
import { AUDIT } from "../support/audit.js";
import { trackClones } from "../support/harness.js";
import { testScopes } from "../support/job-registry.js";
import { ROLES, startLeakWorld, type LeakWorld } from "../support/leak-world.js";

// THE CROSS-TENANT LEAK SUITE, INVITATIONS (orgs-and-invites stop 4a; ADR 0014 "Required tests": get, list, revoke and token issue,
// attacked from organization B). Two doors lead to the table, and each is attacked:
//   - the ORGANIZATION scope, as every role of A: list shows A's invitations only; create writes in A only; revoke of B's
//     invitation finds nothing (or is forbidden, for a role without the permission: the permission is checked first);
//   - the JOB scope (exceptions-register row 24), from a JobContext of A: B's invitation cannot be found for sending, cannot be given
//     a token hash, and B's people cannot be verified as actors in A.
// B's invitations are read back unchanged as the table owner after every attack, token hash included.

const SLOW = 120_000;
const clones = trackClones(inject("saasTemplate"));
let world: LeakWorld;
let invitationA: string;
let invitationB: string;

beforeAll(async () => {
  world = await startLeakWorld(clones, { max: 3 });
  invitationA = await world.db.insertInvitation(
    world.fixture.a.organization.id,
    world.fixture.a.members.owner.id,
  );
  invitationB = await world.db.insertInvitation(
    world.fixture.b.organization.id,
    world.fixture.b.members.owner.id,
  );
}, SLOW);
afterAll(async () => {
  await world?.stop();
  await clones.finish();
}, SLOW);

const a = () => world.fixture.a;
const b = () => world.fixture.b;
const bRows = async () =>
  (await world.db.allInvitations()).filter((row) => row.organization_id === b().organization.id);
const address = () => `leak-${randomBytes(6).toString("hex")}@example.test`;
const PERMITTED_CREATE: Record<string, boolean> = {
  owner: true,
  admin: true,
  member: false,
  viewer: false,
};

describe.each(ROLES)("invitations: as the %s of organization A", (role) => {
  const asA = <T>(use: (scope: OrganizationScope) => Promise<T>) =>
    withOrganization(world.database, world.ctx.a[role], use);

  it(
    "[invitations.list] shows A's invitations and none of B's",
    async () => {
      const listed = await asA((scope) => scope.invitations.list());
      const ids = listed.map((invitation) => invitation.id);
      expect(ids).toContain(invitationA);
      expect(ids).not.toContain(invitationB);
      const inA = (await world.db.allInvitations())
        .filter((row) => row.organization_id === a().organization.id)
        .map((row) => row.id)
        .sort();
      expect([...ids].sort()).toEqual(inA);
    },
    SLOW,
  );

  it(
    "[invitations.create] writes in A only, whatever the address, and B's invitations are unchanged",
    async () => {
      const before = await bRows();
      // The address of one of B's members: still only an invitation of A (or a refusal), never a row of B.
      const result = await asA((scope) =>
        scope.invitations.create({ email: b().members.viewer.email, role: "viewer" }, AUDIT),
      );
      if (PERMITTED_CREATE[role]) {
        expect(result.ok).toBe(true);
        const created = (result as { invitation: { id: string } }).invitation.id;
        const row = (await world.db.allInvitations()).find((r) => r.id === created);
        expect(row?.organization_id).toBe(a().organization.id);
        // Control cleanup: revoke it as A's owner, so the fixture stays as it was.
        expect(
          await withOrganization(world.database, world.ctx.a.owner, (scope) =>
            scope.invitations.revoke(created, AUDIT),
          ),
        ).toEqual({ ok: true });
      } else {
        expect(result).toEqual({ ok: false, reason: "forbidden" });
      }
      expect(await bRows()).toEqual(before);
    },
    SLOW,
  );

  it(
    "[invitations.revoke] B's invitation is not found from A (forbidden first for a role without the permission); B's row unchanged",
    async () => {
      const before = await bRows();
      const result = await asA((scope) => scope.invitations.revoke(invitationB, AUDIT));
      expect(result).toEqual({
        ok: false,
        reason: PERMITTED_CREATE[role] ? "not_found" : "forbidden",
      });
      expect(await bRows()).toEqual(before);
      expect(before.map((row) => row.id)).toContain(invitationB);
    },
    SLOW,
  );

  it(
    "[invitations.revoke] control: A's own invitation is revoked by a role that may (then re-seeded)",
    async () => {
      if (!PERMITTED_CREATE[role]) return;
      const own = await world.db.insertInvitation(a().organization.id, a().members.owner.id);
      expect(await asA((scope) => scope.invitations.revoke(own, AUDIT))).toEqual({ ok: true });
    },
    SLOW,
  );
});

describe("invitations: from the JOB scope of organization A (register row 24)", () => {
  const asJobOfA = async <T>(use: Parameters<typeof testScopes.withJob<T>>[2]) => {
    const context = (await testScopes.issueJobContext(world.database, a().organization.id))!;
    return testScopes.withJob(world.database, context, use);
  };

  it(
    "[invitations.job-find] B's invitation is not found for sending; A's is (control); nothing of B changes",
    async () => {
      const before = await bRows();
      expect(await asJobOfA((scope) => scope.invitations.findForSend(invitationB))).toEqual({
        status: "gone",
      });
      const own = await asJobOfA((scope) => scope.invitations.findForSend(invitationA));
      expect(own.status === "ready" ? own.invitation.id : own.status).toBe(invitationA);
      expect(await bRows()).toEqual(before);
    },
    SLOW,
  );

  it(
    "[invitations.job-token] B's invitation cannot be given a token hash from A's job; A's can (control)",
    async () => {
      const before = await bRows();
      expect(
        await asJobOfA((scope) => scope.invitations.storeTokenHash(invitationB, randomBytes(32))),
      ).toBe(false);
      expect(await bRows()).toEqual(before);
      expect(before.find((row) => row.id === invitationB)?.token_hash).toBeNull();
      expect(
        await asJobOfA((scope) => scope.invitations.storeTokenHash(invitationA, randomBytes(32))),
      ).toBe(true);
    },
    SLOW,
  );

  it(
    "[invitations.job-actor] B's people are not actors of A: B's owner is null; the person in both is A's member, never B's owner",
    async () => {
      expect(
        await asJobOfA((scope) =>
          scope.memberships.verifyActor(b().members.owner.id, "invitation:create"),
        ),
      ).toBeNull();
      expect(
        await asJobOfA((scope) =>
          scope.memberships.verifyActor(world.fixture.both.user.id, "invitation:create"),
        ),
      ).toBeNull();
      expect(
        await asJobOfA((scope) =>
          scope.memberships.verifyActor(world.fixture.both.user.id, "member:read"),
        ),
      ).toEqual({ userId: world.fixture.both.user.id, role: "member" });
    },
    SLOW,
  );

  it(
    "[invitations.job-organization] the job's organization is A, and an id of nobody issues no context",
    async () => {
      expect((await asJobOfA((scope) => scope.organization.get()))?.id).toBe(a().organization.id);
      expect(await testScopes.issueJobContext(world.database, randomUUID())).toBeNull();
    },
    SLOW,
  );
});

describe("invitations: the paths around the scopes", () => {
  it(
    "[invitations.unique] the same address may be invited by A and by B: one organization's invitation never blocks another's",
    async () => {
      const email = address();
      const inB = await withOrganization(world.database, world.ctx.b.owner, (scope) =>
        scope.invitations.create({ email, role: "member" }, AUDIT),
      );
      const inA = await withOrganization(world.database, world.ctx.a.owner, (scope) =>
        scope.invitations.create({ email, role: "member" }, AUDIT),
      );
      expect(inB.ok).toBe(true);
      expect(inA.ok).toBe(true);
      for (const [result, context] of [
        [inA, world.ctx.a.owner],
        [inB, world.ctx.b.owner],
      ] as const) {
        const id = (result as { invitation: { id: string } }).invitation.id;
        await withOrganization(world.database, context, (scope) =>
          scope.invitations.revoke(id, AUDIT),
        );
      }
    },
    SLOW,
  );

  it(
    "[invitations.job-scope] the job scope reaches exactly these invitation functions, each attacked above",
    async () => {
      expect(await asKeys()).toEqual(["findForSend", "storeTokenHash"]);
    },
    SLOW,
  );
});

async function asKeys(): Promise<string[]> {
  const context = (await testScopes.issueJobContext(world.database, a().organization.id))!;
  return testScopes.withJob(world.database, context, async (scope) =>
    Object.keys(scope.invitations).sort(),
  );
}
