import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  withUnscoped,
  type VerifiedContext,
} from "../../src/index.js";
import { trackClones } from "../support/harness.js";
import {
  ROLES,
  openCountingDatabase,
  startLeakWorld,
  type LeakWorld,
} from "../support/leak-world.js";

// THE CROSS-TENANT LEAK SUITE, THE DOOR (sub-step 6; ADR 0011). A client chooses the organization id (it is in the
// path of every request), so the first line of defence is `verifyMembership`: it must answer null, and the SAME
// null, for an organization that does not exist and for one the user is not a member of. The second is that
// `withOrganization` accepts nothing it did not issue: a missing, forged, cast or copied context is refused, and
// refused BEFORE a connection is taken (shown with a pool that counts them).

const SLOW = 120_000;
const template = inject("saasTemplate");
const clones = trackClones(template);
let world: LeakWorld;
let counting: ReturnType<typeof openCountingDatabase>;

beforeAll(async () => {
  world = await startLeakWorld(clones, { max: 2 });
  counting = openCountingDatabase(clones, world.clone);
}, SLOW);
afterAll(async () => {
  await counting?.close();
  await world?.stop();
  await clones.finish();
}, SLOW);

describe.each(ROLES)("verifyMembership: as the %s of organization A", (role) => {
  it(
    "[verifyMembership] A's user asking for B's organization id gets null: the client-supplied id of a non-member",
    async () => {
      const user = world.fixture.a.members[role].id;
      expect(
        await verifyMembership(world.database, user, world.fixture.b.organization.id),
      ).toBeNull();
      // And for their own organization the same call is not null (the control).
      const own = await verifyMembership(world.database, user, world.fixture.a.organization.id);
      expect(own?.organizationId).toBe(world.fixture.a.organization.id);
      expect(own?.role).toBe(role);
    },
    SLOW,
  );
});

describe("verifyMembership: the cases that must not be told apart", () => {
  it(
    "[verifyMembership] an unknown organization, a non-member and a malformed id give the same answer: null",
    async () => {
      const user = world.fixture.a.members.admin.id;
      const answers = [
        await verifyMembership(world.database, user, randomUUID()), // an organization that does not exist
        await verifyMembership(world.database, user, world.fixture.b.organization.id), // one that exists, and they are not in
        await verifyMembership(world.database, user, "not-a-uuid"),
        await verifyMembership(world.database, user, "' OR '1'='1"),
        await verifyMembership(world.database, randomUUID(), world.fixture.a.organization.id), // a user that does not exist
      ];
      for (const answer of answers) expect(answer).toBeNull();
      // Strictly the same value, not merely falsy: nothing about the reason is visible to the caller.
      expect(new Set(answers).size).toBe(1);
    },
    SLOW,
  );

  it(
    "[verifyMembership] after a membership is deleted as the migration role, a fresh verifyMembership gives null",
    async () => {
      const person = world.fixture.b.members.member.id;
      const a = world.fixture.a.organization.id;
      expect(await world.db.insertMembership(a, person, "member")).toBe("ok");
      expect(await verifyMembership(world.database, person, a)).not.toBeNull();
      await world.db.deleteMembership(a, person);
      expect(await verifyMembership(world.database, person, a)).toBeNull(); // removal is immediate (ADR 0002 rule 7)
    },
    SLOW,
  );

  it(
    "[verifyMembership] the person in both organizations gets a context for each, with the role of each and no mix",
    async () => {
      expect(world.ctx.bothInA.organizationId).toBe(world.fixture.a.organization.id);
      expect(world.ctx.bothInA.role).toBe(world.fixture.both.roleInA);
      expect(world.ctx.bothInB.organizationId).toBe(world.fixture.b.organization.id);
      expect(world.ctx.bothInB.role).toBe(world.fixture.both.roleInB);
      expect(world.ctx.bothInA).not.toBe(world.ctx.bothInB);
    },
    SLOW,
  );
});

describe("no context: withOrganization refuses anything verifyMembership did not issue", () => {
  const forgeries: [string, () => unknown][] = [
    ["undefined", () => undefined],
    [
      "a forged object that names B",
      () => ({
        organizationId: world.fixture.b.organization.id,
        userId: world.fixture.a.members.owner.id,
        role: "owner",
      }),
    ],
    [
      "a cast object that looks exactly like a real, frozen context",
      () =>
        Object.freeze({
          organizationId: world.fixture.a.organization.id,
          userId: world.fixture.a.members.owner.id,
          role: "owner",
        }) as unknown as VerifiedContext,
    ],
    ["a spread copy of a real context", () => ({ ...world.ctx.a.owner })],
    [
      "a spread copy of a real context that names B",
      () => ({ ...world.ctx.a.owner, organizationId: world.fixture.b.organization.id }),
    ],
  ];

  it.each(forgeries)(
    "[no-context] %s is refused, and the pool is touched zero times",
    async (_name, forge) => {
      const before = counting.connectionsTaken();
      await expect(
        withOrganization(counting.database, forge() as VerifiedContext, async () => "ran"),
      ).rejects.toThrow(/issued by verifyMembership/);
      expect(counting.connectionsTaken()).toBe(before);
    },
    SLOW,
  );

  it(
    "[no-context] control: a context that verifyMembership issued is accepted, and takes exactly one connection",
    async () => {
      const before = counting.connectionsTaken();
      expect(await withOrganization(counting.database, world.ctx.a.owner, async () => "ran")).toBe(
        "ran",
      );
      expect(counting.connectionsTaken()).toBe(before + 1);
    },
    SLOW,
  );
});

describe("type level: the compiler refuses what the run-time check would", () => {
  it(
    "[type-level] a raw string is not a context (@ts-expect-error: this line must be a type error)",
    async () => {
      const rawId = world.fixture.a.organization.id;
      // @ts-expect-error a string is not a VerifiedContext
      const attempt = withOrganization(world.database, rawId, async () => 1);
      await expect(attempt).rejects.toThrow(/issued by verifyMembership/);
    },
    SLOW,
  );

  it(
    "[type-level] there is no projects on the unscoped scope (@ts-expect-error): the global scope cannot reach a tenant table",
    async () => {
      await withUnscoped(world.database, async (scope) => {
        // @ts-expect-error the unscoped scope has the global tables' repositories, and the queue (not a table), and nothing else
        const projects = scope.projects;
        expect(projects).toBeUndefined();
        expect(Object.keys(scope).sort()).toEqual([
          "authTokens",
          "credentials",
          "jobs",
          "rateLimits",
          "sessions",
          "users",
        ]);
      });
    },
    SLOW,
  );
});
