import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { verifyMembership, withOrganization, type OrganizationScope } from "../../src/index.js";
import { trackClones } from "../support/harness.js";
import { ROLES, startLeakWorld, type LeakWorld } from "../support/leak-world.js";

// THE CROSS-TENANT LEAK SUITE, MEMBERSHIPS (sub-step 6). A membership is the whole of a person's access to an
// organization (ADR 0002 rule 6), and the member list joins the global `users` table, so two things must hold:
// A's scope shows A's members and nobody else, and what it shows of each person is an id, a name and an email and
// nothing more (ADR 0002 rule 4). The person who belongs to BOTH organizations, a member of A and the owner of B,
// is the test of the second: A must never learn that this person is the owner of B.
//
// The write paths (orgs-and-invites stop 3): change a role, remove a member, leave. Each is attacked from A as all four roles:
// it may act on A's members only, never on B's, and B's memberships are read back unchanged as the owner. Controls act on
// temporary members, so the fixture stays as it is for every other test.

const SLOW = 120_000;
const template = inject("saasTemplate");
const clones = trackClones(template);
let world: LeakWorld;

beforeAll(async () => {
  world = await startLeakWorld(clones, { max: 2 });
}, SLOW);
afterAll(async () => {
  await world?.stop();
  await clones.finish();
}, SLOW);

const a = () => world.fixture.a;
const b = () => world.fixture.b;
const ids = (people: Record<string, { id: string }>) =>
  Object.values(people).map((person) => person.id);

describe.each(ROLES)("memberships: as the %s of organization A", (role) => {
  const asA = <T>(use: (scope: OrganizationScope) => Promise<T>) =>
    withOrganization(world.database, world.ctx.a[role], use);

  it(
    "[memberships.list] shows the members of A and nobody else: all five, none of B's",
    async () => {
      const listed = await asA((scope) => scope.memberships.list());
      const shown = listed.map((member) => member.userId).sort();
      expect(shown).toEqual(await world.db.membershipUserIds(a().organization.id)); // exactly the rows the database holds for A
      expect(shown).toEqual([...ids(a().members), world.fixture.both.user.id].sort());
      // B's own people (all but the person in both) are absent.
      for (const theirId of ids(b().members)) expect(shown).not.toContain(theirId);
    },
    SLOW,
  );

  it(
    "[memberships.list] shows each person's id, name and email, and no other key or column",
    async () => {
      const listed = await asA((scope) => scope.memberships.list());
      for (const member of listed) {
        expect(Object.keys(member).sort()).toEqual(["createdAt", "id", "role", "user", "userId"]);
        expect(Object.keys(member.user).sort()).toEqual(["email", "id", "name"]);
      }
      // The values are the fixture's, so a column in the wrong place is not hidden behind the right key names.
      const owner = listed.find((member) => member.userId === a().members.owner.id);
      expect(owner?.user).toEqual({
        id: a().members.owner.id,
        name: a().members.owner.name,
        email: a().members.owner.email,
      });
      expect(owner?.role).toBe("owner");
    },
    SLOW,
  );

  it(
    "[memberships.both-organizations] the person in both organizations shows A's role in A's scope, once, and never B's",
    async () => {
      const both = world.fixture.both;
      const listed = await asA((scope) => scope.memberships.list());
      const rows = listed.filter((member) => member.userId === both.user.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.role).toBe(both.roleInA); // "member": B's role for the same person is "owner"
      expect(rows[0]?.role).not.toBe(both.roleInB);
      expect(rows[0]?.user).toEqual({
        id: both.user.id,
        name: both.user.name,
        email: both.user.email,
      });
      const one = await asA((scope) => scope.memberships.get(both.user.id));
      expect(one?.role).toBe(both.roleInA);
      // Their B membership is a different row, which A's scope cannot return.
      const fromB = await withOrganization(world.database, world.ctx.bothInB, (scope) =>
        scope.memberships.get(both.user.id),
      );
      expect(fromB?.role).toBe(both.roleInB);
      expect(fromB?.id).not.toBe(one?.id);
    },
    SLOW,
  );

  it(
    "[memberships.get] a user who is a member of B only is 'no row' from A's scope, whoever asks",
    async () => {
      for (const theirId of ids(b().members)) {
        expect(await asA((scope) => scope.memberships.get(theirId))).toBeNull();
      }
    },
    SLOW,
  );

  it(
    "[memberships.get] control: A's own members are found, with the role of their row",
    async () => {
      for (const memberRole of ROLES) {
        const found = await asA((scope) => scope.memberships.get(a().members[memberRole].id));
        expect(found?.role).toBe(memberRole);
        expect(found?.user.email).toBe(a().members[memberRole].email);
      }
    },
    SLOW,
  );
});

describe.each(ROLES)("memberships writes: as the %s of organization A", (role) => {
  const asA = <T>(use: (scope: OrganizationScope) => Promise<T>) =>
    withOrganization(world.database, world.ctx.a[role], use);
  const AUDIT = { correlationId: null };

  it(
    "[memberships.changeRole] A cannot change the role of any of B's members (not found, or forbidden for a role without the permission); B is unchanged",
    async () => {
      const before = await world.db.membershipRows(b().organization.id);
      for (const target of ids(b().members)) {
        const result = await asA((scope) =>
          scope.memberships.changeRole(target, { role: "viewer" }, AUDIT),
        );
        expect(result.ok, target).toBe(false);
        expect(["not_found", "forbidden"]).toContain((result as { reason: string }).reason);
      }
      expect(await world.db.membershipRows(b().organization.id)).toEqual(before);
    },
    SLOW,
  );

  it(
    "[memberships.remove] A cannot remove any of B's members; B is unchanged",
    async () => {
      const before = await world.db.membershipRows(b().organization.id);
      for (const target of ids(b().members)) {
        const result = await asA((scope) => scope.memberships.remove(target, AUDIT));
        expect(result.ok, target).toBe(false);
      }
      expect(await world.db.membershipRows(b().organization.id)).toEqual(before);
    },
    SLOW,
  );
});

