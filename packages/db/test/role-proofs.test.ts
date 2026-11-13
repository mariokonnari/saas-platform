import pg from "pg";
import { getRollbackPlans, PgBoss } from "pg-boss";
import { afterAll, describe, expect, inject, it } from "vitest";
import { ROLE_NAMES } from "../src/roles/names.js";
import { PERMISSION_DENIED, refused } from "./support/failure.js";
import {
  compareGrants,
  describeDiff,
  isClean,
  readManifest,
  snapshotGrants,
} from "./support/grants.js";
import { trackClones, type CloneDatabase, type Role } from "./support/harness.js";
import { realJournalLength } from "./support/kit.js";
import { roleUrlsFor, runOps } from "./support/ops-cli.js";
import { createRuntimeBoss } from "./support/runtime-boss.js";

// The proofs of the three real roles (step c2, sub-step 3; ADR 0007 and ADR 0008 rules 6 and 7), on clones of
// the migrated template, with the roles `ops bootstrap` made and the grants `ops migrate` set:
//   1. the runtime role cannot change the schema in any way (42501), and the migration role can: the control;
//   2. the erasure role reaches nothing, and the runtime role reading pgboss.job is the control;
//   3. assumption 3: pg-boss lives outside the Drizzle history, and nothing is granted by default;
//   4. assumption 17: the upgrade path, runtime path refused while the schema is older, `ops migrate` upgrades
//      it, and the grants are exactly the manifest's again;
//   5. assumption 24: a clone of the migrated template works with these roles.
// Every refusal has a control that shows the same kind of statement succeeding where it should.

