import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { ROLES } from "@saas/shared";
import { PERMISSION_DENIED, refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// The constraints and grants of the four tables (data foundation sub-step 3; notes N126 and N128), proven on a
// clone of the template built by the real `ops migrate`. Every refusal has the SQLSTATE the migration promises,
// and every refusal has a control: the same statement in a form the constraint allows, or the same statement as
// the table owner (the migration role), which shows the protection is the constraint or the grant and not
// something else. The cross-tenant leak suite (sub-step 6) builds on these; this file is the database half.
//
// Seeding is done as the migration role, which owns the tables. The tests of the grants run as the RUNTIME role.

const SLOW = { timeout: 300_000 };
const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";
const FOREIGN_KEY_VIOLATION = "23503";
const RESTRICT_VIOLATION = "23001";

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client; // the migration role: owns the tables
let runtime: pg.Client; // the runtime role: what the application runs as

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  runtime = await clone.connect("runtime");
}, SLOW.timeout);
afterAll(async () => {
  await runtime?.end();
  await owner?.end();
  await clones.finish();
}, 120_000);

const unique = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;
const email = () => `${unique("person")}@example.com`;

async function newUser(label = "A person"): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id",
    [email(), label],
  );
  return rows[0]!.id;
}
async function newOrganization(): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ($1) RETURNING id",
    [unique("Org")],
  );
  return rows[0]!.id;
}
async function newProject(organizationId: string, userId: string, name = unique("P")) {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO projects (organization_id, name, created_by_user_id) VALUES ($1, $2, $3) RETURNING id",
    [organizationId, name, userId],
  );
  return rows[0]!.id;
}

describe("users: identity is unique without regard to case, and clean", SLOW, () => {
  it("accepts a user and keeps the case as typed", async () => {
    const typed = `Mixed.Case.${randomUUID().slice(0, 8)}@Example.COM`;
    await owner.query("INSERT INTO users (email, name) VALUES ($1, 'Ann')", [typed]);
    const { rows } = await owner.query("SELECT email FROM users WHERE lower(email) = lower($1)", [
      typed,
    ]);
    expect(rows[0].email).toBe(typed);
  });

  it("refuses the same address in another case (23505, users_email_lower_unique); a different address is fine", async () => {
    const base = `Dup.${randomUUID().slice(0, 8)}@Example.com`;
    await owner.query("INSERT INTO users (email, name) VALUES ($1, 'First')", [base]);
    const failure = await refused(() =>
      owner.query("INSERT INTO users (email, name) VALUES ($1, 'Second')", [base.toUpperCase()]),
    );
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.message).toContain("users_email_lower_unique");
    await owner.query("INSERT INTO users (email, name) VALUES ($1, 'Third')", [email()]); // control
  });

  it("refuses an address with any whitespace or control character, or outside 3 to 254 characters (23514, users_email_check)", async () => {
    const good = email();
    // The first version of the constraint used btrim(), which strips only spaces: a trailing newline passed.
    for (const bad of [
      ` ${good}`,
      `${good} `,
      `${good}\n`,
      `${good}\t`,
      `\r\n${good}`,
      `${good}\u0007`, // a control character (the bell)
      good.replace("@", " @"),
      "a@",
      "",
      `${"a".repeat(243)}@example.com`,
    ]) {
      const failure = await refused(() =>
        owner.query("INSERT INTO users (email, name) VALUES ($1, 'X')", [bad]),
      );
      expect(failure.code, JSON.stringify(bad)).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("users_email_check");
    }
    // Controls: the boundaries themselves are accepted (3 and 254 characters).
    await owner.query("INSERT INTO users (email, name) VALUES ('a@b', 'Shortest')");
    await owner.query("INSERT INTO users (email, name) VALUES ($1, 'Longest')", [
      `${"a".repeat(242)}@example.com`,
    ]);
  });

  it("refuses a blank or oversized name (23514, users_name_check); 200 characters is accepted", async () => {
    for (const bad of ["", "   ", "\t", "\n", " \t\r\n ", "n".repeat(201)]) {
      const failure = await refused(() =>
        owner.query("INSERT INTO users (email, name) VALUES ($1, $2)", [email(), bad]),
      );
      expect(failure.code, JSON.stringify(bad)).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("users_name_check");
    }
    await owner.query("INSERT INTO users (email, name) VALUES ($1, $2)", [
      email(),
      "n".repeat(200),
    ]);
  });
});