describe("memberships writes: controls in A, and leave", () => {
  const AUDIT = { correlationId: null };

  it(
    "[memberships.changeRole] control: A's owner changes the role of a temporary member of A, and only that row changes",
    async () => {
      const temp = await world.db.insertUser();
      expect(await world.db.insertMembership(a().organization.id, temp, "viewer")).toBe("ok");
      const beforeB = await world.db.membershipRows(b().organization.id);
      const result = await withOrganization(world.database, world.ctx.a.owner, (scope) =>
        scope.memberships.changeRole(temp, { role: "member" }, AUDIT),
      );
      expect(result).toEqual({ ok: true });
      expect(await world.db.membershipRole(a().organization.id, temp)).toBe("member");
      expect(await world.db.membershipRows(b().organization.id)).toEqual(beforeB);
    },
    SLOW,
  );

  it(
    "[memberships.remove] control: A's owner removes a temporary member of A, who is also in B; their B membership stays",
    async () => {
      const temp = await world.db.insertUser();
      expect(await world.db.insertMembership(a().organization.id, temp, "viewer")).toBe("ok");
      expect(await world.db.insertMembership(b().organization.id, temp, "viewer")).toBe("ok");
      const beforeB = await world.db.membershipRows(b().organization.id);
      const result = await withOrganization(world.database, world.ctx.a.owner, (scope) =>
        scope.memberships.remove(temp, AUDIT),
      );
      expect(result).toEqual({ ok: true });
      expect(await world.db.membershipRole(a().organization.id, temp)).toBeUndefined();
      expect(await world.db.membershipRows(b().organization.id)).toEqual(beforeB);
    },
    SLOW,
  );

  it(
    "[memberships.leave] a person in both organizations leaves A: only their A membership goes, B is unchanged",
    async () => {
      const temp = await world.db.insertUser();
      expect(await world.db.insertMembership(a().organization.id, temp, "member")).toBe("ok");
      expect(await world.db.insertMembership(b().organization.id, temp, "admin")).toBe("ok");
      const beforeB = await world.db.membershipRows(b().organization.id);
      const inA = (await verifyMembership(world.database, temp, a().organization.id))!;
      const result = await withOrganization(world.database, inA, (scope) =>
        scope.memberships.leave(AUDIT),
      );
      expect(result).toEqual({ ok: true });
      expect(await world.db.membershipRole(a().organization.id, temp)).toBeUndefined();
      expect(await world.db.membershipRows(b().organization.id)).toEqual(beforeB);
      expect(await world.db.membershipRole(b().organization.id, temp)).toBe("admin");
    },
    SLOW,
  );
});

describe("memberships: the database's own rules", () => {
  it(
    "[memberships.unique] a second membership of the same person in the same organization is refused (23505)",
    async () => {
      // As the table owner, so that what is shown is the constraint and not the data layer.
      expect(
        await world.db.insertMembership(a().organization.id, a().members.owner.id, "viewer"),
      ).toBe("23505");
      // The control: the same person in an organization they are not in yet is fine.
      expect(
        await world.db.insertMembership(b().organization.id, a().members.admin.id, "viewer"),
      ).toBe("ok");
    },
    SLOW,
  );

  it(
    "[memberships.role-check] a fifth role is refused (23514), and a valid role is accepted",
    async () => {
      // A user who is in neither organization yet is not available: use B's viewer, who is in B only, in A.
      const person = b().members.viewer.id;
      expect(await world.db.insertMembership(a().organization.id, person, "superadmin")).toBe(
        "23514",
      );
      expect(await world.db.insertMembership(a().organization.id, person, "viewer")).toBe("ok");
    },
    SLOW,
  );

  it(
    "[memberships.immutable] the runtime role may change a membership's role but never move it to another organization or person (42501); B is unchanged",
    async () => {
      // Until orgs-and-invites stop 3 this test was [memberships.no-write]: the runtime role had no write at all. Migration 0008
      // grants INSERT (organization, person, role), UPDATE (role) and DELETE; what must still be refused is moving a row.
      const keys = await withOrganization(world.database, world.ctx.a.owner, async (scope) =>
        Object.keys(scope.memberships).sort(),
      );
      expect(keys).toEqual(["changeRole", "get", "leave", "list", "remove"]);
      const user = a().members.viewer.id;
      const beforeB = await world.db.membershipRows(b().organization.id);
      expect(
        await world.db.runtimeMoveMembership(a().organization.id, user, b().organization.id),
      ).toBe("42501");
      expect(
        await world.db.runtimeHandMembership(a().organization.id, user, b().members.member.id),
      ).toBe("42501");
      // Nothing changed: the viewer is still A's viewer, and B's memberships are as they were.
      expect(await world.db.membershipRole(a().organization.id, user)).toBe("viewer");
      expect(await world.db.membershipRows(b().organization.id)).toEqual(beforeB);
    },
    SLOW,
  );
});
