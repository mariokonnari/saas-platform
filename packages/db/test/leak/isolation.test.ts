import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { verifyMembership, withOrganization } from "../../src/index.js";
import { refused } from "../support/failure.js";
import { trackClones } from "../support/harness.js";
import { assertOnlyOwnOrganization } from "../support/leak-detect.js";
import { ROLES, startLeakWorld, type LeakWorld } from "../support/leak-world.js";
import { AUDIT } from "../support/audit.js";
import { project } from "../support/projects.js";

// THE CROSS-TENANT LEAK SUITE, ISOLATION UNDER LOAD AND UNDER ATTACK (sub-step 6). Two properties that no single
// call can show:
//   - a pooled connection that served A and then B must carry nothing of A into B, even after a TRANSACTION THAT
//     FAILED (the connection of a failed call is destroyed, and a scope belongs to its one call);
//   - text that looks like SQL is data: it is stored as typed, it changes nothing for anyone else, and the tables
//     are still there.

const SLOW = 120_000;
const NOT_FOUND = { ok: false, reason: "not_found" };
const template = inject("saasTemplate");
const clones = trackClones(template);
let world: LeakWorld; // a pool of THREE with a 2 s wait: the tests that prove a failed call gives its connection back
let busy: LeakWorld; // a pool of EIGHT with a 30 s wait: the one test that queues twenty calls on purpose

beforeAll(async () => {
  world = await startLeakWorld(clones, { max: 3 });
  // [isolation.parallel] puts 20 calls behind 8 connections. The connection timeout also counts the time a call
  // waits in the queue, so on a slow, busy machine (one CPU, a container) a short one could fail the test for being
  // slow and not for leaking. 8 connections keep every connection reused two or three times by both organizations
  // (the point of the test); 30 s is far above any queue wait. A leak still shows: if connections were not given
  // back, the calls past the eighth would wait the full 30 s and fail. The pools of two and three above keep their
  // 2 s: they are what proves the release in `finally`.
  busy = await startLeakWorld(clones, { max: 8, connectionTimeoutMs: 30_000 });
}, SLOW);
afterAll(async () => {
  await busy?.stop();
  await world?.stop();
  await clones.finish();
}, SLOW);

type Side = "a" | "b";
const other = (side: Side): Side => (side === "a" ? "b" : "a");

