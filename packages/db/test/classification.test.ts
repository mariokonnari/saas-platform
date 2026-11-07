import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  SCHEMA_DECLARATIONS,
  TABLE_DECLARATIONS,
  type SchemaDeclaration,
  type TableDeclaration,
} from "../src/schema/classification.js";
import {
  classificationProblems,
  readClassificationCatalog,
  type ClassificationCatalog,
} from "./support/classification.js";
import { trackClones } from "./support/harness.js";

// The table-classification test (ADR 0001 rule 6, data foundation sub-step 4). It reads the catalog of a clone of
// the template that the real `ops migrate` built, and compares it with src/schema/classification.ts:
//   - every table of schema `public` is declared tenant-owned or global, with a reason; an undeclared one fails;
//   - every other schema is declared infrastructure as a whole, with a reason; an unknown one fails;
//   - a tenant-owned table other than the root has organization_id NOT NULL with a foreign key to organizations;
//   - a foreign key between two tenant-owned tables (the root aside) pairs organization_id with organization_id.
// The last rule has no real instance yet (no table is a child of a tenant-owned table), so it is shown on scratch
// tables. Every control below creates its scratch objects inside a transaction that is rolled back, on the one
// clone, and the last test shows the clone is unchanged.

const template = inject("saasTemplate");
const clones = trackClones(template);

let client: pg.Client;
let real: ClassificationCatalog;

beforeAll(async () => {
  const clone = await clones.create();
  client = await clone.connect("admin");
  real = await readClassificationCatalog(client);
});

afterAll(async () => {
  await client?.end();
  await clones.finish();
}, 120_000);

/** The catalog as it would be if `ddl` had been run, without leaving anything behind. */
async function catalogWith(ddl: string): Promise<ClassificationCatalog> {
  await client.query("BEGIN");
  try {
    await client.query(ddl);
    return await readClassificationCatalog(client);
  } finally {
    await client.query("ROLLBACK");
  }
}

const problems = (
  catalog: ClassificationCatalog,
  tables: Readonly<Record<string, TableDeclaration>> = TABLE_DECLARATIONS,
  schemas: Readonly<Record<string, SchemaDeclaration>> = SCHEMA_DECLARATIONS,
) => classificationProblems(catalog, tables, schemas);

const scratchTenantOwned: TableDeclaration = {
  kind: "tenant-owned",
  scopedBy: "organization_id",
  reason: "A scratch table of a control.",
};
const withTables = (extra: Record<string, TableDeclaration>) => ({
  ...TABLE_DECLARATIONS,
  ...extra,
});

describe("the real database, as built by `ops migrate`", () => {
  it("holds the eight tables and the two other schemas (so an empty read cannot pass)", () => {
    expect(real.tables.map((table) => table.name)).toEqual([
      "auth_tokens",
      "memberships",
      "organizations",
      "projects",
      "rate_limits",
      "sessions",
      "user_credentials",
      "users",
    ]);
    expect(real.schemas).toEqual(["drizzle", "pgboss"]);
  });

  it("the four auth tables (ADR 0013) are global, and none of them has an organization_id", () => {
    for (const name of ["user_credentials", "sessions", "auth_tokens", "rate_limits"]) {
      expect(TABLE_DECLARATIONS[name]?.kind, name).toBe("global");
      expect(
        real.tables.find((table) => table.name === name)?.columns.has("organization_id"),
        name,
      ).toBe(false);
    }
  });

  it("the declarations and the catalog agree: no problem (the control for every failure below)", () => {
    expect(problems(real).join("\n")).toBe("");
  });

  it("the tenant root is organizations, scoped by its own id, and it has no organization_id", () => {
    expect(TABLE_DECLARATIONS["organizations"]).toMatchObject({
      kind: "tenant-owned",
      scopedBy: "id",
    });
    expect(
      real.tables.find((table) => table.name === "organizations")?.columns.has("organization_id"),
    ).toBe(false);
    expect(TABLE_DECLARATIONS["users"]?.kind).toBe("global");
    expect(
      real.tables.find((table) => table.name === "users")?.columns.has("organization_id"),
    ).toBe(false);
  });
});

