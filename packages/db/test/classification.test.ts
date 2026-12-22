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
//   - every table of schema `public` and of a `tenant-tables` schema (`audit`) is declared tenant-owned or global, keyed
//     `schema.table`, with a reason; an undeclared one fails (audit foundation stop 2, decision D1);
//   - every other schema is declared, with a reason; an unknown one fails; an `infrastructure` schema covers its tables
//     as a whole and may not hold a tenant column, and a `tenant-tables` schema covers none;
//   - a tenant-owned table other than the root has organization_id NOT NULL with a foreign key to organizations;
//   - a foreign key between two tenant-owned tables (the root aside), in any schema, pairs organization_id with
//     organization_id. Its real instance is audit.audit_subjects -> audit.audit_logs; the failures are scratch tables. Every control below creates its scratch objects inside a transaction that is rolled back, on the one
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
  it("holds the fourteen declared tables and the three other schemas (so an empty read cannot pass)", () => {
    expect(
      real.tables
        .filter((table) => table.schema === "public" || table.schema === "audit")
        .map((table) => table.key),
    ).toEqual([
      "audit.audit_logs",
      "audit.audit_subjects",
      "public.auth_tokens",
      "public.demo_inbox",
      "public.demo_members",
      "public.demo_organizations",
      "public.invitations",
      "public.memberships",
      "public.organizations",
      "public.projects",
      "public.rate_limits",
      "public.sessions",
      "public.user_credentials",
      "public.users",
    ]);
    expect(real.schemas).toEqual(["audit", "drizzle", "pgboss"]);
    // The infrastructure schemas are read too (their tables are checked for tenant columns).
    expect(real.tables.some((table) => table.key === "pgboss.job")).toBe(true);
  });

  it("the four auth tables (ADR 0013) are global, and none of them has an organization_id", () => {
    for (const name of ["user_credentials", "sessions", "auth_tokens", "rate_limits"]) {
      expect(TABLE_DECLARATIONS[`public.${name}`]?.kind, name).toBe("global");
      expect(
        real.tables.find((table) => table.key === `public.${name}`)?.columns.has("organization_id"),
        name,
      ).toBe(false);
    }
  });

  it("the declarations and the catalog agree: no problem (the control for every failure below)", () => {
    expect(problems(real).join("\n")).toBe("");
  });

  it("the tenant root is organizations, scoped by its own id, and it has no organization_id", () => {
    expect(TABLE_DECLARATIONS["public.organizations"]).toMatchObject({
      kind: "tenant-owned",
      scopedBy: "id",
    });
    expect(
      real.tables
        .find((table) => table.key === "public.organizations")
        ?.columns.has("organization_id"),
    ).toBe(false);
    expect(TABLE_DECLARATIONS["public.users"]?.kind).toBe("global");
    expect(
      real.tables.find((table) => table.key === "public.users")?.columns.has("organization_id"),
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
        withTables({
          "public.scratch_ghost": { kind: "global", reason: "Declared and not there." },
        }),
      ),
    ).toEqual(["stale-table: public.scratch_ghost is declared and has no table"]);
  });

  it("a declaration without a reason fails, and so does a reason on two lines", () => {
    expect(
      problems(real, withTables({ "public.users": { kind: "global", reason: "   " } })),
    ).toEqual(["reason: table public.users needs a one-line reason"]);
    expect(
      problems(real, withTables({ "public.users": { kind: "global", reason: "one\ntwo" } })),
    ).toEqual(["reason: table public.users needs a one-line reason"]);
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
    expect(problems(catalog, withTables({ "public.scratch_events": scratchTenantOwned }))).toEqual(
      [],
    );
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
  const declared = withTables({ "public.scratch_notes": scratchTenantOwned });

  it("control: a tenant-owned table with the column, NOT NULL and the foreign key passes", async () => {
    const catalog = await catalogWith(
      "CREATE TABLE scratch_notes (id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES organizations(id))",
    );
    expect(problems(catalog, declared)).toEqual([]);
  });

  it("no organization_id column fails", async () => {
    const catalog = await catalogWith("CREATE TABLE scratch_notes (id uuid PRIMARY KEY)");
    expect(problems(catalog, declared)).toEqual([
      "tenant-column: public.scratch_notes is tenant-owned and has no organization_id column",
      "tenant-fk: public.scratch_notes.organization_id has no foreign key to public.organizations(id)",
    ]);
  });

  it("a nullable organization_id fails", async () => {
    const catalog = await catalogWith(
      "CREATE TABLE scratch_notes (id uuid PRIMARY KEY, organization_id uuid REFERENCES organizations(id))",
    );
    expect(problems(catalog, declared)).toEqual([
      "tenant-column: public.scratch_notes.organization_id is nullable and must be NOT NULL",
    ]);
  });

  it("an organization_id with no foreign key fails", async () => {
    const catalog = await catalogWith(
      "CREATE TABLE scratch_notes (id uuid PRIMARY KEY, organization_id uuid NOT NULL)",
    );
    expect(problems(catalog, declared)).toEqual([
      "tenant-fk: public.scratch_notes.organization_id has no foreign key to public.organizations(id)",
    ]);
  });

  it("an organization_id whose foreign key points at another table fails", async () => {
    const catalog = await catalogWith(
      "CREATE TABLE scratch_notes (id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES users(id))",
    );
    expect(problems(catalog, declared)).toEqual([
      "tenant-fk: public.scratch_notes.organization_id has no foreign key to public.organizations(id)",
    ]);
  });

  it("a global table is not asked for organization_id", async () => {
    const catalog = await catalogWith("CREATE TABLE scratch_plain (id uuid PRIMARY KEY)");
    expect(
      problems(
        catalog,
        withTables({ "public.scratch_plain": { kind: "global", reason: "A scratch table." } }),
      ),
    ).toEqual([]);
  });

  it("only organizations may be scoped by its own id", () => {
    const second: TableDeclaration = {
      kind: "tenant-owned",
      scopedBy: "id",
      reason: "Not a root.",
    };
    expect(problems(real, withTables({ "public.projects": second }))).toEqual([
      "root: exactly one table may be scoped by its own id, and it is public.organizations; found [public.organizations, public.projects]",
    ]);
    expect(problems(real, withTables({ "public.organizations": scratchTenantOwned }))).toEqual([
      "root: exactly one table may be scoped by its own id, and it is public.organizations; found []",
      "tenant-column: public.organizations is tenant-owned and has no organization_id column",
      "tenant-fk: public.organizations.organization_id has no foreign key to public.organizations(id)",
    ]);
  });
});

