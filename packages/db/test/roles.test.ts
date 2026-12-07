import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { bootstrapRoles, BootstrapError, planBootstrap } from "../src/roles/bootstrap.js";
import type { BootstrapOptions } from "../src/roles/bootstrap.js";
import { trackThrowawayDatabases, type ThrowawayDatabase } from "./support/database.js";

// Generated on every run (CLAUDE.md rule 15, note N225): no source file holds a value that looks like a credential.
const ADMIN_URL_PASSWORD = randomBytes(12).toString("hex");
const RUNTIME_URL_PASSWORD = randomBytes(12).toString("hex");
const MIGRATION_URL_PASSWORD = randomBytes(12).toString("hex");
const ERASURE_URL_PASSWORD = randomBytes(12).toString("hex");
const WRONG_ADMIN_URL_PASSWORD = randomBytes(12).toString("hex");

// Step c2, sub-step 1 (register rows 19 and 20, ADR 0007 amendment): `bootstrapRoles` against a real
// PostgreSQL. Every test uses THROWAWAY role names (the helper drops them after the databases), never the
// real saas_runtime, saas_migration and saas_erasure: a test that edits a role would disturb every other
// test and the development server. The real roles are exercised by ops-commands.test.ts and, from
// sub-step 2, by the harness. Each claim has a control that shows the check can see the difference.

const SLOW = { timeout: 120_000 };
const PASSWORDS = {
  runtime: randomBytes(12).toString("hex"),
  migration: randomBytes(12).toString("hex"),
  erasure: randomBytes(12).toString("hex"),
};

const databases = trackThrowawayDatabases();
afterAll(() => databases.finish(), 120_000);

interface Setup {
  database: ThrowawayDatabase;
  names: { runtime: string; migration: string; erasure: string };
  adminUser: string;
  options: BootstrapOptions;
  urlOf(user: string, password: string): string;
}

async function setup(passwords = PASSWORDS): Promise<Setup> {
  const database = await databases.create();
  const names = databases.roleNames();
  const adminUser = decodeURIComponent(new URL(database.url).username);
  const urlOf = (user: string, password: string) => {
    const url = new URL(database.url);
    url.username = user;
    url.password = password;
    return url.toString();
  };
  return {
    database,
    names,
    adminUser,
    urlOf,
    options: {
      adminUrl: database.url,
      runtimeUrl: urlOf(names.runtime, passwords.runtime),
      migrationUrl: urlOf(names.migration, passwords.migration),
      erasureUrl: urlOf(names.erasure, passwords.erasure),
    },
  };
}