describe("every table of public must be declared", () => {
  it("an undeclared table fails", async () => {
    const catalog = await catalogWith("CREATE TABLE scratch_undeclared (id uuid PRIMARY KEY)");
    expect(problems(catalog)).toEqual([
      "undeclared-table: public.scratch_undeclared is not declared in classification.ts",
    ]);
  });

  it("a declared table that does not exist fails (a stale declaration)", () => {
    expect(
      problems(
        real,
        withTables({ scratch_ghost: { kind: "global", reason: "Declared and not there." } }),
      ),
    ).toEqual(["stale-table: scratch_ghost is declared and has no table in public"]);
  });

  it("a declaration without a reason fails, and so does a reason on two lines", () => {
    expect(problems(real, withTables({ users: { kind: "global", reason: "   " } }))).toEqual([
      "reason: table users needs a one-line reason",
    ]);
    expect(problems(real, withTables({ users: { kind: "global", reason: "one\ntwo" } }))).toEqual([
      "reason: table users needs a one-line reason",
    ]);
  });

  it("a partitioned table is one table: the parent must be declared and its partitions are not asked about", async () => {
    const ddl = `
      CREATE TABLE scratch_events (id uuid NOT NULL, organization_id uuid NOT NULL REFERENCES organizations(id),
                                   at timestamptz NOT NULL) PARTITION BY RANGE (at);
      CREATE TABLE scratch_events_2026 PARTITION OF scratch_events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`;
    const catalog = await catalogWith(ddl);
    expect(problems(catalog)).toEqual([
      "undeclared-table: public.scratch_events is not declared in classification.ts",
    ]);
    expect(problems(catalog, withTables({ scratch_events: scratchTenantOwned }))).toEqual([]);
  });
});

describe("every other schema must be declared as a whole", () => {
  it("an unknown schema fails (a scratch schema is the control)", async () => {
    const catalog = await catalogWith("CREATE SCHEMA scratch_schema");
    expect(problems(catalog)).toEqual([
      "undeclared-schema: schema scratch_schema is not declared in classification.ts",
    ]);
  });

  it("a declared schema that does not exist fails (a stale declaration)", () => {
    expect(
      problems(real, TABLE_DECLARATIONS, {
        ...SCHEMA_DECLARATIONS,
        scratch_gone: { kind: "infrastructure", reason: "Declared and not there." },
      }),
    ).toEqual(["stale-schema: schema scratch_gone is declared and does not exist"]);
  });

  it("a declared schema covers every table in it, without a line for each", async () => {
    const catalog = await catalogWith("CREATE TABLE pgboss.scratch_job (id int)");
    expect(problems(catalog)).toEqual([]);
  });

  it("PostgreSQL's own schemas are not asked about (a temporary table lives in a pg_temp schema)", async () => {
    const catalog = await catalogWith("CREATE TEMP TABLE scratch_temp (id int)");
    expect(problems(catalog)).toEqual([]);
  });

  it("a schema declaration without a reason fails", () => {
    expect(
      problems(real, TABLE_DECLARATIONS, {
        ...SCHEMA_DECLARATIONS,
        pgboss: { kind: "infrastructure", reason: "" },
      }),
    ).toEqual(["reason: schema pgboss needs a one-line reason"]);
  });
});

describe("a tenant-owned table needs organization_id NOT NULL with a foreign key to organizations", () => {
  const declared = withTables({ scratch_notes: scratchTenantOwned });

  it("control: a tenant-owned table with the column, NOT NULL and the foreign key passes", async () => {
    const catalog = await catalogWith(
      "CREATE TABLE scratch_notes (id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES organizations(id))",
    );
    expect(problems(catalog, declared)).toEqual([]);
  });

  it("no organization_id column fails", async () => {
    const catalog = await catalogWith("CREATE TABLE scratch_notes (id uuid PRIMARY KEY)");
    expect(problems(catalog, declared)).toEqual([
      "tenant-column: scratch_notes is tenant-owned and has no organization_id column",
      "tenant-fk: scratch_notes.organization_id has no foreign key to organizations(id)",
    ]);
  });

  it("a nullable organization_id fails", async () => {
    const catalog = await catalogWith(
      "CREATE TABLE scratch_notes (id uuid PRIMARY KEY, organization_id uuid REFERENCES organizations(id))",
    );
    expect(problems(catalog, declared)).toEqual([
      "tenant-column: scratch_notes.organization_id is nullable and must be NOT NULL",
    ]);
  });

  it("an organization_id with no foreign key fails", async () => {
    const catalog = await catalogWith(
      "CREATE TABLE scratch_notes (id uuid PRIMARY KEY, organization_id uuid NOT NULL)",
    );
    expect(problems(catalog, declared)).toEqual([
      "tenant-fk: scratch_notes.organization_id has no foreign key to organizations(id)",
    ]);
  });

  it("an organization_id whose foreign key points at another table fails", async () => {
    const catalog = await catalogWith(
      "CREATE TABLE scratch_notes (id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES users(id))",
    );
    expect(problems(catalog, declared)).toEqual([
      "tenant-fk: scratch_notes.organization_id has no foreign key to organizations(id)",
    ]);
  });

  it("a global table is not asked for organization_id", async () => {
    const catalog = await catalogWith("CREATE TABLE scratch_plain (id uuid PRIMARY KEY)");
    expect(
      problems(
        catalog,
        withTables({ scratch_plain: { kind: "global", reason: "A scratch table." } }),
      ),
    ).toEqual([]);
  });

  it("only organizations may be scoped by its own id", () => {
    const second: TableDeclaration = {
      kind: "tenant-owned",
      scopedBy: "id",
      reason: "Not a root.",
    };
    expect(problems(real, withTables({ projects: second }))).toEqual([
      "root: exactly one table may be scoped by its own id, and it is organizations; found [organizations, projects]",
    ]);
    expect(problems(real, withTables({ organizations: scratchTenantOwned }))).toEqual([
      "root: exactly one table may be scoped by its own id, and it is organizations; found []",
      "tenant-column: organizations is tenant-owned and has no organization_id column",
      "tenant-fk: organizations.organization_id has no foreign key to organizations(id)",
    ]);
  });
});