describe("organizations: a name is not empty and not enormous, and is not unique", SLOW, () => {
  it("refuses a blank or oversized name (23514); the same name twice is fine (not an enumeration oracle)", async () => {
    for (const bad of ["", "  ", "\t", "\n", "n".repeat(201)]) {
      const failure = await refused(() =>
        owner.query("INSERT INTO organizations (name) VALUES ($1)", [bad]),
      );
      expect(failure.code, JSON.stringify(bad)).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("organizations_name_check");
    }
    const same = unique("Acme");
    await owner.query("INSERT INTO organizations (name) VALUES ($1)", [same]);
    await owner.query("INSERT INTO organizations (name) VALUES ($1)", [same]);
  });
});

describe("memberships: one row per person per organization, one of four roles", SLOW, () => {
  it("allows the same user in two organizations, and refuses a duplicate pair (23505)", async () => {
    const user = await newUser();
    const [a, b] = [await newOrganization(), await newOrganization()];
    const add = (org: string) =>
      owner.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')",
        [org, user],
      );
    await add(a);
    await add(b); // control: another organization is fine
    const failure = await refused(() => add(a));
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.message).toContain("memberships_organization_id_user_id_unique");
  });

  it("accepts each of the four roles of ROLES and refuses anything else (23514, memberships_role_check)", async () => {
    const org = await newOrganization();
    for (const role of ROLES) {
      const user = await newUser();
      await owner.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)",
        [org, user, role],
      );
    }
    for (const bad of ["superuser", "Owner", "ADMIN", "", " owner", "owner ", "guest"]) {
      const user = await newUser();
      const failure = await refused(() =>
        owner.query(
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)",
          [org, user, bad],
        ),
      );
      expect(failure.code, JSON.stringify(bad)).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("memberships_role_check");
    }
  });

  it("refuses a membership of an unknown user or organization (23503)", async () => {
    const org = await newOrganization();
    const user = await newUser();
    for (const [o, u] of [
      [org, randomUUID()],
      [randomUUID(), user],
    ] as const) {
      const failure = await refused(() =>
        owner.query(
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'viewer')",
          [o, u],
        ),
      );
      expect(failure.code).toBe(FOREIGN_KEY_VIOLATION);
    }
  });

  it("refuses to delete an organization or a user that still has a membership (23001, RESTRICT), even for the owner", async () => {
    const org = await newOrganization();
    const user = await newUser();
    await owner.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')",
      [org, user],
    );
    for (const [sql, id] of [
      ["DELETE FROM organizations WHERE id = $1", org],
      ["DELETE FROM users WHERE id = $1", user],
    ] as const) {
      const failure = await refused(() => owner.query(sql, [id]));
      // 23001, not 23503: PostgreSQL reports ON DELETE RESTRICT as restrict_violation (NO ACTION is 23503).
      expect(failure.code).toBe(RESTRICT_VIOLATION);
    }
    // Control: with the membership gone, the same deletes succeed.
    await owner.query("DELETE FROM memberships WHERE organization_id = $1", [org]);
    await owner.query("DELETE FROM organizations WHERE id = $1", [org]);
    await owner.query("DELETE FROM users WHERE id = $1", [user]);
  });
});