async function asAdmin<T>(s: Setup, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await s.database.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function as<T>(url: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** Runs something that must be refused and returns the PostgreSQL error code. Fails if it succeeded. */
async function refusedWith(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  throw new Error("This was expected to be refused, and it succeeded.");
}

/**
 * The role-level settings of the three roles (going-public stop 2): `ALTER ROLE ... SET` rows in pg_db_role_setting, keyed by role kind.
 * `setdatabase = 0` means "in every database". A role with no row has an empty list.
 */
async function roleSettings(
  s: Setup,
): Promise<Record<"runtime" | "migration" | "erasure", string[]>> {
  return asAdmin(s, async (client) => {
    const { rows } = await client.query<{
      rolname: string;
      setdatabase: number;
      setconfig: string[];
    }>(
      `SELECT r.rolname, d.setdatabase::int AS setdatabase, d.setconfig
         FROM pg_db_role_setting d JOIN pg_roles r ON r.oid = d.setrole
        WHERE r.rolname = ANY($1::text[])`,
      [Object.values(s.names)],
    );
    for (const row of rows) expect(row.setdatabase, row.rolname).toBe(0);
    const of = (name: string) =>
      [...(rows.find((row) => row.rolname === name)?.setconfig ?? [])].sort();
    return {
      runtime: of(s.names.runtime),
      migration: of(s.names.migration),
      erasure: of(s.names.erasure),
    };
  });
}

/** What ops bootstrap sets on the runtime role (RUNTIME_ROLE_SETTINGS), as pg_db_role_setting lists it. */
const RUNTIME_SETTINGS = ["idle_in_transaction_session_timeout=30s", "statement_timeout=15s"];

async function snapshot(s: Setup): Promise<string> {
  return asAdmin(s, async (client) => {
    const names = Object.values(s.names);
    const roles = await client.query(
      `SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication,
              rolbypassrls, rolconnlimit
         FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname`,
      [names],
    );
    const acl = await client.query(
      `SELECT (SELECT datacl::text FROM pg_database WHERE datname = current_database()) AS database_acl,
              (SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public') AS public_acl`,
    );
    return JSON.stringify({ roles: roles.rows, acl: acl.rows });
  });
}

describe("bootstrapRoles creates the three roles with no privilege beyond LOGIN", SLOW, () => {
  it("creates exactly three login roles, all other attributes off", async () => {
    const s = await setup();
    const result = await bootstrapRoles(s.options);
    expect(result.database).toBe(s.database.name);
    expect(result.roles.map((r) => [r.kind, r.name, r.created])).toEqual([
      ["runtime", s.names.runtime, true],
      ["migration", s.names.migration, true],
      ["erasure", s.names.erasure, true],
    ]);
    const rows = await asAdmin(
      s,
      async (client) =>
        (
          await client.query(
            `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolconnlimit
             FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname`,
            [Object.values(s.names)],
          )
        ).rows,
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({
        rolcanlogin: true,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
        rolconnlimit: -1,
      });
    }
    // Control: the same query sees the admin as a superuser, so a `false` above is a real answer.
    const admin = await asAdmin(
      s,
      async (client) =>
        (await client.query("SELECT rolsuper FROM pg_roles WHERE rolname = $1", [s.adminUser]))
          .rows[0],
    );
    expect(admin.rolsuper).toBe(true);
  });

  it("each role logs in with its own password, and a wrong password is refused", async () => {
    const s = await setup();
    await bootstrapRoles(s.options);
    for (const kind of ["runtime", "migration", "erasure"] as const) {
      const user = await as(
        s.urlOf(s.names[kind], PASSWORDS[kind]),
        async (client) => (await client.query("SELECT current_user AS u")).rows[0].u,
      );
      expect(user).toBe(s.names[kind]);
      // Control: the same user with another role's password is refused (28P01 invalid_password).
      const other = kind === "runtime" ? PASSWORDS.migration : PASSWORDS.runtime;
      expect(
        await refusedWith(() => as(s.urlOf(s.names[kind], other), async () => undefined)),
      ).toBe("28P01");
    }
  });

  // Going-public stop 2 (the owner's choice Q1 = A, note N435): the runtime role's two timeouts, for every database, and nothing on the
  // other two roles (migrations and the partition maintenance may run longer and set their own lock timeouts).
  it("sets statement_timeout 15s and idle_in_transaction_session_timeout 30s on the runtime role only, in every database", async () => {
    const s = await setup();
    // The roles do not exist before this run, so every row below was made by it; the empty lists of the other two roles are the control.
    await bootstrapRoles(s.options);
    expect(await roleSettings(s)).toEqual({
      runtime: RUNTIME_SETTINGS,
      migration: [],
      erasure: [],
    });
    // And a runtime session really gets them.
    const seen = await as(
      s.urlOf(s.names.runtime, PASSWORDS.runtime),
      async (client) =>
        (
          await client.query(
            "SELECT current_setting('statement_timeout') AS st, current_setting('idle_in_transaction_session_timeout') AS it",
          )
        ).rows[0],
    );
    expect(seen).toEqual({ st: "15s", it: "30s" });
  });

  it("puts the runtime role's timeouts back when they were changed or removed by hand, and a second run leaves them as they are", async () => {
    const s = await setup();
    await bootstrapRoles(s.options);
    await asAdmin(s, async (client) => {
      await client.query(`ALTER ROLE ${s.names.runtime} SET statement_timeout = 0`);
      await client.query(`ALTER ROLE ${s.names.runtime} RESET idle_in_transaction_session_timeout`);
    });
    // Control: the hand change is really there before the second run.
    expect((await roleSettings(s)).runtime).toEqual(["statement_timeout=0"]);
    await bootstrapRoles(s.options);
    expect((await roleSettings(s)).runtime).toEqual(RUNTIME_SETTINGS);
    await bootstrapRoles(s.options);
    expect(await roleSettings(s)).toEqual({
      runtime: RUNTIME_SETTINGS,
      migration: [],
      erasure: [],
    });
  });

  it("is idempotent: a second run reports nothing created and changes no attribute and no access", async () => {
    const s = await setup();
    await bootstrapRoles(s.options);
    const before = await snapshot(s);
    const again = await bootstrapRoles(s.options);
    expect(again.roles.map((r) => r.created)).toEqual([false, false, false]);
    expect(await snapshot(s)).toBe(before);
  });

  it("puts a role that was changed by hand back, and takes back access that was added by hand", async () => {
    const s = await setup();
    await bootstrapRoles(s.options);
    const db = `"${s.database.name}"`;
    await asAdmin(s, async (client) => {
      await client.query(`ALTER ROLE ${s.names.runtime} CREATEDB CREATEROLE CONNECTION LIMIT 3`);
      await client.query(`GRANT CREATE ON SCHEMA public TO ${s.names.runtime}`);
      await client.query(`GRANT CREATE ON DATABASE ${db} TO ${s.names.erasure}`);
      await client.query(`GRANT TEMPORARY ON DATABASE ${db} TO PUBLIC`);
    });
    // Control: the drift is visible before the second bootstrap.
    const drifted = await asAdmin(
      s,
      async (client) =>
        (
          await client.query(
            `SELECT r.rolcreatedb, r.rolcreaterole, r.rolconnlimit,
                  has_schema_privilege($1, 'public', 'CREATE') AS runtime_schema_create,
                  has_database_privilege($2, current_database(), 'CREATE') AS erasure_db_create,
                  has_database_privilege('public', current_database(), 'TEMPORARY') AS public_temp
             FROM pg_roles r WHERE r.rolname = $1`,
            [s.names.runtime, s.names.erasure],
          )
        ).rows[0],
    );
    expect(drifted).toEqual({
      rolcreatedb: true,
      rolcreaterole: true,
      rolconnlimit: 3,
      runtime_schema_create: true,
      erasure_db_create: true,
      public_temp: true,
    });

    await bootstrapRoles(s.options);
    const fixed = await asAdmin(
      s,
      async (client) =>
        (
          await client.query(
            `SELECT r.rolcreatedb, r.rolcreaterole, r.rolconnlimit,
                  has_schema_privilege($1, 'public', 'CREATE') AS runtime_schema_create,
                  has_database_privilege($2, current_database(), 'CREATE') AS erasure_db_create,
                  has_database_privilege('public', current_database(), 'TEMPORARY') AS public_temp
             FROM pg_roles r WHERE r.rolname = $1`,
            [s.names.runtime, s.names.erasure],
          )
        ).rows[0],
    );
    expect(fixed).toEqual({
      rolcreatedb: false,
      rolcreaterole: false,
      rolconnlimit: -1,
      runtime_schema_create: false,
      erasure_db_create: false,
      public_temp: false,
    });
  });

  it("applies a new password: the old one stops working and the new one works", async () => {
    const s = await setup();
    await bootstrapRoles(s.options);
    const rotated = { ...PASSWORDS, runtime: "rt-Rotated-77aa88bb99" };
    await bootstrapRoles({ ...s.options, runtimeUrl: s.urlOf(s.names.runtime, rotated.runtime) });
    expect(
      await refusedWith(() =>
        as(s.urlOf(s.names.runtime, PASSWORDS.runtime), async () => undefined),
      ),
    ).toBe("28P01");
    const user = await as(
      s.urlOf(s.names.runtime, rotated.runtime),
      async (client) => (await client.query("SELECT current_user AS u")).rows[0].u,
    );
    expect(user).toBe(s.names.runtime);
  });
});

describe("bootstrapRoles sets who may enter the database and the public schema", SLOW, () => {
  it("leaves nothing to PUBLIC: a role that was never mentioned could connect before and cannot after", async () => {
    const s = await setup();
    const [stranger] = [databases.roleNames().runtime];
    await asAdmin(s, (client) =>
      client.query(`CREATE ROLE ${stranger} LOGIN PASSWORD 'stranger-Pw-0011223344'`),
    );
    const strangerUrl = s.urlOf(stranger, "stranger-Pw-0011223344");
    // Control: in a fresh database PostgreSQL lets any role in, through PUBLIC, and lets it use schema public.
    await as(strangerUrl, async (client) => {
      const usage = await client.query(
        "SELECT has_schema_privilege(current_user, 'public', 'USAGE') AS usage",
      );
      expect(usage.rows[0].usage).toBe(true);
    });

    await bootstrapRoles(s.options);
    expect(await refusedWith(() => as(strangerUrl, async () => undefined))).toBe("42501");
  });

  it("gives CONNECT to the three, and CREATE and TEMPORARY on the database to migration only (TEMPORARY since audit foundation stop 3)", async () => {
    const s = await setup();
    await bootstrapRoles(s.options);
    const matrix = await asAdmin(s, async (client) => {
      const out: Record<string, Record<string, boolean>> = {};
      for (const kind of ["runtime", "migration", "erasure"] as const) {
        const row = (
          await client.query(
            `SELECT has_database_privilege($1, current_database(), 'CONNECT') AS connect,
                    has_database_privilege($1, current_database(), 'CREATE') AS "createInDatabase",
                    has_database_privilege($1, current_database(), 'TEMPORARY') AS temporary,
                    has_schema_privilege($1, 'public', 'USAGE') AS "usePublic",
                    has_schema_privilege($1, 'public', 'CREATE') AS "createInPublic"`,
            [s.names[kind]],
          )
        ).rows[0];
        out[kind] = row;
      }
      return out;
    });
    expect(matrix).toEqual({
      runtime: {
        connect: true,
        createInDatabase: false,
        temporary: false,
        usePublic: true,
        createInPublic: false,
      },
      migration: {
        connect: true,
        createInDatabase: true,
        temporary: true,
        usePublic: true,
        createInPublic: true,
      },
      erasure: {
        connect: true,
        createInDatabase: false,
        temporary: false,
        usePublic: false,
        createInPublic: false,
      },
    });
  });

  it("in practice: runtime and erasure are refused every kind of DDL, migration is not, and nothing is readable by default", async () => {
    const s = await setup();
    await bootstrapRoles(s.options);
    const runtimeUrl = s.urlOf(s.names.runtime, PASSWORDS.runtime);
    const migrationUrl = s.urlOf(s.names.migration, PASSWORDS.migration);
    const erasureUrl = s.urlOf(s.names.erasure, PASSWORDS.erasure);

    // The migration role can create a schema and a table, and read it back (the control for everything below).
    await as(migrationUrl, async (client) => {
      await client.query("CREATE SCHEMA ctl_schema");
      await client.query("CREATE TABLE ctl_table (id int)");
      await client.query("INSERT INTO ctl_table VALUES (1)");
      expect((await client.query("SELECT count(*)::int AS n FROM ctl_table")).rows[0].n).toBe(1);
      // A temporary table too (the DEFAULT repair's copies, audit foundation stop 3): the control for the refusals below.
      await client.query("CREATE TEMP TABLE ctl_temp (id int)");
    });

    for (const [name, url] of [
      ["runtime", runtimeUrl],
      ["erasure", erasureUrl],
    ] as const) {
      for (const statement of [
        "CREATE TABLE refused_table (id int)",
        "CREATE SCHEMA refused_schema",
        "CREATE TEMP TABLE refused_temp (id int)",
      ]) {
        // The erasure role has no USAGE on public, so there is no schema it can even name: PostgreSQL says
        // "no schema has been selected to create in" (3F000) instead of "permission denied" (42501).
        const expected =
          name === "erasure" && statement.startsWith("CREATE TABLE") ? "3F000" : "42501";
        expect(
          await refusedWith(() => as(url, (client) => client.query(statement))),
          `${name}: ${statement}`,
        ).toBe(expected);
      }
    }
    // Nothing the migration role created is readable by the other two: nothing is granted by default.
    for (const url of [runtimeUrl, erasureUrl]) {
      expect(
        await refusedWith(() =>
          as(url, (client) => client.query("SELECT * FROM public.ctl_table")),
        ),
      ).toBe("42501");
    }
    // The role boundary also holds for what a role may create: none of the three can make a role.
    for (const url of [runtimeUrl, migrationUrl, erasureUrl]) {
      expect(
        await refusedWith(() => as(url, (client) => client.query("CREATE ROLE sneaky_role"))),
      ).toBe("42501");
    }
  });
});

describe("bootstrapRoles refuses a configuration mistake without echoing a URL or a password", () => {
  const url = (user: string, password: string, port = "5432", database = "db") =>
    `postgres://${user}:${password}@127.0.0.1:${port}/${database}`;
  const good: BootstrapOptions = {
    adminUrl: url("admin_user", ADMIN_URL_PASSWORD),
    runtimeUrl: url("runtime_user", RUNTIME_URL_PASSWORD),
    migrationUrl: url("migration_user", MIGRATION_URL_PASSWORD),
    erasureUrl: url("erasure_user", ERASURE_URL_PASSWORD),
  };
  const SECRETS = [
    ADMIN_URL_PASSWORD,
    RUNTIME_URL_PASSWORD,
    MIGRATION_URL_PASSWORD,
    ERASURE_URL_PASSWORD,
  ];

  it("accepts the good configuration, so every refusal below is caused by its one change", () => {
    expect(planBootstrap(good).database).toBe("db");
  });

  it.each([
    [
      "a role URL with no password",
      { runtimeUrl: "postgres://runtime_user@127.0.0.1:5432/db" },
      "no password",
    ],
    ["a role URL that is not a URL", { migrationUrl: "not a url" }, "not a valid URL"],
    [
      "a role URL with no database",
      { erasureUrl: `postgres://erasure_user:${ERASURE_URL_PASSWORD}@127.0.0.1:5432` },
      "names no database",
    ],
    [
      "a role on another database",
      { runtimeUrl: url("runtime_user", RUNTIME_URL_PASSWORD, "5432", "other") },
      "same server and database",
    ],
    [
      "a role on another port",
      { migrationUrl: url("migration_user", MIGRATION_URL_PASSWORD, "5433") },
      "same server and database",
    ],
    [
      "the runtime role being the admin user",
      { runtimeUrl: url("admin_user", RUNTIME_URL_PASSWORD) },
      "must not be the admin user",
    ],
    [
      "a role password equal to the admin password",
      { erasureUrl: url("erasure_user", ADMIN_URL_PASSWORD) },
      "must differ from the admin password",
    ],
    [
      "two roles with the same name",
      { erasureUrl: url("runtime_user", ERASURE_URL_PASSWORD) },
      "must have different names",
    ],
    [
      "two roles with the same password",
      { migrationUrl: url("migration_user", RUNTIME_URL_PASSWORD) },
      "must have different passwords",
    ],
    [
      "an upper-case user name",
      { runtimeUrl: url("Runtime_User", RUNTIME_URL_PASSWORD) },
      "lower-case letters",
    ],
  ])("rejects %s", (_name, change, words) => {
    let message = "";
    try {
      planBootstrap({ ...good, ...change });
    } catch (error) {
      expect(error).toBeInstanceOf(BootstrapError);
      message = (error as Error).message;
    }
    expect(message).toContain(words);
    for (const secret of SECRETS) expect(message).not.toContain(secret);
    expect(message).not.toContain("postgres://");
  });
});

describe(
  "bootstrapRoles with an admin that is not a superuser (a managed host, D1 of step c2)",
  SLOW,
  () => {
    /** A login role with CREATEROLE and nothing else, optionally the owner of the scratch database. */
    async function weakAdmin(s: Setup, ownsDatabase: boolean): Promise<string> {
      const weak = databases.roleNames().runtime;
      await asAdmin(s, async (client) => {
        await client.query(
          `CREATE ROLE ${weak} LOGIN CREATEROLE NOSUPERUSER PASSWORD 'weak-Pw-5566778899'`,
        );
        if (ownsDatabase) {
          await client.query(`ALTER DATABASE "${s.database.name}" OWNER TO ${weak}`);
        }
      });
      return s.urlOf(weak, "weak-Pw-5566778899");
    }
    const count = (s: Setup) =>
      asAdmin(
        s,
        async (client) =>
          (
            await client.query(
              "SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY($1::text[])",
              [Object.values(s.names)],
            )
          ).rows[0].n as number,
      );

    it("works when the admin has CREATEROLE only and owns the database: it creates the roles, and a second run works too", async () => {
      const s = await setup();
      const adminUrl = await weakAdmin(s, true);
      const first = await bootstrapRoles({ ...s.options, adminUrl });
      expect(first.roles.map((r) => r.created)).toEqual([true, true, true]);
      const again = await bootstrapRoles({ ...s.options, adminUrl });
      expect(again.roles.map((r) => r.created)).toEqual([false, false, false]);
      // Going-public stop 2: such an admin (Neon's owner role is one, N431) may set the runtime role's timeouts on the roles it made.
      expect(await roleSettings(s)).toEqual({
        runtime: RUNTIME_SETTINGS,
        migration: [],
        erasure: [],
      });
      // The roles it made are as locked down as when a superuser makes them.
      const rows = await asAdmin(
        s,
        async (client) =>
          (
            await client.query(
              `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
             FROM pg_roles WHERE rolname = ANY($1::text[])`,
              [Object.values(s.names)],
            )
          ).rows,
      );
      expect(rows).toHaveLength(3);
      for (const row of rows)
        expect(Object.values(row)).toEqual([false, false, false, false, false]);
    });

    it("negative control: the same admin that does NOT own the database is refused, and nothing is created", async () => {
      const s = await setup();
      const adminUrl = await weakAdmin(s, false);
      let failure: Error | undefined;
      try {
        await bootstrapRoles({ ...s.options, adminUrl });
      } catch (error) {
        failure = error as Error;
      }
      // PostgreSQL only warns when a non-owner grants, so the bootstrap's own check is what refuses.
      expect(failure).toBeInstanceOf(BootstrapError);
      expect(failure!.message).toContain("could not set the expected access");
      expect(failure!.message).toContain("own the database");
      for (const secret of Object.values(PASSWORDS)) expect(failure!.message).not.toContain(secret);
      expect(await count(s)).toBe(0); // the roles created inside the transaction were rolled back
    });
  },
);

describe("bootstrapRoles failures carry no URL and no password", SLOW, () => {
  it("an unreachable server and a wrong admin password both fail without printing a secret", async () => {
    const s = await setup();
    const secrets = [
      ...Object.values(PASSWORDS),
      WRONG_ADMIN_URL_PASSWORD,
      s.options.adminUrl,
      s.options.runtimeUrl,
    ];
    const attempts: BootstrapOptions[] = [
      // wrong admin password, right server
      { ...s.options, adminUrl: s.urlOf(s.adminUser, WRONG_ADMIN_URL_PASSWORD) },
      // nothing listens on this port
      (() => {
        const port = "1";
        const move = (u: string) => {
          const x = new URL(u);
          x.port = port;
          return x.toString();
        };
        return {
          adminUrl: move(s.options.adminUrl),
          runtimeUrl: move(s.options.runtimeUrl),
          migrationUrl: move(s.options.migrationUrl),
          erasureUrl: move(s.options.erasureUrl),
        };
      })(),
    ];
    for (const attempt of attempts) {
      let text = "";
      try {
        await bootstrapRoles(attempt);
      } catch (error) {
        text = `${(error as Error).name}: ${(error as Error).message}`;
      }
      expect(text).not.toBe(""); // it did fail
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
  });

  it("an admin without CREATEROLE is refused by the server and nothing is created (the transaction rolls back)", async () => {
    const s = await setup();
    const weak = databases.roleNames().runtime;
    await asAdmin(s, (client) =>
      client.query(`CREATE ROLE ${weak} LOGIN PASSWORD 'weak-Pw-5566778899' NOSUPERUSER`),
    );
    const code = await refusedWith(() =>
      bootstrapRoles({ ...s.options, adminUrl: s.urlOf(weak, "weak-Pw-5566778899") }),
    );
    expect(code).toBe("42501");
    const created = await asAdmin(
      s,
      async (client) =>
        (
          await client.query(
            "SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY($1::text[])",
            [Object.values(s.names)],
          )
        ).rows[0].n,
    );
    expect(created).toBe(0);
    // Control: the real admin does create them.
    await bootstrapRoles(s.options);
    const after = await asAdmin(
      s,
      async (client) =>
        (
          await client.query(
            "SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY($1::text[])",
            [Object.values(s.names)],
          )
        ).rows[0].n,
    );
    expect(after).toBe(3);
  });
});
