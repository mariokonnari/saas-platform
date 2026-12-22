import { ROLES } from "@saas/shared";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withOrganization, withUser, type VerifiedContext } from "../../src/index.js";
import {
  AUDIT,
  newLinkToken,
  startDemoWorld,
  swapFrom,
  type DemoWorld,
  type StartedDemo,
} from "../support/demo-world.js";
import { refused } from "../support/failure.js";
import { trackClones } from "../support/harness.js";

// THE CROSS-TENANT LEAK SUITE, THE DEMO (going-public stop 6.1; register rows 35 to 38). Two demos, A and B, made by the real seed, and a
// real organization R. Every door into the demo tables is attacked from A: the Demo inbox through A's organization scope (B's messages
// are never listed), the database itself (an inbox row for R is refused, even to the table owner), and the named functions with no
// organization context (A's visitor cannot switch to B's people or accept B's invitation, and B is read back unchanged after each).

const SLOW = 120_000;
const clones = trackClones(inject("saasTemplate"));
let world: DemoWorld;
let a: StartedDemo;
let b: StartedDemo;
let tokenB: { token: string; hash: Buffer };
let invitationB: string;

beforeAll(async () => {
  world = await startDemoWorld(clones);
  a = await world.start();
  b = await world.start();
  const [inviteA] = await world.invitationsOf(a.organizationId);
  await world.sendInvitation(a.organizationId, inviteA!.id);
  const [inviteB] = await world.invitationsOf(b.organizationId);
  invitationB = inviteB!.id;
  tokenB = await world.sendInvitation(b.organizationId, invitationB);
}, SLOW);
afterAll(async () => {
  await world?.stop();
  await clones.finish();
}, SLOW);

const REFUSED = { ok: false, reason: "refused" };
const ownerContext = async (demo: StartedDemo): Promise<VerifiedContext> =>
  (await world.context(demo.userId, demo.organizationId))!;

describe("the Demo inbox (register row 38)", () => {
  it(
    "[demoInbox.list] A's inbox lists A's messages and none of B's, and a real organization's inbox is empty",
    async () => {
      const listed = await withOrganization(world.database, await ownerContext(a), (scope) =>
        scope.demoInbox.list(),
      );
      const inboxA = await world.inboxOf(a.organizationId);
      expect(listed.map((message) => message.id)).toEqual(inboxA.map((row) => row.id));
      expect(listed).toHaveLength(1);
      expect(listed.map((message) => message.linkToken)).not.toContain(tokenB.token);
      const real = await world.realOrganization();
      const realContext = (await world.context(real.ownerId, real.organizationId))!;
      expect(
        await withOrganization(world.database, realContext, (scope) => scope.demoInbox.list()),
      ).toEqual([]);
    },
    SLOW,
  );

  it(
    "[demoInbox.real-organization] the database refuses an inbox row for a real organization, even to the table owner (M16)",
    async () => {
      const real = await world.realOrganization();
      const failure = await refused(() =>
        world.insertInboxRow(real.organizationId, real.invitationId, newLinkToken().token),
      );
      expect(failure.code).toBe("23503");
      expect(failure.message).toContain("demo_inbox_demo_organizations_fk");
      // A's invitation paired with B's organization is refused too (the composite key).
      const [inviteA] = await world.invitationsOf(a.organizationId);
      const crossed = await refused(() =>
        world.insertInboxRow(b.organizationId, inviteA!.id, newLinkToken().token),
      );
      expect(crossed.code).toBe("23503");
      expect(crossed.message).toContain("demo_inbox_invitation_fk");
    },
    SLOW,
  );

  it(
    "[demoInbox.cascade] revoking a demo invitation through the scope removes its message with it, and only its own",
    async () => {
      const demo = await world.start();
      const invitations = await world.invitationsOf(demo.organizationId);
      for (const invitation of invitations)
        await world.sendInvitation(demo.organizationId, invitation.id);
      const bBefore = await world.snapshot(b.organizationId);
      const revoked = await withOrganization(world.database, await ownerContext(demo), (scope) =>
        scope.invitations.revoke(invitations[0]!.id, AUDIT),
      );
      expect(revoked).toEqual({ ok: true });
      expect((await world.inboxOf(demo.organizationId)).map((row) => row.invitation_id)).toEqual([
        invitations[1]!.id,
      ]);
      expect(await world.snapshot(b.organizationId)).toEqual(bBefore);
    },
    SLOW,
  );
});

