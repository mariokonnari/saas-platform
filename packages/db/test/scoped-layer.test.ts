import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  withUnscoped,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { TABLE_DECLARATIONS } from "../src/schema/classification.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { openDatabase, twoOrganizations } from "./support/seed.js";

// The repositories of the scoped layer (data foundation sub-step 5), through the PUBLIC API and as the RUNTIME
// role. Each repository is bound to the verified context when the scope is built, and nothing takes an
// organization. This file shows what each function does for the organization of the context; the full leak suite,
// which attacks every path as every role from the other organization, is sub-step 6.

const SLOW = { timeout: 120_000 };
const UNIQUE_VIOLATION = "23505";

// Auth step, stop 1a (ADR 0013): the four auth tables exist and are global, and their repositories are stop 1b. This is the
// visible gap, and it EXPIRES BY ITSELF: the test "the exemption list expires by itself" fails the moment the unscoped scope
// gains a repository for any of them (by the planned name, by the table's name, or under any other name), so stop 1b cannot
// leave the list non-empty. Each entry carries the key it is planned to get (camelCase words against snake_case table names,
// which 1b maps). Delete an entry when its repository exists; delete the list when it is empty.
const WITHOUT_A_REPOSITORY_UNTIL_STOP_1B: ReadonlyArray<{ table: string; plannedKey: string }> = [
  { table: "auth_tokens", plannedKey: "authTokens" },
  { table: "rate_limits", plannedKey: "rateLimits" },
  { table: "sessions", plannedKey: "sessions" },
  { table: "user_credentials", plannedKey: "credentials" },
];

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client; // the migration role: seeding, and reading the rows back without the layer
let app: ReturnType<typeof openDatabase>;
let database: Database;
let world: Awaited<ReturnType<typeof twoOrganizations>>;
let asAdminOfA: VerifiedContext;
let asOwnerOfB: VerifiedContext;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 4);
  database = app.database;
  world = await twoOrganizations(owner);
  asAdminOfA = (await verifyMembership(
    database,
    world.a.members.admin.id,
    world.a.organization.id,
  ))!;
  asOwnerOfB = (await verifyMembership(
    database,
    world.b.members.owner.id,
    world.b.organization.id,
  ))!;
}, SLOW.timeout);

