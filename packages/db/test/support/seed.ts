import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Role } from "@saas/shared";
import { createDatabase } from "../../src/index.js";
import type { CloneDatabase, trackClones } from "./harness.js";

// Test support for the scoped layer: seeding as the migration role (it owns the tables; the runtime role may
// not insert organizations or memberships, which is the point of the grants of migration 0002), and a
// `createDatabase` on a clone whose connections are counted against the file's budget.

const unique = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

export async function newUser(owner: pg.Client, name = "A person") {
  const email = `${unique("person")}@example.com`;
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id",
    [email, name],
  );
  return { id: rows[0]!.id, email, name };
}

export async function newOrganization(owner: pg.Client, name = unique("Org")) {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ($1) RETURNING id",
    [name],
  );
  return { id: rows[0]!.id, name };
}

export async function addMember(
  owner: pg.Client,
  organizationId: string,
  userId: string,
  role: Role,
) {
  await owner.query(
    "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)",
    [organizationId, userId, role],
  );
}

export async function newProject(
  owner: pg.Client,
  organizationId: string,
  createdByUserId: string,
  name = unique("Project"),
) {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO projects (organization_id, name, created_by_user_id) VALUES ($1, $2, $3) RETURNING id",
    [organizationId, name, createdByUserId],
  );
  return { id: rows[0]!.id, name };
}

/** Two organizations, each with a member of every role and two projects, the way the leak suite will need them. */
export async function twoOrganizations(owner: pg.Client) {
  const build = async (label: string) => {
    const organization = await newOrganization(owner, `${label} ${unique("Org")}`);
    const members = {
      owner: await newUser(owner, `${label} owner`),
      admin: await newUser(owner, `${label} admin`),
      member: await newUser(owner, `${label} member`),
      viewer: await newUser(owner, `${label} viewer`),
    };
    for (const role of ["owner", "admin", "member", "viewer"] as const) {
      await addMember(owner, organization.id, members[role].id, role);
    }
    const first = await newProject(owner, organization.id, members.owner.id, `${label} first`);
    const second = await newProject(owner, organization.id, members.admin.id, `${label} second`);
    return { organization, members, projects: [first, second] as const };
  };
  return { a: await build("A"), b: await build("B") };
}

/** A `createDatabase` as the RUNTIME role on a clone, with its connections counted against the file's budget. */
export function openDatabase(
  clones: ReturnType<typeof trackClones>,
  clone: CloneDatabase,
  max = 4,
) {
  // The pool, plus one connection for the job sender (it opens only if a test enqueues).
  const give = clones.reserve(max + 1, `a database of ${max} connections and a sender`);
  const database = createDatabase({
    connectionString: clone.url.runtime,
    max,
    onError: () => undefined, // a test clone: an idle-connection error is not what this test is about
  });
  return {
    database,
    async close() {
      await database.close();
      give();
    },
  };
}
