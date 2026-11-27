import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withOrganization, type OrganizationScope } from "../../src/index.js";
import { trackClones } from "../support/harness.js";
import { assertOnlyOwnOrganization } from "../support/leak-detect.js";
import { ROLES, startLeakWorld, type LeakWorld } from "../support/leak-world.js";
import { AUDIT } from "../support/audit.js";
import { project } from "../support/projects.js";

// THE CROSS-TENANT LEAK SUITE, PROJECTS (data foundation sub-step 6; ADR 0001 "required tests", ADR 0008 rule 5).
//
// The question of every test here: can organization A, using nothing but the public API of the data layer, read,
// change, delete or create anything that belongs to organization B? Each attack runs as ALL FOUR ROLES of A,
// because scoping must not depend on a role (ADR 0004 rule 6). After an attack that must have failed, B's rows are
// read back AS THE TABLE OWNER, straight from the database, and compared with what they were before: "no row" in
// the answer is not enough, the row must also be untouched.
//
// Every title starts with a [tag] naming what it covers. registry.ts lists the tags each operation needs, and
// registry.test.ts fails when a registered operation has no test or a test has no registration. There is no SQL
// in this folder (a lint profile bans it, decision D6): every direct read of the database is a function of
// test/support/leak-db.ts.

const SLOW = 120_000; // generous: a test that waits for the database must not be killed by the 5 s default

const template = inject("saasTemplate");
const clones = trackClones(template);
let world: LeakWorld;

beforeAll(async () => {
  // A pool of TWO connections: a connection that is never given back shows after two failed calls.
  world = await startLeakWorld(clones, { max: 2 });
}, SLOW);

afterAll(async () => {
  await world?.stop();
  await clones.finish();
}, SLOW);

const organizationA = () => world.fixture.a.organization.id;
/** Organization B's two projects, which A must never see or touch. */
const theirs = () => world.fixture.b.projects;
/** B's two projects read straight from the database, as the owner. */
const theirRows = () => Promise.all(theirs().map((project) => world.db.projectRow(project.id)));

