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
import { AUDIT } from "./support/audit.js";

// The repositories of the scoped layer (data foundation sub-step 5), through the PUBLIC API and as the RUNTIME
// role. Each repository is bound to the verified context when the scope is built, and nothing takes an
// organization. This file shows what each function does for the organization of the context; the full leak suite,
// which attacks every path as every role from the other organization, is sub-step 6.

const SLOW = { timeout: 120_000 };
const UNIQUE_VIOLATION = "23505";

// Auth step, stop 1b (ADR 0013): the unscoped scope's keys against the classification's global tables, through ONE explicit
// mapping (camelCase words for the snake_case names, and no `user_` prefix where the scope is already about users). The
// temporary exemption list of stop 1a (WITHOUT_A_REPOSITORY_UNTIL_STOP_1B, which failed by itself the moment a listed table
// gained a repository) is EMPTY now and deleted with its guard: every global table has a repository, and a global table
// without a line here, or a repository without a global table, fails the test below.
const SCOPE_KEY_OF_GLOBAL_TABLE: Readonly<Record<string, string>> = {
  auth_tokens: "authTokens",
  rate_limits: "rateLimits",
  sessions: "sessions",
  user_credentials: "credentials",
  users: "users",
};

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
      scope.projects.create(hostile, AUDIT),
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
      expect(await scope.projects.rename("not-a-uuid", "x", AUDIT)).toBeNull();
      expect(await scope.projects.remove("not-a-uuid", AUDIT)).toBe(false);
    });
  });

  it("rename changes the name and moves updated_at later, and leaves id, created_at, creator and organization alone", async () => {
    const created = await withOrganization(database, asAdminOfA, (scope) =>
      scope.projects.create({ name: "Before the rename" }, AUDIT),
    );
    await pause(30); // updated_at must be a later instant than the creation
    const renamed = await withOrganization(database, asAdminOfA, (scope) =>
      scope.projects.rename(created.id, "After the rename", AUDIT),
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
        scope.projects.rename(theirs.id, "Hijacked", AUDIT),
      ),
    ).toBeNull();
    expect(
      await withOrganization(database, asAdminOfA, (scope) =>
        scope.projects.remove(theirs.id, AUDIT),
      ),
    ).toBe(false);

    expect(await row(theirs.id)).toEqual(before); // untouched: same name, same updated_at
  });

  it("remove deletes this organization's project and reports it", async () => {
    const created = await withOrganization(database, asAdminOfA, (scope) =>
      scope.projects.create({ name: "To be removed" }, AUDIT),
    );
    expect(
      await withOrganization(database, asAdminOfA, (scope) =>
        scope.projects.remove(created.id, AUDIT),
      ),
    ).toBe(true);
    expect(await row(created.id)).toBeUndefined();
    expect(
      await withOrganization(database, asAdminOfA, (scope) =>
        scope.projects.remove(created.id, AUDIT),
      ),
    ).toBe(false);
  });

  it("a name is unique within one organization and free in another (ADR 0001 rule 4)", async () => {
    const name = `Shared name ${Date.now()}`;
    await withOrganization(database, asAdminOfA, (scope) => scope.projects.create({ name }, AUDIT));
    // The same name in the other organization is fine.
    await withOrganization(database, asOwnerOfB, (scope) => scope.projects.create({ name }, AUDIT));
    // Twice in one organization is refused by the database.
    const failure = await refused(() =>
      withOrganization(database, asAdminOfA, (scope) => scope.projects.create({ name }, AUDIT)),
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

  it("has exactly the reads and the three audited writes of orgs-and-invites stop 3, and no other path that changes a membership", async () => {
    // Until stop 3 the scope had only get and list (no audited write existed); the writes are tested in membership-writes.test.ts.
    const keys = await withOrganization(database, asAdminOfA, async (scope) =>
      Object.keys(scope.memberships).sort(),
    );
    expect(keys).toEqual(["changeRole", "get", "leave", "list", "remove"]);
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
      auditRecord: scope.audit.record.length,
      auditList: scope.audit.list.length,
      invitationsCreate: scope.invitations.create.length,
      invitationsList: scope.invitations.list.length,
      invitationsRevoke: scope.invitations.revoke.length,
    }));
    expect(arity).toEqual({
      create: 2, // { name }, the audit request (stop 4)
      get: 1, // id
      list: 0,
      rename: 3, // id, name, the audit request
      remove: 2, // id, the audit request
      membersGet: 1, // user id
      membersList: 0,
      organizationGet: 0,
      auditRecord: 2, // the event (action, target id, metadata), the request: no organization, no actor
      auditList: 1, // the options (limit, cursor, filters): no organization (stop 5)
      invitationsCreate: 2, // { email, role }, the audit request (orgs-and-invites stop 4a): no organization, no inviter
      invitationsList: 0,
      invitationsRevoke: 2, // id, the audit request
    });
  });

  it("the organization scope has exactly organization, memberships, invitations (orgs-and-invites stop 4a), projects and audit (the writer, stop 4), and jobs (the queue, not a table)", async () => {
    const keys = await withOrganization(database, asAdminOfA, async (scope) =>
      Object.keys(scope).sort(),
    );
    expect(keys).toEqual([
      "audit",
      "invitations",
      "jobs",
      "memberships",
      "organization",
      "projects",
    ]);
  });

  it("the unscoped scope reaches the global tables of the classification and nothing else (ADR 0005 rule 8)", async () => {
    const keys = await withUnscoped(database, async (scope) => Object.keys(scope).sort());
    // The classification is keyed `schema.table` (audit foundation stop 2). Every global table is in `public`, and the
    // mapping below names them without the schema.
    const globalKeys = Object.entries(TABLE_DECLARATIONS)
      .filter(([, declaration]) => declaration.kind === "global")
      .map(([key]) => key);
    expect(
      globalKeys.every((key) => key.startsWith("public.")),
      globalKeys.join(", "),
    ).toBe(true);
    const globalTables = globalKeys.map((key) => key.slice("public.".length)).sort();
    // `jobs` is not a table: it reaches the queue (and no tenant row), so the table repositories are what is compared.
    const repositories = keys.filter((key) => key !== "jobs");
    // Every global table has its key, and the scope holds exactly those keys: no table without a repository, no repository
    // without a global table (a tenant table can never get one here).
    expect(
      Object.keys(SCOPE_KEY_OF_GLOBAL_TABLE).sort(),
      "the mapping names exactly the global tables",
    ).toEqual(globalTables);
    const expected = globalTables.map((name) => SCOPE_KEY_OF_GLOBAL_TABLE[name]!).sort();
    expect(repositories).toEqual(expected);
    expect(keys).toEqual(["authTokens", "credentials", "jobs", "rateLimits", "sessions", "users"]);
  });

  it("the unscoped scope has no projects: a type error, and a missing property at run time (@ts-expect-error)", async () => {
    await withUnscoped(database, async (scope) => {
      // @ts-expect-error there is no projects repository on the unscoped scope
      const projects = scope.projects;
      expect(projects).toBeUndefined();
    });
  });
});