describe(
  "projects: per-organization names, and a parent a child can reference safely",
  SLOW,
  () => {
    it("allows one name in two organizations and refuses it twice in one (23505); names are case-sensitive", async () => {
      const user = await newUser();
      const [a, b] = [await newOrganization(), await newOrganization()];
      const name = unique("Apollo");
      await newProject(a, user, name);
      await newProject(b, user, name); // control: a global unique would refuse this
      const failure = await refused(() => newProject(a, user, name));
      expect(failure.code).toBe(UNIQUE_VIOLATION);
      expect(failure.message).toContain("projects_organization_id_name_unique");
      await newProject(a, user, name.toUpperCase()); // case-sensitive by decision (note N120)
    });

    it("refuses a blank or oversized name (23514, projects_name_check)", async () => {
      const [org, user] = [await newOrganization(), await newUser()];
      for (const bad of ["", "   ", "\t", "\n", "n".repeat(201)]) {
        const failure = await refused(() => newProject(org, user, bad));
        expect(failure.code, JSON.stringify(bad)).toBe(CHECK_VIOLATION);
        expect(failure.message).toContain("projects_name_check");
      }
    });

    it("refuses an unknown organization or creator (23503)", async () => {
      const [org, user] = [await newOrganization(), await newUser()];
      expect((await refused(() => newProject(randomUUID(), user))).code).toBe(
        FOREIGN_KEY_VIOLATION,
      );
      expect((await refused(() => newProject(org, randomUUID()))).code).toBe(FOREIGN_KEY_VIOLATION);
    });

    it("exposes UNIQUE (organization_id, id) so a child can use a composite foreign key (ADR 0001 rule 5)", async () => {
      const { rows } = await owner.query<{ def: string }>(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'projects_organization_id_id_unique'",
      );
      expect(rows.map((r) => r.def)).toEqual(["UNIQUE (organization_id, id)"]);
    });

    it("a child with a composite foreign key cannot point at another organization's project (23503); a single-column key can (the control)", async () => {
      // No table of this step is a child of a project, so the mechanism is shown on scratch children of the REAL
      // parent, made by the owner in this clone only (as the spike did, note N57).
      await owner.query(`CREATE TABLE scratch_child_composite (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL,
      project_id uuid NOT NULL,
      CONSTRAINT scratch_composite_fk FOREIGN KEY (organization_id, project_id)
        REFERENCES projects (organization_id, id))`);
      await owner.query(`CREATE TABLE scratch_child_single (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL,
      project_id uuid NOT NULL REFERENCES projects (id))`);
      const user = await newUser();
      const [a, b] = [await newOrganization(), await newOrganization()];
      const projectOfB = await newProject(b, user);
      const projectOfA = await newProject(a, user);

      const insert = (table: string, org: string, project: string) =>
        owner.query(`INSERT INTO ${table} (organization_id, project_id) VALUES ($1, $2)`, [
          org,
          project,
        ]);

      await insert("scratch_child_composite", a, projectOfA); // same organization: accepted
      const failure = await refused(() => insert("scratch_child_composite", a, projectOfB));
      expect(failure.code).toBe(FOREIGN_KEY_VIOLATION);
      expect(failure.message).toContain("scratch_composite_fk");
      // The same cross-tenant row is accepted by a plain foreign key: the composite key is what refuses it.
      await insert("scratch_child_single", a, projectOfB);
      // And on UPDATE: moving an accepted child to the other organization's project is refused too.
      const failureOnUpdate = await refused(() =>
        owner.query(
          "UPDATE scratch_child_composite SET project_id = $1 WHERE organization_id = $2",
          [projectOfB, a],
        ),
      );
      expect(failureOnUpdate.code).toBe(FOREIGN_KEY_VIOLATION);
    });
  },
);

