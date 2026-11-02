import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withOrganization } from "../../src/index.js";
import { trackClones } from "../support/harness.js";
import { assertOnlyOwnOrganization, foreignRows } from "../support/leak-detect.js";
import { startLeakWorld, type LeakWorld } from "../support/leak-world.js";

// THE CONTROL OF THE LEAK SUITE (sub-step 6): proof that the suite CAN fail. A test that has never been seen red
// proves nothing, and a detector that cannot detect makes every green in this folder worthless. So here is a read
// that DOES leak, written the way a forgotten WHERE clause looks (an unscoped SELECT, as the migration role, in
// test/support/leak-db.ts), run through the very same detector that every other test of the folder uses, and the
// detector must flag it. The mutations of note N138 are the second half of the proof: each takes a real guard
// out of the real code and must turn named tests of this folder red.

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

describe("the suite can fail", () => {
  it(
    "[control.leaks] an unscoped query returns the other organization's projects, and the detector flags them",
    async () => {
      const a = world.fixture.a.organization.id;
      const raw = await world.db.unscopedProjects(); // no WHERE organization_id: the bug the data layer exists to prevent

      const foreign = foreignRows(raw, a);
      expect(foreign.length).toBeGreaterThan(0);
      expect(foreign.map((row) => row.id).sort()).toEqual(
        world.fixture.b.projects.map((project) => project.id).sort(),
      );
      // The assertion the leak tests use throws on it, naming the rows.
      expect(() => assertOnlyOwnOrganization(raw, a)).toThrow(
        /LEAK: 2 row\(s\) of another organization/,
      );
    },
    SLOW,
  );

  it(
    "[control.leaks] the same detector passes the data layer's own answer for the same question",
    async () => {
      const a = world.fixture.a.organization.id;
      const scoped = await withOrganization(world.database, world.ctx.a.owner, (scope) =>
        scope.projects.list(),
      );
      expect(scoped.length).toBeGreaterThan(0); // not vacuous: there is something to inspect
      expect(foreignRows(scoped, a)).toEqual([]);
      expect(() => assertOnlyOwnOrganization(scoped, a)).not.toThrow();
    },
    SLOW,
  );

  it(
    "[control.leaks] the detector also catches a single foreign row hidden in an otherwise clean result",
    async () => {
      const a = world.fixture.a.organization.id;
      const scoped = await withOrganization(world.database, world.ctx.a.owner, (scope) =>
        scope.projects.list(),
      );
      const theirs = await withOrganization(world.database, world.ctx.b.owner, (scope) =>
        scope.projects.list(),
      );
      expect(() => assertOnlyOwnOrganization([...scoped, theirs[0]!], a)).toThrow(/LEAK: 1 row/);
    },
    SLOW,
  );
});
