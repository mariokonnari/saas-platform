import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withOrganization } from "../../src/index.js";
import { trackClones } from "../support/harness.js";
import { ROLES, startLeakWorld, type LeakWorld } from "../support/leak-world.js";

// THE CROSS-TENANT LEAK SUITE, ORGANIZATIONS (sub-step 6). `organizations` is the tenant root, scoped by its own id
// (ADR 0002): the scope reads the ONE row of the organization of the context. There is no list and no way to name
// another organization, so the test is that whatever the role, the answer is A's row and only A's row.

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

describe.each(ROLES)("organizations: as the %s of organization A", (role) => {
  it(
    "[organizations.get] reads A's own row and only that: A's id and name, never B's",
    async () => {
      const a = world.fixture.a.organization;
      const b = world.fixture.b.organization;
      const read = await withOrganization(world.database, world.ctx.a[role], (scope) =>
        scope.organization.get(),
      );
      expect(read?.id).toBe(a.id);
      expect(read?.name).toBe(a.name);
      expect(read?.id).not.toBe(b.id);
      expect(Object.keys(read ?? {}).sort()).toEqual(["createdAt", "id", "name", "updatedAt"]);
      // The row the data layer returned is the row the database holds for A, and B's is untouched.
      expect(await world.db.organizationRow(a.id)).toEqual({ id: a.id, name: a.name });
      expect(await world.db.organizationRow(b.id)).toEqual({ id: b.id, name: b.name });
    },
    SLOW,
  );

  it(
    "[organizations.rename] renames A only, and only for a role with settings:update (owner, admin); B's name is unchanged",
    async () => {
      const a = world.fixture.a.organization;
      const b = world.fixture.b.organization;
      // To its own name: the write runs end to end (lock, fresh role, UPDATE, event) and the fixture stays as it is.
      const result = await withOrganization(world.database, world.ctx.a[role], (scope) =>
        scope.organization.rename({ name: a.name }, { correlationId: null }),
      );
      const allowed = role === "owner" || role === "admin";
      expect(result).toEqual(allowed ? { ok: true } : { ok: false, reason: "forbidden" });
      expect(await world.db.organizationRow(a.id)).toEqual({ id: a.id, name: a.name });
      expect(await world.db.organizationRow(b.id)).toEqual({ id: b.id, name: b.name });
    },
    SLOW,
  );
});

describe("organizations: rename, the control", () => {
  it(
    "[organizations.rename] control: A's owner renames A to a new name and back; B's row never changes",
    async () => {
      const a = world.fixture.a.organization;
      const b = world.fixture.b.organization;
      const rename = (name: string) =>
        withOrganization(world.database, world.ctx.a.owner, (scope) =>
          scope.organization.rename({ name }, { correlationId: null }),
        );
      const temporary = `${a.name} (renamed)`;
      expect(await rename(temporary)).toEqual({ ok: true });
      expect(await world.db.organizationRow(a.id)).toEqual({ id: a.id, name: temporary });
      expect(await world.db.organizationRow(b.id)).toEqual({ id: b.id, name: b.name });
      expect(await rename(a.name)).toEqual({ ok: true });
      expect(await world.db.organizationRow(a.id)).toEqual({ id: a.id, name: a.name });
    },
    SLOW,
  );
});

describe("organizations: B's scope reads B's row", () => {
  it(
    "[organizations.get] control: the answer follows the context, so B's owner gets B and not A",
    async () => {
      const read = await withOrganization(world.database, world.ctx.b.owner, (scope) =>
        scope.organization.get(),
      );
      expect(read?.id).toBe(world.fixture.b.organization.id);
      expect(read?.name).toBe(world.fixture.b.organization.name);
    },
    SLOW,
  );

  it(
    "[organizations.get] has no sibling that lists or names organizations: the scope offers get and rename, and nothing else",
    async () => {
      // rename arrived in orgs-and-invites stop 3; still nothing that lists, names or creates another organization.
      const keys = await withOrganization(world.database, world.ctx.a.admin, async (scope) =>
        Object.keys(scope.organization).sort(),
      );
      expect(keys).toEqual(["get", "rename"]);
    },
    SLOW,
  );
});