describe("a foreign key between two tenant-owned tables must pair organization_id", () => {
  const declared = withTables({ scratch_tasks: scratchTenantOwned });
  const child = (key: string) => `
    CREATE TABLE scratch_tasks (
      id uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      project_id uuid NOT NULL,
      ${key})`;

  it("control: a composite key (organization_id, project_id) to projects (organization_id, id) passes", async () => {
    const catalog = await catalogWith(
      child("FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id)"),
    );
    expect(problems(catalog, declared)).toEqual([]);
  });

  it("a single-column key to projects(id) fails: the database would accept another organization's project", async () => {
    const catalog = await catalogWith(
      child(
        "CONSTRAINT scratch_tasks_project_fk FOREIGN KEY (project_id) REFERENCES projects (id)",
      ),
    );
    expect(problems(catalog, declared)).toEqual([
      "composite-fk: scratch_tasks.scratch_tasks_project_fk references tenant-owned projects(id) without pairing organization_id with organization_id",
    ]);
  });

  it("a composite key that crosses the pair fails: organization_id must meet organization_id, not id", async () => {
    const catalog = await catalogWith(
      child(
        "CONSTRAINT scratch_tasks_project_fk FOREIGN KEY (project_id, organization_id) REFERENCES projects (organization_id, id)",
      ),
    );
    expect(problems(catalog, declared)).toEqual([
      "composite-fk: scratch_tasks.scratch_tasks_project_fk references tenant-owned projects(organization_id, id) without pairing organization_id with organization_id",
    ]);
  });

  it("a key to the tenant root is the tenant link and is not asked to pair (memberships and projects pass for real)", () => {
    const keys = real.tables.flatMap((table) =>
      table.foreignKeys.filter((key) => key.referencedTable === "organizations"),
    );
    expect(keys.length).toBeGreaterThan(0);
    expect(problems(real).join("\n")).toBe("");
  });

  it("a key to a global table is not asked to pair (projects.created_by_user_id passes for real)", () => {
    const projects = real.tables.find((table) => table.name === "projects");
    expect(projects?.foreignKeys.some((key) => key.referencedTable === "users")).toBe(true);
    expect(problems(real).join("\n")).toBe("");
  });
});

describe("a view, a materialized view or a foreign table in public must be declared too", () => {
  const view = "CREATE VIEW scratch_view AS SELECT id, name FROM users";

  it("an undeclared view fails", async () => {
    const catalog = await catalogWith(view);
    expect(problems(catalog)).toEqual([
      "undeclared-table: public.scratch_view (a view) is not declared in classification.ts",
    ]);
  });

  it("an undeclared materialized view fails", async () => {
    const catalog = await catalogWith(
      "CREATE MATERIALIZED VIEW scratch_matview AS SELECT id FROM users",
    );
    expect(problems(catalog)).toEqual([
      "undeclared-table: public.scratch_matview (a materialized view) is not declared in classification.ts",
    ]);
  });

  it("an undeclared foreign table fails", async () => {
    const catalog = await catalogWith(`
      CREATE FOREIGN DATA WRAPPER scratch_wrapper;
      CREATE SERVER scratch_server FOREIGN DATA WRAPPER scratch_wrapper;
      CREATE FOREIGN TABLE scratch_foreign (id int) SERVER scratch_server`);
    expect(problems(catalog)).toEqual([
      "undeclared-table: public.scratch_foreign (a foreign table) is not declared in classification.ts",
    ]);
  });

  it("control: the same view declared global passes", async () => {
    const catalog = await catalogWith(view);
    expect(
      problems(
        catalog,
        withTables({ scratch_view: { kind: "global", reason: "A scratch view." } }),
      ),
    ).toEqual([]);
  });

  it("a view declared tenant-owned fails: it has no NOT NULL organization_id with a foreign key", async () => {
    const catalog = await catalogWith(
      "CREATE VIEW scratch_view AS SELECT id, organization_id FROM projects",
    );
    expect(problems(catalog, withTables({ scratch_view: scratchTenantOwned }))).toEqual([
      "tenant-column: scratch_view.organization_id is nullable and must be NOT NULL",
      "tenant-fk: scratch_view.organization_id has no foreign key to organizations(id)",
    ]);
  });
});

describe("the controls leave nothing behind", () => {
  it("the clone is exactly as it was: every scratch object was rolled back", async () => {
    const after = await readClassificationCatalog(client);
    expect(after.tables.map((table) => table.name)).toEqual(real.tables.map((table) => table.name));
    expect(after.schemas).toEqual(real.schemas);
    expect(problems(after).join("\n")).toBe("");
  });
});