describe("the named demo functions, attacked from demo A", () => {
  it(
    "[demo.seed] two demos share no person, no project, no invitation and no event, and seeding a third changes neither",
    async () => {
      const aBefore = await world.snapshot(a.organizationId);
      const bBefore = await world.snapshot(b.organizationId);
      await world.start();
      expect(await world.snapshot(a.organizationId)).toEqual(aBefore);
      expect(await world.snapshot(b.organizationId)).toEqual(bBefore);
      const peopleA = (await world.people(a.organizationId)).map((person) => person.user_id);
      const peopleB = (await world.people(b.organizationId)).map((person) => person.user_id);
      expect(peopleA.filter((id) => peopleB.includes(id))).toEqual([]);
    },
    SLOW,
  );

  it(
    "[demo.identity] A's people are named in A only: no identity read of theirs names B",
    async () => {
      for (const person of await world.people(a.organizationId)) {
        const identity = await withUser(world.database, person.user_id, (scope) =>
          scope.demo.identity(),
        );
        expect(identity?.organizationId).toBe(a.organizationId);
      }
    },
    SLOW,
  );

  it(
    "[demo.switch] A's visitor cannot switch to any of B's people, with one answer, and B's sessions and rows are untouched (M1)",
    async () => {
      const demo = await world.start();
      const bBefore = await world.snapshot(b.organizationId);
      const sessionsBefore = await world.allSessions();
      for (const person of await world.people(b.organizationId)) {
        const result = await withUser(world.database, demo.userId, (scope) =>
          scope.demo.switchMember(person.user_id, swapFrom(demo.session), AUDIT),
        );
        expect(result, person.role ?? "").toEqual(REFUSED);
      }
      expect(await world.allSessions()).toEqual(sessionsBefore);
      expect(await world.snapshot(b.organizationId)).toEqual(bBefore);
      // Control: the same call to A's own admin works.
      const admin = (await world.people(demo.organizationId)).find(
        (person) => person.role === ROLES[1],
      )!;
      const own = await withUser(world.database, demo.userId, (scope) =>
        scope.demo.switchMember(admin.user_id, swapFrom(demo.session), AUDIT),
      );
      expect(own.ok).toBe(true);
    },
    SLOW,
  );

  it(
    "[demo.accept] A's visitor cannot accept B's invitation by its token's hash; B's invitation, message and rows are untouched (M11)",
    async () => {
      const demo = await world.start();
      const bBefore = await world.snapshot(b.organizationId);
      const usersBefore = await world.count("users");
      const result = await withUser(world.database, demo.userId, (scope) =>
        scope.demo.acceptInvitation(tokenB.hash, swapFrom(demo.session), AUDIT),
      );
      expect(result).toEqual(REFUSED);
      expect(await world.snapshot(b.organizationId)).toEqual(bBefore);
      expect(await world.count("users")).toBe(usersBefore);
      expect((await world.inboxOf(b.organizationId)).map((row) => row.invitation_id)).toEqual([
        invitationB,
      ]);
      // The raw token itself is not a key to anything: only its hash is ever compared.
      const raw = await withUser(world.database, demo.userId, (scope) =>
        scope.demo.acceptInvitation(Buffer.from(tokenB.token), swapFrom(demo.session), AUDIT),
      );
      expect(raw).toEqual(REFUSED);
    },
    SLOW,
  );
});