const SLOW = { timeout: 300_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
afterAll(() => clones.finish(), 120_000);

async function as<T>(
  clone: CloneDatabase,
  role: Role,
  run: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const client = await clone.connect(role);
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** A clone with one application table, made by the migration role, which grants the runtime role data access. */
async function cloneWithTable(): Promise<CloneDatabase> {
  const clone = await clones.create();
  await as(clone, "migration", async (owner) => {
    await owner.query("CREATE TABLE owned_table (id int PRIMARY KEY, note text NOT NULL)");
    await owner.query("INSERT INTO owned_table VALUES (1, 'one')");
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON owned_table TO ${ROLE_NAMES.runtime}`,
    );
  });
  return clone;
}

describe("1. the runtime role cannot change the schema; the migration role can", SLOW, () => {
  // Each statement is refused for a different reason (no CREATE on public or on the database, not the owner,
  // no CREATEROLE or CREATEDB, no right to switch role) and every one of them is PostgreSQL's 42501.
  const REFUSED = [
    "CREATE TABLE refused_table (id int)",
    "CREATE SCHEMA refused_schema",
    "CREATE TEMP TABLE refused_temp (id int)",
    "CREATE FUNCTION refused_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    "CREATE INDEX refused_index ON owned_table (note)",
    "ALTER TABLE owned_table ADD COLUMN refused int",
    "ALTER TABLE owned_table DISABLE TRIGGER ALL",
    "ALTER TABLE pgboss.job ADD COLUMN refused int",
    "DROP TABLE owned_table",
    "DROP TABLE pgboss.job",
    "DROP SCHEMA pgboss",
    "TRUNCATE owned_table",
    "TRUNCATE pgboss.job",
    "CREATE ROLE refused_role",
    "CREATE DATABASE refused_database",
    `SET ROLE ${ROLE_NAMES.migration}`,
    `SET SESSION AUTHORIZATION ${ROLE_NAMES.migration}`,
  ];

  it(`refuses each of ${REFUSED.length} statements with 42501, and nothing is changed afterwards`, async () => {
    const clone = await cloneWithTable();
    for (const statement of REFUSED) {
      const failure = await as(clone, "runtime", (c) => refused(() => c.query(statement)));
      expect(failure.code, `${statement}: ${failure.message}`).toBe(PERMISSION_DENIED);
    }
    // Nothing changed: the same objects, the same columns, the same row, and nothing new exists.
    await as(clone, "admin", async (admin) => {
      const exists = (query: string) =>
        admin.query(query).then((r) => r.rows[0].present as boolean);
      expect(
        await exists("SELECT to_regclass('public.refused_table') IS NOT NULL AS present"),
      ).toBe(false);
      expect(await exists("SELECT to_regclass('public.refused_temp') IS NOT NULL AS present")).toBe(
        false,
      );
      expect(await exists("SELECT to_regnamespace('refused_schema') IS NOT NULL AS present")).toBe(
        false,
      );
      expect(await exists("SELECT to_regnamespace('pgboss') IS NOT NULL AS present")).toBe(true);
      expect(await exists("SELECT to_regclass('pgboss.job') IS NOT NULL AS present")).toBe(true);
      expect(
        await exists(
          "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'refused_role') AS present",
        ),
      ).toBe(false);
      expect(
        await exists(
          "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'refused_database') AS present",
        ),
      ).toBe(false);
      const columns = await admin.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'owned_table' ORDER BY ordinal_position",
      );
      expect(columns.rows.map((r) => r.column_name)).toEqual(["id", "note"]);
      const rows = await admin.query("SELECT id, note FROM owned_table");
      expect(rows.rows).toEqual([{ id: 1, note: "one" }]);
    });
  });

  it("CONTROL: the migration role makes the same kinds of change, so each refusal above is a real answer", async () => {
    const clone = await cloneWithTable();
    await as(clone, "migration", async (owner) => {
      await owner.query("CREATE TABLE allowed_table (id int)");
      await owner.query("CREATE SCHEMA allowed_schema");
      await owner.query("CREATE FUNCTION allowed_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'");
      await owner.query("CREATE INDEX allowed_index ON owned_table (note)");
      await owner.query("ALTER TABLE owned_table ADD COLUMN extra int");
      await owner.query("ALTER TABLE owned_table DISABLE TRIGGER ALL");
      await owner.query("ALTER TABLE pgboss.job ADD COLUMN extra int");
      await owner.query("TRUNCATE owned_table");
      await owner.query("DROP TABLE owned_table");
      await owner.query("DROP TABLE allowed_table");
      await owner.query("DROP SCHEMA allowed_schema");
      await owner.query("DROP SCHEMA pgboss CASCADE");
    });
    // The migration role is not an administrator all the same: it cannot create roles or databases.
    for (const statement of ["CREATE ROLE refused_role", "CREATE DATABASE refused_database"]) {
      const failure = await as(clone, "migration", (c) => refused(() => c.query(statement)));
      expect(failure.code, statement).toBe(PERMISSION_DENIED);
    }
  });

  it("what the runtime role may do is exactly data access: DML on a granted table and reading pgboss.job", async () => {
    const clone = await cloneWithTable();
    await as(clone, "runtime", async (c) => {
      expect((await c.query("SELECT current_user AS u")).rows[0].u).toBe(ROLE_NAMES.runtime);
      await c.query("INSERT INTO owned_table VALUES (2, 'two')");
      await c.query("UPDATE owned_table SET note = 'changed' WHERE id = 2");
      expect((await c.query("SELECT note FROM owned_table WHERE id = 2")).rows[0].note).toBe(
        "changed",
      );
      await c.query("DELETE FROM owned_table WHERE id = 2");
      expect((await c.query("SELECT count(*)::int AS n FROM pgboss.job")).rows[0].n).toBe(0);
      // The bookkeeping of the migrations is not the runtime role's business.
      const failure = await refused(() => c.query("SELECT 1 FROM drizzle.__drizzle_migrations"));
      expect(failure.code).toBe(PERMISSION_DENIED);
    });
  });

  it("a GRANT by the runtime role gives nobody anything (PostgreSQL only warns), and it cannot grant itself more", async () => {
    const clone = await cloneWithTable();
    const notices: string[] = [];
    await as(clone, "runtime", async (c) => {
      c.on("notice", (notice) => notices.push(notice.message ?? ""));
      await c.query(`GRANT ALL ON owned_table TO ${ROLE_NAMES.erasure}`);
      await c.query(`GRANT TRUNCATE ON pgboss.job TO ${ROLE_NAMES.runtime}`);
    });
    expect(notices.join(" ")).toContain("no privileges were granted");
    const diff = compareGrants(readManifest(), await as(clone, "admin", snapshotGrants));
    // The only difference from the manifest is the table this test made: no grant changed anywhere else.
    expect(diff.differs).toEqual([]);
    expect(diff.notInDatabase).toEqual([]);
    expect(diff.notInManifest).toEqual([
      `table public.owned_table owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT,UPDATE`,
    ]);
  });
});

// Since audit foundation stop 2 (migration 0005, ADR 0010) the erasure role holds exactly USAGE on schema audit and
// SELECT and DELETE on audit.audit_subjects, its one table. Everything else is still attempted here and refused.
const ERASURE_TABLE = "audit.audit_subjects";

describe("2. the erasure role reaches audit.audit_subjects and nothing else", SLOW, () => {
  it("connects, reads its one table, and is refused on every other table, partition, sequence and function outside the system schemas, and on every kind of change", async () => {
    const clone = await cloneWithTable();
    const objects = await as(clone, "admin", async (admin) => {
      const relations = await admin.query<{ name: string; kind: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relkind AS kind
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'
            AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')`,
      );
      const functions = await admin.query<{ name: string }>(
        `SELECT p.oid::regprocedure::text AS name
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')`,
      );
      return { relations: relations.rows, functions: functions.rows.map((row) => row.name) };
    });
    expect(objects.relations.length).toBeGreaterThan(15); // the loop below saw the whole schema

    expect(objects.relations.map((relation) => relation.name)).toContain(ERASURE_TABLE);
    expect(objects.relations.map((relation) => relation.name)).toContain(
      "audit.audit_subjects_default",
    );

    await as(clone, "erasure", async (erasure) => {
      expect((await erasure.query("SELECT current_user AS u")).rows[0].u).toBe(ROLE_NAMES.erasure); // it can connect
      // Its one table, through the parent (a partition is refused below: privileges are checked on what is named).
      expect(
        (await erasure.query(`SELECT count(*)::int AS n FROM ${ERASURE_TABLE}`)).rows[0].n,
      ).toBe(0);
      for (const { name, kind } of objects.relations) {
        if (name === ERASURE_TABLE) continue;
        const action =
          kind === "S" ? `SELECT last_value FROM ${name}` : `SELECT 1 FROM ${name} LIMIT 1`;
        const failure = await refused(() => erasure.query(action));
        expect(failure.code, `${action}: ${failure.message}`).toBe(PERMISSION_DENIED);
      }
      for (const statement of [
        // Qualified with the schema: without USAGE on `public` an unqualified name is simply not found (42P01).
        "INSERT INTO public.owned_table VALUES (3, 'three')",
        "UPDATE public.owned_table SET note = 'x'",
        "DELETE FROM public.owned_table",
        "TRUNCATE public.owned_table",
        "CREATE TABLE public.refused_table (id int)",
        "CREATE TEMP TABLE refused_temp (id int)",
        "CREATE SCHEMA refused_schema",
      ]) {
        const failure = await refused(() => erasure.query(statement));
        expect(failure.code, statement).toBe(PERMISSION_DENIED);
      }
      // PostgreSQL gives PUBLIC the right to run a new function, but without USAGE on its schema nobody can call it;
      // in schema audit, where the role has USAGE, migration 0005 revoked EXECUTE on the trigger functions from PUBLIC.
      for (const fn of objects.functions) {
        const open = fn.indexOf("(");
        const args = fn.slice(open + 1, -1);
        const nulls =
          args === ""
            ? ""
            : args
                .split(",")
                .map(() => "NULL")
                .join(", ");
        const failure = await refused(() => erasure.query(`SELECT ${fn.slice(0, open)}(${nulls})`));
        expect(failure.code, fn).toBe(PERMISSION_DENIED);
      }
    });

    // The same facts from the catalog: exactly its one table's SELECT and DELETE, and USAGE on that table's schema.
    const held = await as(
      clone,
      "admin",
      async (admin) =>
        (
          await admin.query(
            `SELECT
             ARRAY(SELECT format('%I.%I', n.nspname, c.relname) || ' ' || p
                     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
                          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
                    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'
                      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                      AND has_table_privilege($1, c.oid, p) ORDER BY 1) AS table_privileges,
             ARRAY(SELECT n.nspname || ' ' || p FROM pg_namespace n, unnest(ARRAY['USAGE','CREATE']) p
                    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'
                      AND has_schema_privilege($1, n.oid, p) ORDER BY 1) AS schema_privileges,
             has_database_privilege($1, current_database(), 'CONNECT') AS can_connect,
             has_database_privilege($1, current_database(), 'CREATE') AS can_create,
             has_database_privilege($1, current_database(), 'TEMP') AS can_temp`,
            [ROLE_NAMES.erasure],
          )
        ).rows[0],
    );
    expect(held).toEqual({
      table_privileges: [`${ERASURE_TABLE} DELETE`, `${ERASURE_TABLE} SELECT`],
      schema_privileges: ["audit USAGE"],
      can_connect: true,
      can_create: false,
      can_temp: false,
    });
  });

  it("CONTROL: the runtime role reads pgboss.job, and the erasure role reads a table once it has what a table needs: USAGE on its schema and SELECT", async () => {
    const clone = await cloneWithTable();
    expect(
      await as(
        clone,
        "runtime",
        async (c) => (await c.query("SELECT count(*)::int AS n FROM pgboss.job")).rows[0].n,
      ),
    ).toBe(0);
    // The erasure role's refusals are the missing grants and nothing else: give it both and it reads the table.
    const before = await as(clone, "erasure", (c) =>
      refused(() => c.query("SELECT 1 FROM public.owned_table")),
    );
    expect(before.code).toBe(PERMISSION_DENIED);
    expect(before.message).toContain("permission denied for schema public");
    await as(clone, "admin", (admin) =>
      admin.query(`GRANT USAGE ON SCHEMA public TO ${ROLE_NAMES.erasure}`),
    );
    const tableOnly = await as(clone, "erasure", (c) =>
      refused(() => c.query("SELECT 1 FROM public.owned_table")),
    );
    expect(tableOnly.message).toContain("permission denied for table owned_table"); // the schema is open, the table is not
    await as(clone, "migration", (owner) =>
      owner.query(`GRANT SELECT ON owned_table TO ${ROLE_NAMES.erasure}`),
    );
    expect(
      await as(
        clone,
        "erasure",
        async (c) => (await c.query("SELECT note FROM public.owned_table")).rows,
      ),
    ).toEqual([{ note: "one" }]);
    // It still cannot write the table, and still cannot see pgboss.
    const write = await as(clone, "erasure", (c) =>
      refused(() => c.query("DELETE FROM public.owned_table")),
    );
    expect(write.code).toBe(PERMISSION_DENIED);
    const jobs = await as(clone, "erasure", (c) =>
      refused(() => c.query("SELECT 1 FROM pgboss.job")),
    );
    expect(jobs.message).toContain("permission denied for schema pgboss");
  });
});