afterAll(async () => {
  await app?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);

const row = async (id: string) =>
  (await owner.query("SELECT * FROM projects WHERE id = $1", [id])).rows[0] as
    | {
        name: string;
        organization_id: string;
        created_by_user_id: string;
        created_at: Date;
        updated_at: Date;
      }
    | undefined;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("projects", SLOW, () => {
  it("create takes the organization and the creator from the context and nothing else", async () => {
    // A caller that sends an organization and a creator of its own (a cast, or plain JavaScript): both are ignored.
    const hostile = {
      name: "Made by A's admin",
      organizationId: world.b.organization.id,
      createdByUserId: world.b.members.owner.id,
    } as unknown as { name: string };
    const created = await withOrganization(database, asAdminOfA, (scope) =>
      scope.projects.create(hostile),
    );

    expect(created.organizationId).toBe(world.a.organization.id);
    expect(created.createdByUserId).toBe(world.a.members.admin.id);
    const stored = await row(created.id);
    expect(stored?.organization_id).toBe(world.a.organization.id);
    expect(stored?.created_by_user_id).toBe(world.a.members.admin.id);
  });

  it("get and list return this organization's projects and never the other's", async () => {
    const [first, second] = world.a.projects;
    const found = await withOrganization(database, asAdminOfA, (scope) =>
      scope.projects.get(first.id),
    );
    expect(found?.id).toBe(first.id);
    expect(found?.organizationId).toBe(world.a.organization.id);

    // Organization B's project id, asked for by A: no row, as for an id that does not exist.
    const theirs = world.b.projects[0].id;
    expect(
      await withOrganization(database, asAdminOfA, (scope) => scope.projects.get(theirs)),
    ).toBeNull();

    const listed = await withOrganization(database, asAdminOfA, (scope) => scope.projects.list());
    const ids = listed.map((project) => project.id);
    expect(ids).toContain(first.id);
    expect(ids).toContain(second.id);
    expect(ids).not.toContain(theirs);
    expect(listed.every((project) => project.organizationId === world.a.organization.id)).toBe(
      true,
    );
  });

  it("an id that is not a uuid is 'no row', not an error that says something else", async () => {
    await withOrganization(database, asAdminOfA, async (scope) => {
      expect(await scope.projects.get("not-a-uuid")).toBeNull();
      expect(await scope.projects.rename("not-a-uuid", "x")).toBeNull();
      expect(await scope.projects.remove("not-a-uuid")).toBe(false);
    });
  });

  it("rename changes the name and moves updated_at later, and leaves id, created_at, creator and organization alone", async () => {
    const created = await withOrganization(database, asAdminOfA, (scope) =>
      scope.projects.create({ name: "Before the rename" }),
    );
    await pause(30); // updated_at must be a later instant than the creation
    const renamed = await withOrganization(database, asAdminOfA, (scope) =>
      scope.projects.rename(created.id, "After the rename"),
    );

    expect(renamed?.name).toBe("After the rename");
    expect(renamed!.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    expect(renamed!.updatedAt.getTime()).toBeGreaterThan(renamed!.createdAt.getTime());
    expect(renamed!.createdAt.getTime()).toBe(created.createdAt.getTime());
    expect(renamed!.id).toBe(created.id);
    expect(renamed!.createdByUserId).toBe(created.createdByUserId);
    expect(renamed!.organizationId).toBe(created.organizationId);
    const stored = await row(created.id);
    expect(stored?.name).toBe("After the rename");
  });

  it("rename and remove of the other organization's project change nothing and say 'no row'", async () => {
    const theirs = world.b.projects[1];
    const before = await row(theirs.id);

    expect(
      await withOrganization(database, asAdminOfA, (scope) =>
        scope.projects.rename(theirs.id, "Hijacked"),
      ),
    ).toBeNull();
    expect(
      await withOrganization(database, asAdminOfA, (scope) => scope.projects.remove(theirs.id)),
    ).toBe(false);

    expect(await row(theirs.id)).toEqual(before); // untouched: same name, same updated_at
  });

  it("remove deletes this organization's project and reports it", async () => {
    const created = await withOrganization(database, asAdminOfA, (scope) =>
      scope.projects.create({ name: "To be removed" }),
    );
    expect(
      await withOrganization(database, asAdminOfA, (scope) => scope.projects.remove(created.id)),
    ).toBe(true);
    expect(await row(created.id)).toBeUndefined();
    expect(
      await withOrganization(database, asAdminOfA, (scope) => scope.projects.remove(created.id)),
    ).toBe(false);
  });

  it("a name is unique within one organization and free in another (ADR 0001 rule 4)", async () => {
    const name = `Shared name ${Date.now()}`;
    await withOrganization(database, asAdminOfA, (scope) => scope.projects.create({ name }));
    // The same name in the other organization is fine.
    await withOrganization(database, asOwnerOfB, (scope) => scope.projects.create({ name }));
    // Twice in one organization is refused by the database.
    const failure = await refused(() =>
      withOrganization(database, asAdminOfA, (scope) => scope.projects.create({ name })),
    );
    expect(failure.code).toBe(UNIQUE_VIOLATION);
  });

  it.each(["owner", "admin", "member", "viewer"] as const)(
    "scoping does not depend on the role: the %s of organization A lists only A's projects",
    async (role) => {
      const context = (await verifyMembership(
        database,
        world.a.members[role].id,
        world.a.organization.id,
      ))!;
      const listed = await withOrganization(database, context, (scope) => scope.projects.list());
      expect(listed.length).toBeGreaterThanOrEqual(2);
      expect(listed.every((project) => project.organizationId === world.a.organization.id)).toBe(
        true,
      );
    },
  );
});

describe("memberships", SLOW, () => {
  it("list returns the members of this organization, with the three user fields and no others", async () => {
    const members = await withOrganization(database, asAdminOfA, (scope) =>
      scope.memberships.list(),
    );

    expect(members.map((m) => m.userId).sort()).toEqual(
      Object.values(world.a.members)
        .map((user) => user.id)
        .sort(),
    );
    for (const member of members) {
      expect(Object.keys(member).sort()).toEqual(["createdAt", "id", "role", "user", "userId"]);
      expect(Object.keys(member.user).sort()).toEqual(["email", "id", "name"]);
      expect(member.user.id).toBe(member.userId);
    }
    const roles = Object.fromEntries(members.map((m) => [m.userId, m.role]));
    expect(roles[world.a.members.viewer.id]).toBe("viewer");
    expect(roles[world.a.members.owner.id]).toBe("owner");
  });

  it("a person who belongs to both organizations shows in each list once, with nothing about the other", async () => {
    const both = world.a.members.member;
    await owner.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'viewer')",
      [world.b.organization.id, both.id],
    );
    const inA = await withOrganization(database, asAdminOfA, (scope) => scope.memberships.list());
    const inB = await withOrganization(database, asOwnerOfB, (scope) => scope.memberships.list());
    expect(inA.filter((m) => m.userId === both.id)).toHaveLength(1);
    expect(inB.filter((m) => m.userId === both.id)).toHaveLength(1);
    expect(inA.find((m) => m.userId === both.id)?.role).toBe("member"); // the role of THIS organization
    expect(inB.find((m) => m.userId === both.id)?.role).toBe("viewer");
  });

  it("get finds a member of this organization and says null for a user who is not one", async () => {
    const member = world.a.members.viewer;
    const found = await withOrganization(database, asAdminOfA, (scope) =>
      scope.memberships.get(member.id),
    );
    expect(found?.user).toEqual({ id: member.id, name: member.name, email: member.email });
    // An owner of B is not a member of A.
    expect(
      await withOrganization(database, asAdminOfA, (scope) =>
        scope.memberships.get(world.b.members.owner.id),
      ),
    ).toBeNull();
    expect(
      await withOrganization(database, asAdminOfA, (scope) => scope.memberships.get("nope")),
    ).toBeNull();
  });

  it("has no path that changes a membership: only get and list exist", async () => {
    const keys = await withOrganization(database, asAdminOfA, async (scope) =>
      Object.keys(scope.memberships).sort(),
    );
    expect(keys).toEqual(["get", "list"]);
  });
});