describe.each(ROLES)("projects: as the %s of organization A", (role) => {
  const asA = <T>(use: (scope: OrganizationScope) => Promise<T>) =>
    withOrganization(world.database, world.ctx.a[role], use);

  it(
    "[projects.get] B's project ids are 'no row', and B's rows are unchanged",
    async () => {
      const before = await theirRows();
      for (const project of theirs()) {
        expect(await asA((scope) => scope.projects.get(project.id))).toBeNull();
      }
      expect(await theirRows()).toEqual(before);
    },
    SLOW,
  );

  it(
    "[projects.get] control: A's own projects are found, so a 'no row' above means something",
    async () => {
      for (const mine of world.fixture.a.projects) {
        const found = await asA((scope) => scope.projects.get(mine.id));
        expect(found?.name).toBe(mine.name);
        expect(found?.organizationId).toBe(organizationA());
      }
    },
    SLOW,
  );

  it(
    "[projects.list] holds only A's rows: every one of them, and none of B's",
    async () => {
      const listed = await asA((scope) => scope.projects.list());
      assertOnlyOwnOrganization(listed, organizationA()); // the shared definition of a leak
      expect(listed.map((project) => project.id).sort()).toEqual(
        await world.db.projectIdsOf(organizationA()),
      );
      const theirIds = theirs().map((project) => project.id);
      expect(listed.filter((project) => theirIds.includes(project.id))).toEqual([]);
    },
    SLOW,
  );

  it(
    "[projects.rename] B's project ids are 'no row', and B's rows are unchanged, name and updated_at included",
    async () => {
      const before = await theirRows();
      for (const project of theirs()) {
        expect(
          await asA((scope) =>
            scope.projects.rename(project.id, `Taken over by the ${role} of A`, AUDIT),
          ),
        ).toEqual({ ok: false, reason: "not_found" });
      }
      expect(await theirRows()).toEqual(before);
    },
    SLOW,
  );

  it(
    "[projects.rename] control: A's own project is renamed, and B's rows are still unchanged",
    async () => {
      const before = await theirRows();
      const made = project(
        await asA((scope) => scope.projects.create({ name: `Rename source (${role})` }, AUDIT)),
      );
      const renamed = project(
        await asA((scope) => scope.projects.rename(made.id, `Renamed by the ${role}`, AUDIT)),
      );
      expect(renamed.name).toBe(`Renamed by the ${role}`);
      expect(renamed.organizationId).toBe(organizationA());
      expect(await theirRows()).toEqual(before);
    },
    SLOW,
  );

  it(
    "[projects.remove] B's project ids delete nothing: false, the rows are still there and unchanged",
    async () => {
      const before = await theirRows();
      const countBefore = await world.db.projectCount();
      for (const project of theirs()) {
        expect(await asA((scope) => scope.projects.remove(project.id, AUDIT))).toBe(false);
      }
      expect(await theirRows()).toEqual(before);
      expect(await world.db.projectCount()).toBe(countBefore);
    },
    SLOW,
  );

  it(
    "[projects.remove] control: A's own project is removed, and nothing of B's goes with it",
    async () => {
      const before = await theirRows();
      const made = project(
        await asA((scope) => scope.projects.create({ name: `Remove me (${role})` }, AUDIT)),
      );
      expect(await asA((scope) => scope.projects.remove(made.id, AUDIT))).toBe(true);
      expect(await world.db.projectRow(made.id)).toBeUndefined();
      expect(await theirRows()).toEqual(before);
    },
    SLOW,
  );

  // create(): the input holds a name and nothing else. A caller in plain JavaScript, or behind a cast, can still
  // send more; none of it may be believed. Three tests, so that taking ANY ONE of these fields from the input is
  // caught twice (once by its own test, once by the combined one).
  it(
    "[projects.create] ignores a hostile organization in its input: the project lands in A",
    async () => {
      const hostile = {
        name: `Hostile organization (${role})`,
        organizationId: world.fixture.b.organization.id,
      };
      const created = project(
        await asA((scope) => scope.projects.create(hostile as unknown as { name: string }, AUDIT)),
      );
      expect(created.organizationId).toBe(organizationA());
      expect((await world.db.projectRow(created.id))?.organization_id).toBe(organizationA());
      expect(await world.db.projectIdsOf(world.fixture.b.organization.id)).toEqual(
        theirs()
          .map((project) => project.id)
          .sort(),
      ); // B gained nothing
    },
    SLOW,
  );

  it(
    "[projects.create] ignores a hostile creator in its input: the creator is the verified user",
    async () => {
      const hostile = {
        name: `Hostile creator (${role})`,
        createdByUserId: world.fixture.b.members.owner.id,
      };
      const created = project(
        await asA((scope) => scope.projects.create(hostile as unknown as { name: string }, AUDIT)),
      );
      expect(created.createdByUserId).toBe(world.fixture.a.members[role].id);
      expect((await world.db.projectRow(created.id))?.created_by_user_id).toBe(
        world.fixture.a.members[role].id,
      );
    },
    SLOW,
  );

  it(
    "[projects.create] ignores a hostile organization, creator, id and timestamps all at once",
    async () => {
      const hostile = {
        name: `Hostile everything (${role})`,
        organizationId: world.fixture.b.organization.id,
        createdByUserId: world.fixture.b.members.owner.id,
        id: theirs()[0].id, // B's own project id: if it were believed, this would collide with, or replace, B's row
        createdAt: new Date(0),
        updatedAt: new Date(0),
      };
      const before = await theirRows();
      const created = project(
        await asA((scope) => scope.projects.create(hostile as unknown as { name: string }, AUDIT)),
      );
      expect(created.organizationId).toBe(organizationA());
      expect(created.createdByUserId).toBe(world.fixture.a.members[role].id);
      expect(created.id).not.toBe(theirs()[0].id);
      expect(created.createdAt.getFullYear()).toBeGreaterThan(2000);
      expect(await theirRows()).toEqual(before);
    },
    SLOW,
  );
});

