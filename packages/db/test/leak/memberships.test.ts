import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withOrganization, type OrganizationScope } from "../../src/index.js";
import { trackClones } from "../support/harness.js";
import { ROLES, startLeakWorld, type LeakWorld } from "../support/leak-world.js";

// THE CROSS-TENANT LEAK SUITE, MEMBERSHIPS (sub-step 6). A membership is the whole of a person's access to an
// organization (ADR 0002 rule 6), and the member list joins the global `users` table, so two things must hold:
// A's scope shows A's members and nobody else, and what it shows of each person is an id, a name and an email and
// nothing more (ADR 0002 rule 4). The person who belongs to BOTH organizations, a member of A and the owner of B,
// is the test of the second: A must never learn that this person is the owner of B.
//
// There is no write path to memberships: no function in the scope, and no privilege for the runtime role. Removal
// and role changes need the audit writer in the same transaction (ADR 0002 rule 8), which does not exist yet.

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

describe("memberships: the database's own rules, and the absence of a write path", () => {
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
    "[memberships.no-write] the scope has only get and list, and the runtime role cannot insert, update or delete a membership (42501)",
    async () => {
      const keys = await withOrganization(world.database, world.ctx.a.owner, async (scope) =>
        Object.keys(scope.memberships).sort(),
      );
      expect(keys).toEqual(["get", "list"]);
      const user = a().members.viewer.id;
      expect(
        await world.db.runtimeInsertMembership(
          a().organization.id,
          b().members.member.id,
          "viewer",
        ),
      ).toBe("42501");
      expect(await world.db.runtimeUpdateMembershipRole(a().organization.id, user, "owner")).toBe(
        "42501",
      );
      expect(await world.db.runtimeDeleteMembership(a().organization.id, user)).toBe("42501");
      // Nothing changed: the viewer is still a viewer.
      expect(await world.db.membershipRole(a().organization.id, user)).toBe("viewer");
    },
    SLOW,
  );
});