describe(
  "3. assumption 3, with the real roles: pg-boss's schema is separate, and nothing is granted by default",
  SLOW,
  () => {
    it("the pg-boss schema is outside the Drizzle history, owned by the migration role, and the runtime role has USAGE and data access on it, not CREATE", async () => {
      const clone = await clones.create();
      await as(clone, "admin", async (admin) => {
        const history = await admin.query(
          "SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations",
        );
        expect(history.rows[0].n).toBe(realJournalLength()); // the journal only: pg-boss's tables are not in the history
        const schema = await admin.query(
          `SELECT pg_get_userbyid(nspowner) AS owner,
                has_schema_privilege($1, 'pgboss', 'USAGE') AS runtime_usage,
                has_schema_privilege($1, 'pgboss', 'CREATE') AS runtime_create,
                has_schema_privilege($2, 'pgboss', 'USAGE') AS erasure_usage
           FROM pg_namespace WHERE nspname = 'pgboss'`,
          [ROLE_NAMES.runtime, ROLE_NAMES.erasure],
        );
        expect(schema.rows[0]).toEqual({
          owner: ROLE_NAMES.migration,
          runtime_usage: true,
          runtime_create: false,
          erasure_usage: false,
        });
      });
    });

    it("no default privileges exist, so a table created later has no access for the runtime role until the migration grants it", async () => {
      const clone = await clones.create();
      expect(
        await as(
          clone,
          "admin",
          async (admin) =>
            (await admin.query("SELECT count(*)::int AS n FROM pg_default_acl")).rows[0].n,
        ),
      ).toBe(0);
      await as(clone, "migration", (owner) =>
        owner.query("CREATE TABLE later_table (id int PRIMARY KEY)"),
      );
      const failure = await as(clone, "runtime", (c) =>
        refused(() => c.query("SELECT 1 FROM later_table")),
      );
      expect(failure.code).toBe(PERMISSION_DENIED);
      // Control: the explicit grant of a migration is what gives access.
      await as(clone, "migration", (owner) =>
        owner.query(`GRANT SELECT ON later_table TO ${ROLE_NAMES.runtime}`),
      );
      expect(
        await as(
          clone,
          "runtime",
          async (c) => (await c.query("SELECT count(*)::int AS n FROM later_table")).rows[0].n,
        ),
      ).toBe(0);
    });
  },
);