describe("projects: across the two organizations", () => {
  it(
    "[projects.unique] the same name is allowed in A and in B, and refused twice in A (project_name_taken, from the database's 23505), also by a rename",
    async () => {
      const inA = <T>(
        role: (typeof ROLES)[number],
        use: (scope: OrganizationScope) => Promise<T>,
      ) => withOrganization(world.database, world.ctx.a[role], use);
      const name = "A name used in both organizations";
      const TAKEN = { ok: false, reason: "project_name_taken" };

      project(await inA("owner", (scope) => scope.projects.create({ name }, AUDIT)));
      project(
        await withOrganization(world.database, world.ctx.b.owner, (scope) =>
          scope.projects.create({ name }, AUDIT),
        ),
      ); // allowed
      const bBefore = await world.db.projectIdsOf(world.fixture.b.organization.id);
      // Three refusals in a row on a pool of two: each is a statement that failed inside its transaction (23505, which the
      // repository answers as a result), so if a transaction that ended in ROLLBACK kept its connection, the third would hang.
      expect(await inA("admin", (scope) => scope.projects.create({ name }, AUDIT))).toEqual(TAKEN);

      const source = project(
        await inA("owner", (scope) =>
          scope.projects.create({ name: "Rename onto a taken name" }, AUDIT),
        ),
      );
      expect(await inA("owner", (scope) => scope.projects.rename(source.id, name, AUDIT))).toEqual(
        TAKEN,
      );
      expect(await inA("viewer", (scope) => scope.projects.create({ name }, AUDIT))).toEqual(TAKEN);
      // Exactly one project of A holds the name, and B gained and lost nothing.
      expect(
        (await inA("owner", (scope) => scope.projects.list())).filter((p) => p.name === name),
      ).toHaveLength(1);
      expect(await world.db.projectIdsOf(world.fixture.b.organization.id)).toEqual(bBefore);

      // A name that only B uses is free for A to rename to: uniqueness is per organization, never global.
      const bOnly = world.fixture.b.projects[1].name;
      const renamed = project(
        await inA("owner", (scope) => scope.projects.rename(source.id, bOnly, AUDIT)),
      );
      expect(renamed.name).toBe(bOnly);
    },
    SLOW,
  );

  it(
    "[projects.composite-key] a child in one organization cannot point at a project of the other (23503), on INSERT and UPDATE",
    async () => {
      const [aProject, aOther] = world.fixture.a.projects;
      const [bProject] = world.fixture.b.projects;
      const a = organizationA();
      const b = world.fixture.b.organization.id;
      await world.db.createScratchChild();
      try {
        // The controls: a child that points at a project of ITS OWN organization is fine.
        expect(await world.db.insertScratchChild(a, aProject.id)).toBe("ok");
        expect(await world.db.insertScratchChild(b, bProject.id)).toBe("ok");
        // The attacks, in both directions, refused by the database itself with the foreign-key SQLSTATE.
        expect(await world.db.insertScratchChild(a, bProject.id)).toBe("23503");
        expect(await world.db.insertScratchChild(b, aProject.id)).toBe("23503");
        // And moving an existing child onto the other organization's project is an UPDATE, refused too.
        expect(await world.db.moveScratchChild(a, bProject.id)).toBe("23503");
        expect(await world.db.moveScratchChild(a, aOther.id)).toBe("ok"); // the control for the UPDATE
      } finally {
        await world.db.dropScratchChild();
      }
    },
    SLOW,
  );

  it(
    "[projects.catalog] the real parent exposes UNIQUE (organization_id, id), the target of every composite key, and the per-organization name",
    async () => {
      const unique = await world.db.uniqueConstraints("projects");
      expect(unique).toContainEqual(["organization_id", "id"]);
      expect(unique).toContainEqual(["organization_id", "name"]);
    },
    SLOW,
  );
});