describe("isolation: a pool shared by both organizations", () => {
  it(
    "[isolation.parallel] 20 interleaved calls for A and B each see only their own rows, with failures in between",
    async () => {
      const calls = Array.from({ length: 20 }, (_, index) => {
        const side: Side = index % 2 === 0 ? "a" : "b";
        const role = ROLES[(index >> 1) % ROLES.length]!;
        const foreignProject = busy.fixture[other(side)].projects[0].id;
        return withOrganization(busy.database, busy.ctx[side][role], async (scope) => {
          const projects = await scope.projects.list();
          const members = await scope.memberships.list();
          const organization = await scope.organization.get();
          const probe = await scope.projects.get(foreignProject); // the other organization's project, asked for by id
          if (index % 5 === 4) throw new Error(`call ${index} fails inside its transaction`); // 4 of the 20 fail
          return { side, projects, members, organization, probe };
        });
      });

      const settled = await Promise.allSettled(calls);
      const failed = settled.filter((result) => result.status === "rejected");
      expect(failed).toHaveLength(4);
      for (const result of failed)
        expect(String((result as PromiseRejectedResult).reason)).toMatch(/fails inside/);

      const fulfilled = settled.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      expect(fulfilled).toHaveLength(16);
      for (const { side, projects, members, organization, probe } of fulfilled) {
        const own = busy.fixture[side];
        assertOnlyOwnOrganization(projects, own.organization.id);
        expect(projects.map((project) => project.id).sort()).toEqual(
          await busy.db.projectIdsOf(own.organization.id),
        );
        expect(members.map((member) => member.userId).sort()).toEqual(
          await busy.db.membershipUserIds(own.organization.id),
        );
        expect(organization?.id).toBe(own.organization.id);
        expect(probe).toBeNull();
      }
    },
    SLOW,
  );

  it(
    "[isolation.pool] failed transactions of both organizations leave nothing behind: the next calls see only their own",
    async () => {
      // Six failures in a row on a pool of three, alternating A and B and failing in three different ways: an error
      // thrown by the caller's code; a duplicate name, which the database refuses (23505) and the repository answers as
      // the result project_name_taken, so the transaction ends in a ROLLBACK and its connection goes back to the pool
      // (projects step, stop 2); and a blank name, which the database's CHECK refuses (23514) and which leaves as a thrown
      // DataError, so the connection is destroyed. If a failed call kept its connection, or a scope outlived its call,
      // the calls after them would hang or see the wrong organization.
      for (let call = 0; call < 6; call += 1) {
        const side: Side = call % 2 === 0 ? "a" : "b";
        const context = world.ctx[side].owner;
        if (call < 2) {
          await expect(
            withOrganization(world.database, context, async (scope) => {
              await scope.projects.list();
              throw new Error("the caller's code failed");
            }),
          ).rejects.toThrow(/caller's code failed/);
        } else if (call < 4) {
          const name = `Pool test ${call}`;
          project(
            await withOrganization(world.database, context, (scope) =>
              scope.projects.create({ name }, AUDIT),
            ),
          );
          expect(
            await withOrganization(world.database, context, (scope) =>
              scope.projects.create({ name }, AUDIT),
            ),
          ).toEqual({ ok: false, reason: "project_name_taken" });
        } else {
          const failure = await refused(() =>
            withOrganization(world.database, context, (scope) =>
              scope.projects.create({ name: "   " }, AUDIT),
            ),
          );
          expect(failure.code).toBe("23514");
        }
      }
      for (const side of ["a", "b"] as const) {
        const listed = await withOrganization(world.database, world.ctx[side].viewer, (scope) =>
          scope.projects.list(),
        );
        assertOnlyOwnOrganization(listed, world.fixture[side].organization.id);
        expect(listed.map((project) => project.id).sort()).toEqual(
          await world.db.projectIdsOf(world.fixture[side].organization.id),
        );
      }
    },
    SLOW,
  );
});

describe("isolation: text that looks like SQL is data", () => {
  const hostileNames = [
    "'; DROP TABLE projects; --",
    'Robert"); DROP TABLE memberships;--',
    "x' OR '1'='1",
    "100%_\\",
    "💥 ‮ unicode",
  ];

  it.each(hostileNames)(
    "[isolation.hostile-input] the name %j is stored as typed and changes nothing for B",
    async (name) => {
      const theirIds = world.fixture.b.projects.map((project) => project.id);
      const theirBefore = await Promise.all(theirIds.map((id) => world.db.projectRow(id)));
      const countBefore = await world.db.projectCount();

      const created = project(
        await withOrganization(world.database, world.ctx.a.owner, (scope) =>
          scope.projects.create({ name }, AUDIT),
        ),
      );
      expect(created.name).toBe(name); // returned as typed
      expect((await world.db.projectRow(created.id))?.name).toBe(name); // and stored as typed
      expect(created.organizationId).toBe(world.fixture.a.organization.id);

      // The tables are all still there, and B's world is exactly what it was.
      expect(await world.db.tableExists("projects")).toBe(true);
      expect(await world.db.tableExists("memberships")).toBe(true);
      expect(await world.db.projectCount()).toBe(countBefore + 1);
      expect(await Promise.all(theirIds.map((id) => world.db.projectRow(id)))).toEqual(theirBefore);
      const theirList = await withOrganization(world.database, world.ctx.b.owner, (scope) =>
        scope.projects.list(),
      );
      expect(theirList.map((project) => project.id).sort()).toEqual(
        await world.db.projectIdsOf(world.fixture.b.organization.id),
      );
      expect(theirList.some((project) => project.name === name)).toBe(false);
    },
    SLOW,
  );

  it(
    "[isolation.hostile-input] as an id, a rename target and an organization id it finds nothing and changes nothing",
    async () => {
      const hostile = "'; DROP TABLE projects; --";
      const theirIds = world.fixture.b.projects.map((project) => project.id);
      const theirBefore = await Promise.all(theirIds.map((id) => world.db.projectRow(id)));

      await withOrganization(world.database, world.ctx.a.admin, async (scope) => {
        expect(await scope.projects.get(hostile)).toBeNull(); // text in the place of an id
        expect(await scope.projects.remove(hostile, AUDIT)).toBe(false);
        expect(await scope.projects.rename(hostile, "x", AUDIT)).toEqual(NOT_FOUND);
        // B's real ids, with a hostile new name: still B's, still untouched.
        for (const id of theirIds) {
          expect(await scope.projects.rename(id, hostile, AUDIT)).toEqual(NOT_FOUND);
          expect(await scope.projects.remove(id, AUDIT)).toBe(false);
        }
      });
      expect(
        await verifyMembership(world.database, world.fixture.a.members.admin.id, hostile),
      ).toBeNull();
      expect(await world.db.tableExists("projects")).toBe(true);
      expect(await Promise.all(theirIds.map((id) => world.db.projectRow(id)))).toEqual(theirBefore);
    },
    SLOW,
  );
});