describe("4. assumption 17, with the real roles: the upgrade path", SLOW, () => {
  it("a runtime-path instance refuses an older schema, `ops migrate` upgrades it, and the grants are exactly the manifest's again", async () => {
    const clone = await clones.create();
    const current = await as(clone, "migration", async (owner) => {
      const { version } = (await owner.query("SELECT version FROM pgboss.version")).rows[0];
      // Take the schema one version back with pg-boss's own rollback plan, as the owner (the migration role).
      await owner.query(getRollbackPlans("pgboss", Number(version)));
      expect(
        Number((await owner.query("SELECT version FROM pgboss.version")).rows[0].version),
      ).toBe(Number(version) - 1);
      return Number(version);
    });

    // The runtime path (migrate: false) refuses to start on the older schema and changes nothing.
    const boss = createRuntimeBoss({
      connectionString: clone.url.runtime,
      max: 2,
      onError: () => undefined,
    });
    const failure = await refused(() => boss.start()).finally(() =>
      boss.stop({ graceful: false, close: true }).catch(() => undefined),
    );
    expect(failure.message).toBe("pg-boss database requires migrations");
    expect(
      Number(
        await as(
          clone,
          "runtime",
          async (c) => (await c.query("SELECT version FROM pgboss.version")).rows[0].version,
        ),
      ),
    ).toBe(current - 1);

    // The real command, the real migration role: it upgrades.
    const result = await runOps(["migrate"], { MIGRATION_DATABASE_URL: clone.url.migration });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`upgraded from version ${current - 1} to ${current}`);

    // And now the runtime path starts, and every grant is the manifest's.
    const again = createRuntimeBoss({
      connectionString: clone.url.runtime,
      max: 2,
      onError: () => undefined,
    });
    try {
      await again.start();
      expect(await again.schemaVersion()).toBe(current);
    } finally {
      await again.stop({ graceful: false, close: true });
    }
    const diff = compareGrants(readManifest(), await as(clone, "admin", snapshotGrants));
    expect(
      isClean(diff),
      `after the upgrade the grants differ from the manifest:\n${describeDiff(diff)}`,
    ).toBe(true);
  });

  it("left on pg-boss's own defaults (migrating on), the runtime role still cannot upgrade an older schema (42501) and nothing changes: a second guard behind `migrate: false`", async () => {
    const clone = await clones.create();
    const before = await as(clone, "migration", async (owner) => {
      const { version } = (await owner.query("SELECT version FROM pgboss.version")).rows[0];
      // One version back with pg-boss's own rollback plan, so the upgrade control below is a real upgrade.
      await owner.query(getRollbackPlans("pgboss", Number(version)));
      return Number((await owner.query("SELECT version FROM pgboss.version")).rows[0].version);
    });
    const give = clones.reserve(10, "a pg-boss instance on its default pool size");
    const boss = new PgBoss({
      connectionString: clone.url.runtime,
      supervise: false,
      schedule: false,
    });
    boss.on("error", () => undefined);
    try {
      const failure = await refused(() => boss.start()); // defaults: migrate and createSchema on
      expect(failure.code).toBe(PERMISSION_DENIED);
    } finally {
      await boss.stop({ graceful: false, close: true }).catch(() => undefined);
      give();
    }
    const after = await as(clone, "runtime", async (c) =>
      Number((await c.query("SELECT version FROM pgboss.version")).rows[0].version),
    );
    expect(after).toBe(before); // nothing was upgraded
    // CONTROL: the migration role, the same instance on the same defaults, does upgrade it (this is what `ops migrate` does),
    // so the refusal above is the role's and not a pg-boss that cannot upgrade at all.
    const give2 = clones.reserve(10, "a pg-boss instance on its default pool size");
    const owner = new PgBoss({
      connectionString: clone.url.migration,
      supervise: false,
      schedule: false,
    });
    owner.on("error", () => undefined);
    try {
      await owner.start();
    } finally {
      await owner.stop({ graceful: false, close: true }).catch(() => undefined);
      give2();
    }
    const upgraded = await as(clone, "migration", async (c) =>
      Number((await c.query("SELECT version FROM pgboss.version")).rows[0].version),
    );
    expect(upgraded).toBe(before + 1);
  });

  it("with no privilege on the schema (the erasure role), the runtime-path start() is refused (42501), and the runtime role's start() works (control)", async () => {
    const clone = await clones.create();
    const give = clones.reserve(4, "two pg-boss instances");
    const erased = createRuntimeBoss({
      connectionString: clone.url.erasure,
      max: 2,
      onError: () => undefined,
    });
    const allowed = createRuntimeBoss({
      connectionString: clone.url.runtime,
      max: 2,
      onError: () => undefined,
    });
    try {
      const failure = await refused(() => erased.start());
      expect(failure.code).toBe(PERMISSION_DENIED);
      expect(failure.message).toContain("permission denied for schema pgboss");
      await allowed.start();
      expect(await allowed.schemaVersion()).toEqual(expect.any(Number));
    } finally {
      await erased.stop({ graceful: false, close: true }).catch(() => undefined);
      await allowed.stop({ graceful: false, close: true }).catch(() => undefined);
      give();
    }
  });

  it("the one-version rollback creates and drops no table, so the re-grant is shown with a table a newer pg-boss might add", async () => {
    const clone = await clones.create();
    const tables = () =>
      as(
        clone,
        "admin",
        async (admin) =>
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgboss' AND c.relkind IN ('r', 'p')",
            )
          ).rows[0].n as number,
      );
    const before = await tables();
    await as(clone, "migration", async (owner) => {
      const { version } = (await owner.query("SELECT version FROM pgboss.version")).rows[0];
      await owner.query(getRollbackPlans("pgboss", Number(version)));
    });
    expect(await tables()).toBe(before); // a limit of the proof above: this step of pg-boss changes no table

    // So simulate a newer pg-boss that adds a table: the migration role creates one in the pg-boss schema.
    await as(clone, "migration", (owner) =>
      owner.query("CREATE TABLE pgboss.added_by_a_newer_version (id int PRIMARY KEY)"),
    );
    const without = await as(clone, "runtime", (c) =>
      refused(() => c.query("SELECT 1 FROM pgboss.added_by_a_newer_version")),
    );
    expect(without.code).toBe(PERMISSION_DENIED); // nothing is granted by default, so the new table is closed to the runtime role
    const seen = compareGrants(readManifest(), await as(clone, "admin", snapshotGrants));
    expect(seen.notInManifest).toEqual([
      `table pgboss.added_by_a_newer_version owner=${ROLE_NAMES.migration} grants: none`,
    ]);

    // The real command re-grants after every upgrade, and the new table is open to exactly data access.
    const result = await runOps(["migrate"], { MIGRATION_DATABASE_URL: clone.url.migration });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`saas_runtime has data access on ${before + 1} pg-boss tables`);
    expect(
      await as(
        clone,
        "runtime",
        async (c) =>
          (await c.query("SELECT count(*)::int AS n FROM pgboss.added_by_a_newer_version")).rows[0]
            .n,
      ),
    ).toBe(0);
    const after = compareGrants(readManifest(), await as(clone, "admin", snapshotGrants));
    expect(after.notInManifest).toEqual([
      `table pgboss.added_by_a_newer_version owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT,UPDATE`,
    ]);
  });
});