describe("grants: what the runtime role may and may not do (migration 0002)", SLOW, () => {
  const denied = async (run: () => PromiseLike<unknown>) =>
    expect((await refused(run)).code).toBe(PERMISSION_DENIED);

  it("users: SELECT and INSERT, and since migration 0009 UPDATE of name and updated_at only (the address cannot be rewritten, no row removed)", async () => {
    const id = unique("rt");
    const address = `${id}@example.com`;
    await runtime.query("INSERT INTO users (email, name) VALUES ($1, 'Runtime')", [address]);
    const { rows } = await runtime.query("SELECT id, email FROM users WHERE email = $1", [address]);
    expect(rows).toHaveLength(1);
    await denied(() =>
      runtime.query("UPDATE users SET email = 'hijack@example.com' WHERE email = $1", [address]),
    );
    await denied(() => runtime.query("DELETE FROM users WHERE email = $1", [address]));
    // Control: the owner can; so the refusal is the grant.
    await owner.query("UPDATE users SET email = $2 WHERE email = $1", [
      address,
      `owner-${address}`,
    ]);
    // Migration 0009 (orgs-and-invites stop 4b, N357): the name can change, for the adoption of an unverified account.
    const renamed = await runtime.query("UPDATE users SET name = 'Adopted' WHERE email = $1", [
      `owner-${address}`,
    ]);
    expect(renamed.rowCount).toBe(1);
  });

  // Orgs-and-invites stop 3 (migration 0008): the deferred writes, in the commit of the code that uses them. Until then these
  // two tables were read only for the runtime role, and this test pinned that; it now pins what 0008 allows and what it still
  // refuses, each with the owner as the control (so a refusal is the grant and nothing else).
  it("organizations: INSERT, and UPDATE of name and updated_at only; no DELETE, never the id or created_at changed (migration 0008)", async () => {
    const { rows } = await runtime.query<{ id: string }>(
      "INSERT INTO organizations (name) VALUES ($1) RETURNING id",
      [unique("Rt org")],
    );
    const id = rows[0]!.id;
    const renamed = await runtime.query(
      "UPDATE organizations SET name = $2, updated_at = now() WHERE id = $1",
      [id, unique("Renamed")],
    );
    expect(renamed.rowCount).toBe(1);
    await denied(() =>
      runtime.query("UPDATE organizations SET id = gen_random_uuid() WHERE id = $1", [id]),
    );
    await denied(() =>
      runtime.query("UPDATE organizations SET created_at = now() WHERE id = $1", [id]),
    );
    await denied(() => runtime.query("DELETE FROM organizations WHERE id = $1", [id]));
    // Control: the owner can delete it, so the refusal above is the grant.
    expect((await owner.query("DELETE FROM organizations WHERE id = $1", [id])).rowCount).toBe(1);
  });

  it("memberships: INSERT, UPDATE of the role only, and DELETE; never the joined date, the organization or the person changed (migration 0008)", async () => {
    const [org, other, user] = [await newOrganization(), await newOrganization(), await newUser()];
    await runtime.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')",
      [org, user],
    );
    const changed = await runtime.query(
      "UPDATE memberships SET role = 'admin' WHERE organization_id = $1 AND user_id = $2",
      [org, user],
    );
    expect(changed.rowCount).toBe(1);
    await denied(() =>
      runtime.query(
        "UPDATE memberships SET organization_id = $3 WHERE organization_id = $1 AND user_id = $2",
        [org, user, other],
      ),
    );
    await denied(() =>
      runtime.query(
        "UPDATE memberships SET user_id = gen_random_uuid() WHERE organization_id = $1 AND user_id = $2",
        [org, user],
      ),
    );
    await denied(() =>
      runtime.query(
        "UPDATE memberships SET created_at = now() WHERE organization_id = $1 AND user_id = $2",
        [org, user],
      ),
    );
    // Nothing above changed the row: still in org, still the same person, still admin.
    const { rows } = await owner.query(
      "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
      [org, user],
    );
    expect(rows).toEqual([{ role: "admin" }]);
    const removed = await runtime.query(
      "DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2",
      [org, user],
    );
    expect(removed.rowCount).toBe(1);
  });

  it("projects: create, read, rename and delete are allowed", async () => {
    const [org, user] = [await newOrganization(), await newUser()];
    const name = unique("Rt");
    const { rows } = await runtime.query<{ id: string }>(
      "INSERT INTO projects (organization_id, name, created_by_user_id) VALUES ($1, $2, $3) RETURNING id",
      [org, name, user],
    );
    const id = rows[0]!.id;
    expect((await runtime.query("SELECT 1 FROM projects WHERE id = $1", [id])).rowCount).toBe(1);
    const renamed = await runtime.query(
      "UPDATE projects SET name = $1, updated_at = now() WHERE organization_id = $2 AND id = $3",
      [unique("Renamed"), org, id],
    );
    expect(renamed.rowCount).toBe(1);
    expect(
      (
        await runtime.query("DELETE FROM projects WHERE organization_id = $1 AND id = $2", [
          org,
          id,
        ])
      ).rowCount,
    ).toBe(1);
  });

  it("projects: the columns that must never change are refused (42501), alone or beside a rename, and the row is unchanged", async () => {
    const [orgA, orgB, creator, other] = [
      await newOrganization(),
      await newOrganization(),
      await newUser(),
      await newUser(),
    ];
    const id = await newProject(orgA, creator, unique("Immutable"));
    const before = await owner.query("SELECT * FROM projects WHERE id = $1", [id]);

    const attempts: [string, unknown[]][] = [
      ["UPDATE projects SET organization_id = $1 WHERE id = $2", [orgB, id]],
      ["UPDATE projects SET created_by_user_id = $1 WHERE id = $2", [other, id]],
      ["UPDATE projects SET id = gen_random_uuid() WHERE id = $1", [id]],
      ["UPDATE projects SET created_at = now() WHERE id = $1", [id]],
      ["UPDATE projects SET name = 'Moved', organization_id = $1 WHERE id = $2", [orgB, id]],
    ];
    for (const [sql, params] of attempts) {
      expect((await refused(() => runtime.query(sql, params))).code, sql).toBe(PERMISSION_DENIED);
    }
    const after = await owner.query("SELECT * FROM projects WHERE id = $1", [id]);
    expect(after.rows).toEqual(before.rows); // nothing changed, not even the name

    // Control: the owner (the migration role) CAN move a project, so it is the column grant that refuses.
    await owner.query("UPDATE projects SET organization_id = $1 WHERE id = $2", [orgB, id]);
    expect(
      (await owner.query("SELECT organization_id FROM projects WHERE id = $1", [id])).rows[0]
        .organization_id,
    ).toBe(orgB);
  });

  it("no table of the four can be truncated by the runtime role (42501)", async () => {
    for (const table of ["users", "organizations", "memberships", "projects"]) {
      await denied(() => runtime.query(`TRUNCATE ${table}`));
    }
  });

  it("the erasure role reaches none of them (it cannot even see the public schema yet)", async () => {
    const erasure = await clone.connect("erasure");
    try {
      for (const table of ["users", "organizations", "memberships", "projects"]) {
        await denied(() => erasure.query(`SELECT 1 FROM public.${table}`));
      }
    } finally {
      await erasure.end();
    }
  });
});