describe("organization", SLOW, () => {
  it("get returns the organization of the context, and only that one", async () => {
    const mine = await withOrganization(database, asAdminOfA, (scope) => scope.organization.get());
    expect(mine?.id).toBe(world.a.organization.id);
    expect(mine?.name).toBe(world.a.organization.name);
    const theirs = await withOrganization(database, asOwnerOfB, (scope) =>
      scope.organization.get(),
    );
    expect(theirs?.id).toBe(world.b.organization.id);
  });
});

describe("the shape of the scopes", SLOW, () => {
  it("no repository function takes an organization: each has the arity of its own arguments (register row 23)", async () => {
    const arity = await withOrganization(database, asAdminOfA, async (scope) => ({
      create: scope.projects.create.length,
      get: scope.projects.get.length,
      list: scope.projects.list.length,
      rename: scope.projects.rename.length,
      remove: scope.projects.remove.length,
      membersGet: scope.memberships.get.length,
      membersList: scope.memberships.list.length,
      organizationGet: scope.organization.get.length,
    }));
    expect(arity).toEqual({
      create: 1, // { name }
      get: 1, // id
      list: 0,
      rename: 2, // id, name
      remove: 1, // id
      membersGet: 1, // user id
      membersList: 0,
      organizationGet: 0,
    });
  });

  it("the organization scope has exactly organization, memberships and projects, and jobs (the queue, not a table)", async () => {
    const keys = await withOrganization(database, asAdminOfA, async (scope) =>
      Object.keys(scope).sort(),
    );
    expect(keys).toEqual(["jobs", "memberships", "organization", "projects"]);
  });

  it("the unscoped scope reaches the global tables of the classification and nothing else (ADR 0005 rule 8)", async () => {
    const keys = await withUnscoped(database, async (scope) => Object.keys(scope).sort());
    const globalTables = Object.entries(TABLE_DECLARATIONS)
      .filter(([, declaration]) => declaration.kind === "global")
      .map(([name]) => name)
      .sort();
    // `jobs` is not a table: it reaches the queue (and no tenant row), so the table repositories are what is compared.
    const repositories = keys.filter((key) => key !== "jobs");
    // The temporary exemption list (auth step, stop 1a): see WITHOUT_A_REPOSITORY_UNTIL_STOP_1B. Each entry must be a
    // real global table (so the list cannot go stale), and the scope must hold a repository for every OTHER global table.
    for (const { table } of WITHOUT_A_REPOSITORY_UNTIL_STOP_1B) {
      expect(globalTables, table).toContain(table);
    }
    const exempt = WITHOUT_A_REPOSITORY_UNTIL_STOP_1B.map(({ table }) => table);
    expect(repositories).toEqual(globalTables.filter((name) => !exempt.includes(name)));
    expect(keys).toEqual(["jobs", "users"]);
  });

  it("the exemption list expires by itself: the moment any listed table gains a repository, under ANY name, this fails until the entry is deleted", async () => {
    const keys = await withUnscoped(database, async (scope) => Object.keys(scope).sort());
    const repositories = keys.filter((key) => key !== "jobs");
    if (WITHOUT_A_REPOSITORY_UNTIL_STOP_1B.length === 0) return; // the list is empty: nothing is exempt, nothing to expire
    const how =
      "Delete the entry from WITHOUT_A_REPOSITORY_UNTIL_STOP_1B and map the table to its key in the comparison above; when the list is empty, delete this test's guard.";
    // By the planned name, and by the table's own name.
    for (const { table, plannedKey } of WITHOUT_A_REPOSITORY_UNTIL_STOP_1B) {
      expect(
        repositories,
        `${table} has a repository (${plannedKey}) but is still exempt. ${how}`,
      ).not.toContain(plannedKey);
      expect(
        repositories,
        `${table} has a repository (${table}) but is still exempt. ${how}`,
      ).not.toContain(table);
    }
    // Under any other name: while the list is not empty, the only table repository is users.
    expect(
      repositories,
      `The unscoped scope gained a repository while ${WITHOUT_A_REPOSITORY_UNTIL_STOP_1B.map(({ table }) => table).join(", ")} are still exempt. ${how}`,
    ).toEqual(["users"]);
  });

  it("the unscoped scope has no projects: a type error, and a missing property at run time (@ts-expect-error)", async () => {
    await withUnscoped(database, async (scope) => {
      // @ts-expect-error there is no projects repository on the unscoped scope
      const projects = scope.projects;
      expect(projects).toBeUndefined();
    });
  });
});