describe("5. assumption 24, with the real roles: a clone of the migrated template", SLOW, () => {
  it("is made from a template nobody can connect to, and the three roles can connect to the clone", async () => {
    const clone = await clones.create();
    for (const role of ["runtime", "migration", "erasure"] as const) {
      expect(
        await as(clone, role, async (c) => (await c.query("SELECT current_user AS u")).rows[0].u),
      ).toBe(ROLE_NAMES[role]);
    }
    // The template refuses every connection (ALLOW_CONNECTIONS false), the migration role's included.
    const urls = roleUrlsFor(template.name);
    const direct = new pg.Client({ connectionString: urls.migration });
    direct.on("error", () => undefined);
    const failure = await refused(() => direct.connect());
    await direct.end().catch(() => undefined);
    expect(failure.code).toBe("55000"); // object_not_in_prerequisite_state
    expect(failure.message).toContain("is not currently accepting connections");
  });

  it("the clone carries the template's migrated state and the manifest's grants, and the cap is within max_connections", async () => {
    const clone = await clones.create();
    const state = await as(clone, "migration", async (owner) => ({
      migrations: (await owner.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations"))
        .rows[0].n,
      boss: (await owner.query("SELECT count(*)::int AS n FROM pgboss.version")).rows[0].n,
    }));
    expect(state).toEqual({ migrations: realJournalLength(), boss: 1 });
    const diff = compareGrants(readManifest(), await as(clone, "admin", snapshotGrants));
    expect(isClean(diff), describeDiff(diff)).toBe(true);
    // The cap this run applies keeps all the files that run at once within the server's connections (harness.test.ts shows the formula and measures the peak).
    const limits = await as(clone, "admin", async (admin) =>
      Object.fromEntries(
        (
          await admin.query(
            "SELECT name, setting::int AS n FROM pg_settings WHERE name IN ('max_connections', 'superuser_reserved_connections')",
          )
        ).rows.map((r) => [r.name, r.n]),
      ),
    );
    expect(
      inject("saasMaxWorkers")! * 20 + 10 + limits["superuser_reserved_connections"],
    ).toBeLessThanOrEqual(limits["max_connections"]);
  });
});