describe("a foreign key between two tenant-owned tables must pair organization_id", () => {
  const declared = withTables({ "public.scratch_tasks": scratchTenantOwned });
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
      "composite-fk: public.scratch_tasks.scratch_tasks_project_fk references tenant-owned public.projects(id) without pairing organization_id with organization_id",
    ]);
  });

  it("a composite key that crosses the pair fails: organization_id must meet organization_id, not id", async () => {
    const catalog = await catalogWith(
      child(
        "CONSTRAINT scratch_tasks_project_fk FOREIGN KEY (project_id, organization_id) REFERENCES projects (organization_id, id)",
      ),
    );
    expect(problems(catalog, declared)).toEqual([
      "composite-fk: public.scratch_tasks.scratch_tasks_project_fk references tenant-owned public.projects(organization_id, id) without pairing organization_id with organization_id",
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
    const projects = real.tables.find((table) => table.key === "public.projects");
    expect(projects?.foreignKeys.some((key) => key.referencedTable === "users")).toBe(true);
    expect(problems(real).join("\n")).toBe("");
  });
});

describe("the audit schema: its tables are declared one by one (decision D1, note N131 (c))", () => {
  const withSchemas = (extra: Record<string, SchemaDeclaration>) => ({
    ...SCHEMA_DECLARATIONS,
    ...extra,
  });
  const auditTables = ["audit.audit_logs", "audit.audit_subjects"];

  it("the audit schema is declared tenant-tables, and both audit tables are tenant-owned, scoped by organization_id", () => {
    expect(SCHEMA_DECLARATIONS["audit"]?.kind).toBe("tenant-tables");
    for (const key of auditTables) {
      expect(TABLE_DECLARATIONS[key], key).toMatchObject({
        kind: "tenant-owned",
        scopedBy: "organization_id",
      });
    }
  });

  it("control: an undeclared scratch table in audit fails, while one in pgboss (infrastructure) does not", async () => {
    const catalog = await catalogWith(
      "CREATE TABLE audit.scratch_undeclared (id uuid PRIMARY KEY); CREATE TABLE pgboss.scratch_plain (id int)",
    );
    expect(problems(catalog)).toEqual([
      "undeclared-table: audit.scratch_undeclared is not declared in classification.ts",
    ]);
  });

  it("the audit schema declared infrastructure as a whole fails: its table lines are refused, and without them its tenant columns are", () => {
    // The kind changed and the table lines kept: the lines sit in a schema that covers its tables, which is refused.
    expect(
      problems(
        real,
        TABLE_DECLARATIONS,
        withSchemas({ audit: { kind: "infrastructure", reason: "A mutation." } }),
      ),
    ).toEqual([
      "table-schema: audit.audit_logs is declared, and schema audit is infrastructure: only public and a tenant-tables schema hold declared tables",
      "table-schema: audit.audit_subjects is declared, and schema audit is infrastructure: only public and a tenant-tables schema hold declared tables",
      "infrastructure-tenant: audit.audit_logs is in infrastructure schema audit and has a foreign key to public.organizations: tenant data needs its own declaration",
      "infrastructure-tenant: audit.audit_subjects is in infrastructure schema audit and has a foreign key to public.organizations: tenant data needs its own declaration",
    ]);
    // The kind changed and the table lines removed too: the tables still carry tenant data, so it still fails.
    const withoutAudit = Object.fromEntries(
      Object.entries(TABLE_DECLARATIONS).filter(([key]) => !key.startsWith("audit.")),
    );
    expect(
      problems(
        real,
        withoutAudit,
        withSchemas({ audit: { kind: "infrastructure", reason: "A mutation." } }),
      ),
    ).toEqual([
      "infrastructure-tenant: audit.audit_logs is in infrastructure schema audit and has a foreign key to public.organizations: tenant data needs its own declaration",
      "infrastructure-tenant: audit.audit_subjects is in infrastructure schema audit and has a foreign key to public.organizations: tenant data needs its own declaration",
    ]);
  });

  it("an infrastructure schema holding a table with an organization_id fails, even with no foreign key", async () => {
    const catalog = await catalogWith("CREATE TABLE pgboss.scratch_tenant (organization_id uuid)");
    expect(problems(catalog)).toEqual([
      "infrastructure-tenant: pgboss.scratch_tenant is in infrastructure schema pgboss and has an organization_id column: tenant data needs its own declaration",
    ]);
  });

  it("an audit table's line removed is reported undeclared, and a key without its schema is refused", () => {
    const withoutSubjects = Object.fromEntries(
      Object.entries(TABLE_DECLARATIONS).filter(([key]) => key !== "audit.audit_subjects"),
    );
    expect(problems(real, withoutSubjects)).toEqual([
      "undeclared-table: audit.audit_subjects is not declared in classification.ts",
    ]);
    expect(problems(real, withTables({ users: { kind: "global", reason: "No schema." } }))).toEqual(
      ["table-key: users must be written schema.table"],
    );
  });

  it("the real cross-schema key audit_subjects -> audit_logs pairs organization_id, and the rule reads it", () => {
    const subjects = real.tables.find((table) => table.key === "audit.audit_subjects");
    const toLogs = subjects?.foreignKeys.filter(
      (key) => key.referencedSchema === "audit" && key.referencedTable === "audit_logs",
    );
    expect(toLogs?.map((key) => [key.columns, key.referencedColumns])).toEqual([
      [
        ["organization_id", "audit_log_id", "occurred_at"],
        ["organization_id", "id", "occurred_at"],
      ],
    ]);
    expect(problems(real).join("\n")).toBe("");
  });

  it("a key to audit.audit_logs that leaves out organization_id fails (control: the paired key passes)", async () => {
    const declared = withTables({ "audit.scratch_child": scratchTenantOwned });
    const child = (key: string) => `
      CREATE TABLE audit.scratch_child (
        organization_id uuid NOT NULL REFERENCES public.organizations (id),
        audit_log_id uuid NOT NULL, occurred_at timestamptz NOT NULL,
        ${key})`;
    const paired = await catalogWith(
      child(
        "FOREIGN KEY (organization_id, audit_log_id, occurred_at) REFERENCES audit.audit_logs (organization_id, id, occurred_at)",
      ),
    );
    expect(problems(paired, declared)).toEqual([]);
    const unpaired = await catalogWith(
      child(
        "CONSTRAINT scratch_child_event_fk FOREIGN KEY (audit_log_id, occurred_at) REFERENCES audit.audit_logs (id, occurred_at)",
      ),
    );
    expect(problems(unpaired, declared)).toEqual([
      "composite-fk: audit.scratch_child.scratch_child_event_fk references tenant-owned audit.audit_logs(id, occurred_at) without pairing organization_id with organization_id",
    ]);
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
        withTables({ "public.scratch_view": { kind: "global", reason: "A scratch view." } }),
      ),
    ).toEqual([]);
  });

  it("a view declared tenant-owned fails: it has no NOT NULL organization_id with a foreign key", async () => {
    const catalog = await catalogWith(
      "CREATE VIEW scratch_view AS SELECT id, organization_id FROM projects",
    );
    expect(problems(catalog, withTables({ "public.scratch_view": scratchTenantOwned }))).toEqual([
      "tenant-column: public.scratch_view.organization_id is nullable and must be NOT NULL",
      "tenant-fk: public.scratch_view.organization_id has no foreign key to public.organizations(id)",
    ]);
  });
});

describe("the controls leave nothing behind", () => {
  it("the clone is exactly as it was: every scratch object was rolled back", async () => {
    const after = await readClassificationCatalog(client);
    expect(after.tables.map((table) => table.key)).toEqual(real.tables.map((table) => table.key));
    expect(after.schemas).toEqual(real.schemas);
    expect(problems(after).join("\n")).toBe("");
  });
});
