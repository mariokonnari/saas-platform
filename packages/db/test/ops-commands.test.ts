import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { getRollbackPlans } from "pg-boss";
import { afterAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/ops.js";
import { ROLE_NAMES } from "../src/roles/names.js";
import { trackThrowawayDatabases, type ThrowawayDatabase } from "./support/database.js";
import {
  buildProblems,
  missingFiles,
  requireBuiltOps,
  roleUrlsFor,
  runOps,
  type OpsResult,
} from "./support/ops-cli.js";
import { realJournalLength } from "./support/kit.js";

// Generated on every run (CLAUDE.md rule 15, note N225): no source file holds a value that looks like a credential.
const WRONG_ADMIN_PASSWORD = randomBytes(12).toString("hex");
const WRONG_MIGRATION_PASSWORD = randomBytes(12).toString("hex");

// Step c2, sub-step 1: the REAL `ops bootstrap` and `ops migrate` (decision D4), run as child processes
// against a throwaway database on the real PostgreSQL, with the real roles saas_runtime, saas_migration
// and saas_erasure. The roles are the ones of .env (or of CI): this file never changes a password, so it
// cannot disturb the development server. Every claim has a control that shows the check can see the
// difference. A check that reads the database reads it as the admin, or as the migration role.

const SLOW = { timeout: 300_000 };
const databases = trackThrowawayDatabases();
afterAll(() => databases.finish(), 120_000);

interface Scratch {
  database: ThrowawayDatabase;
  env: Record<string, string>;
  secrets: string[];
}

function passwordOf(url: string): string {
  return decodeURIComponent(new URL(url).password);
}

async function scratch(): Promise<Scratch> {
  const database = await databases.create();
  const urls = roleUrlsFor(database.name);
  const env = {
    ADMIN_DATABASE_URL: database.url,
    RUNTIME_DATABASE_URL: urls.runtime,
    MIGRATION_DATABASE_URL: urls.migration,
    ERASURE_DATABASE_URL: urls.erasure,
  };
  const secrets = Object.values(env).flatMap((url) => [url, passwordOf(url)]);
  return { database, env, secrets };
}

function expectNoSecrets(result: OpsResult, secrets: string[]) {
  const text = `${result.stdout}\n${result.stderr}`;
  for (const secret of secrets) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/postgres(ql)?:\/\/\S+@/);
}

async function query<T extends pg.QueryResultRow>(
  s: Scratch,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = await s.database.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

async function one<T extends pg.QueryResultRow>(
  s: Scratch,
  sql: string,
  params: unknown[] = [],
): Promise<T> {
  const rows = await query<T>(s, sql, params);
  if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}`);
  return rows[0]!;
}

const bootstrap = (s: Scratch, env = s.env) => runOps(["bootstrap"], env);
const migrate = (s: Scratch) =>
  runOps(["migrate"], { MIGRATION_DATABASE_URL: s.env.MIGRATION_DATABASE_URL! });

interface TableGrant {
  table: string;
  owner: string;
  runtime: string[];
  erasure: string[];
  migration: string[];
  public: string[];
}
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

/** What each role may do to every table of a schema, read from the catalog as the admin, in one query. */
async function grantsIn(s: Scratch, schema: string): Promise<TableGrant[]> {
  const granted = (role: string) =>
    `ARRAY(SELECT p FROM unnest($1::text[]) AS p WHERE has_table_privilege(${role}, c.oid, p))`;
  const rows = await query<{
    name: string;
    owner: string;
    runtime: string[];
    erasure: string[];
    migration: string[];
    public: string[];
  }>(
    s,
    `SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner,
            ${granted("$2")} AS runtime, ${granted("$3")} AS erasure,
            ${granted("$4")} AS migration, ${granted("'public'")} AS public
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $5 AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
    [PRIVILEGES, ROLE_NAMES.runtime, ROLE_NAMES.erasure, ROLE_NAMES.migration, schema],
  );
  return rows.map((row) => ({ table: row.name, ...row }));
}

describe("the staleness guard of the real-CLI tests (decision D4)", { timeout: 120_000 }, () => {
  /** A tiny composite TypeScript project, built with the repository's own tsc. */
  function miniProject() {
    const root = mkdtempSync(path.join(os.tmpdir(), "stale-guard-"));
    mkdirSync(path.join(root, "src"));
    writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          composite: true,
          module: "NodeNext",
          moduleResolution: "NodeNext",
          target: "ES2022",
          outDir: "dist",
          rootDir: "src",
          // Like the repository's own projects: the build info lives in dist, so deleting dist is noticed.
          tsBuildInfoFile: "dist/.tsbuildinfo",
          types: [],
          skipLibCheck: true,
        },
        include: ["src"],
      }),
    );
    writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;");
    const tsconfig = path.join(root, "tsconfig.json");
    const build = () =>
      spawnSync(
        process.execPath,
        [path.join(process.cwd(), "../../node_modules/typescript/bin/tsc"), "-b", tsconfig],
        {
          cwd: root,
          encoding: "utf8",
        },
      );
    return { root, tsconfig, build };
  }

  it("passes for a current build and fails for each way a build can be out of date", () => {
    const { root, tsconfig, build } = miniProject();
    try {
      // Control: nothing is built yet, and the guard says so.
      expect(buildProblems(tsconfig).join(" ")).toContain("out of date");
      expect(build().status).toBe(0);
      expect(buildProblems(tsconfig)).toEqual([]); // built: current

      // A source whose CONTENT changed: stale.
      writeFileSync(path.join(root, "src", "a.ts"), "export const a = 2;");
      expect(buildProblems(tsconfig).join(" ")).toContain("out of date");
      expect(build().status).toBe(0);
      expect(buildProblems(tsconfig)).toEqual([]);

      // A new source file: stale.
      writeFileSync(path.join(root, "src", "b.ts"), "export const b = 1;");
      expect(buildProblems(tsconfig).join(" ")).toContain("out of date");
      expect(build().status).toBe(0);
      expect(buildProblems(tsconfig)).toEqual([]);

      // The compiled folder deleted: stale.
      rmSync(path.join(root, "dist"), { recursive: true });
      expect(buildProblems(tsconfig).join(" ")).toContain("out of date");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not cry wolf: a source touched with the same content is not a stale build (what the first version got wrong)", () => {
    const { root, tsconfig, build } = miniProject();
    try {
      expect(build().status).toBe(0);
      const source = path.join(root, "src", "a.ts");
      const later = new Date(Date.now() + 60_000);
      utimesSync(source, later, later); // a formatter or a branch switch: newer file, same bytes
      build(); // what `pnpm build` does
      expect(buildProblems(tsconfig)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("notices a missing entry file, which tsc alone does not while its build info survives", () => {
    const { root } = miniProject();
    try {
      const present = path.join(root, "tsconfig.json");
      expect(missingFiles([present])).toEqual([]); // control: an existing file is not reported
      expect(missingFiles([present, path.join(root, "dist", "src", "index.js")])).toEqual([
        path.join(root, "dist", "src", "index.js"),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requireBuiltOps itself throws, with its own message, when a compiled entry is deleted while the build info survives", () => {
    const { root, tsconfig, build } = miniProject();
    try {
      expect(build().status).toBe(0);
      const entry = path.join(root, "dist", "a.js");
      // Control: with the entry present and the build current, the guard lets the test go on.
      expect(() => requireBuiltOps({ entries: [entry], tsconfig })).not.toThrow();

      rmSync(entry);
      // tsc alone is blind to this: the build info is still there and says the project is up to date.
      expect(buildProblems(tsconfig)).toEqual([]);
      let message = "";
      try {
        requireBuiltOps({ entries: [entry], tsconfig });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("apps/ops is not built");
      expect(message).toContain("a.js is missing");
      expect(message).toContain("pnpm build");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a failed check instead of passing silently", () => {
    const problems = buildProblems(path.join(os.tmpdir(), "no-such-project", "tsconfig.json"));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("tsc could not check");
  });

  it("the real build of apps/ops, packages/db and packages/shared is current (otherwise run pnpm build)", () => {
    expect(() => requireBuiltOps()).not.toThrow();
  });
});

describe("ops bootstrap, the real command line", SLOW, () => {
  it("sets up the real roles on a fresh database, twice, and prints no URL and no password", async () => {
    const s = await scratch();
    const first = await bootstrap(s);
    expect(first.code, first.stderr).toBe(0);
    for (const name of Object.values(ROLE_NAMES)) expect(first.stdout).toContain(`role ${name}`);
    expect(first.stdout).toContain(`access to database "${s.database.name}" is set`);
    expectNoSecrets(first, s.secrets);

    const second = await bootstrap(s);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toContain("already existed");
    expectNoSecrets(second, s.secrets);

    // The access is what the brief's "Database roles" section says: the three can connect, only migration can create.
    const access = await query<Record<string, boolean>>(
      s,
      `SELECT has_database_privilege($1, current_database(), 'CONNECT') AS rt_connect,
              has_database_privilege($2, current_database(), 'CREATE') AS mg_create,
              has_database_privilege($1, current_database(), 'CREATE') AS rt_create,
              has_database_privilege('public', current_database(), 'CONNECT') AS public_connect`,
      [ROLE_NAMES.runtime, ROLE_NAMES.migration],
    );
    expect(access[0]).toEqual({
      rt_connect: true,
      mg_create: true,
      rt_create: false,
      public_connect: false,
    });
  });

  it("negative controls: a missing admin URL is a bad environment (78) and nothing is printed that could be a secret", async () => {
    const s = await scratch();
    const withoutAdmin = Object.fromEntries(
      Object.entries(s.env).filter(([name]) => name !== "ADMIN_DATABASE_URL"),
    );
    const result = await bootstrap(s, withoutAdmin);
    expect(result.code).toBe(78);
    expect(result.stderr).toContain("ADMIN_DATABASE_URL");
    expectNoSecrets(result, s.secrets);
  });

  it("negative control: with the wrong admin password it fails (1) and prints neither the password nor the URL", async () => {
    const s = await scratch();
    const wrong = new URL(s.database.url);
    wrong.password = WRONG_ADMIN_PASSWORD;
    const result = await bootstrap(s, { ...s.env, ADMIN_DATABASE_URL: wrong.toString() });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("28P01");
    expectNoSecrets(result, [...s.secrets, WRONG_ADMIN_PASSWORD, wrong.toString()]);
  });
});

describe("ops migrate, the real command line", SLOW, () => {
  it("applies the migrations, installs pg-boss, grants the runtime role, and owns everything as saas_migration", async () => {
    const s = await scratch();
    expect((await bootstrap(s)).code).toBe(0);

    const first = await migrate(s);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain("the reviewed SQL migrations are applied");
    expect(first.stdout).toMatch(/the pg-boss schema is installed \(version \d+\)/);
    expectNoSecrets(first, s.secrets);

    const applied = await query<{ n: number }>(
      s,
      "SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations",
    );
    expect(applied[0]!.n).toBe(realJournalLength()); // every migration of the journal, once

    const jobs = await grantsIn(s, "pgboss");
    expect(jobs.length).toBeGreaterThan(5);
    for (const table of jobs) {
      expect(table.owner, table.table).toBe(ROLE_NAMES.migration);
      // The runtime role: data access and nothing else, exactly.
      expect(table.runtime, table.table).toEqual(["SELECT", "INSERT", "UPDATE", "DELETE"]);
      // The erasure role and PUBLIC: nothing at all.
      expect(table.erasure, table.table).toEqual([]);
      expect(table.public, table.table).toEqual([]);
      // Control: the same query sees the owner's full rights, so an empty list above is a real answer.
      expect(table.migration, table.table).toEqual(PRIVILEGES);
    }
    expect(first.stdout).toContain(
      `${ROLE_NAMES.runtime} has data access on ${jobs.length} pg-boss tables`,
    );

    // The Drizzle history table belongs to the migration role, and the runtime role cannot touch it.
    const history = await grantsIn(s, "drizzle");
    expect(history.map((t) => [t.table, t.owner, t.runtime, t.erasure])).toEqual([
      ["__drizzle_migrations", ROLE_NAMES.migration, [], []],
    ]);
    const schemas = await query<Record<string, boolean>>(
      s,
      `SELECT has_schema_privilege($1, 'pgboss', 'USAGE') AS rt_pgboss,
              has_schema_privilege($2, 'pgboss', 'USAGE') AS er_pgboss,
              has_schema_privilege($1, 'drizzle', 'USAGE') AS rt_drizzle,
              has_schema_privilege($1, 'pgboss', 'CREATE') AS rt_pgboss_create`,
      [ROLE_NAMES.runtime, ROLE_NAMES.erasure],
    );
    expect(schemas[0]).toEqual({
      rt_pgboss: true,
      er_pgboss: false,
      rt_drizzle: false,
      rt_pgboss_create: false,
    });

    // Run again: nothing to do, and the same words say so.
    const second = await migrate(s);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toMatch(/the pg-boss schema is already at version \d+/);
    expect(
      (
        await query<{ n: number }>(s, "SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")
      )[0]!.n,
    ).toBe(realJournalLength()); // a second run applies nothing
    expect(await grantsIn(s, "pgboss")).toEqual(jobs);
  });

  it("negative control: a URL that is not the migration role's is refused (78), and nothing is created", async () => {
    const s = await scratch();
    expect((await bootstrap(s)).code).toBe(0);
    for (const wrong of [s.env.ADMIN_DATABASE_URL!, s.env.RUNTIME_DATABASE_URL!]) {
      const result = await runOps(["migrate"], { MIGRATION_DATABASE_URL: wrong });
      expect(result.code).toBe(78);
      expect(result.stderr).toContain(`must use the user ${ROLE_NAMES.migration}`);
      expectNoSecrets(result, s.secrets);
    }
    const schemas = await query<{ n: number }>(
      s,
      "SELECT count(*)::int AS n FROM pg_namespace WHERE nspname IN ('drizzle', 'pgboss')",
    );
    expect(schemas[0]!.n).toBe(0);
  });

  it("negative control: with the wrong password it fails (1) and prints neither password nor URL", async () => {
    const s = await scratch();
    expect((await bootstrap(s)).code).toBe(0);
    const wrong = new URL(s.env.MIGRATION_DATABASE_URL!);
    wrong.password = WRONG_MIGRATION_PASSWORD;
    const result = await runOps(["migrate"], { MIGRATION_DATABASE_URL: wrong.toString() });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("28P01");
    expectNoSecrets(result, [...s.secrets, WRONG_MIGRATION_PASSWORD, wrong.toString()]);
  });

  it("negative control: if the runtime role does not exist, nothing is changed at all", async () => {
    const s = await scratch();
    expect((await bootstrap(s)).code).toBe(0);
    const [missingRole] = [databases.roleNames().runtime]; // a name no one created
    let message = "";
    try {
      await migrateDatabase({
        connectionString: s.env.MIGRATION_DATABASE_URL!,
        runtimeRole: missingRole,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("database role(s) missing");
    expect(message).toContain(missingRole);
    expect(message).toContain("ops bootstrap");
    const schemas = await query<{ n: number }>(
      s,
      "SELECT count(*)::int AS n FROM pg_namespace WHERE nspname IN ('drizzle', 'pgboss')",
    );
    expect(schemas[0]!.n).toBe(0); // the check ran before the first statement
    // Control: with the real runtime role the same call goes through.
    const done = await migrateDatabase({ connectionString: s.env.MIGRATION_DATABASE_URL! });
    expect(done.jobsSchema.before).toBeNull();
  });

  it("upgrades an older pg-boss schema and grants the runtime role on everything again (assumption 17, the upgrade path)", async () => {
    const s = await scratch();
    expect((await bootstrap(s)).code).toBe(0);
    expect((await migrate(s)).code).toBe(0);
    const { version } = await one<{ version: number }>(s, "SELECT version FROM pgboss.version");
    const current = Number(version);

    // Take the schema one version back with pg-boss's own rollback plan, as the owner (the migration role).
    const owner = new pg.Client({ connectionString: s.env.MIGRATION_DATABASE_URL });
    await owner.connect();
    try {
      await owner.query(getRollbackPlans("pgboss", current));
    } finally {
      await owner.end();
    }
    const { version: older } = await one<{ version: number }>(
      s,
      "SELECT version FROM pgboss.version",
    );
    expect(Number(older)).toBe(current - 1); // control: the schema really is older now

    const result = await migrate(s);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`upgraded from version ${current - 1} to ${current}`);
    expectNoSecrets(result, s.secrets);
    const { version: after } = await one<{ version: number }>(
      s,
      "SELECT version FROM pgboss.version",
    );
    expect(Number(after)).toBe(current);

    // Whatever the upgrade created, the runtime role has exactly data access on it again.
    const jobs = await grantsIn(s, "pgboss");
    for (const table of jobs) {
      expect(table.runtime, table.table).toEqual(["SELECT", "INSERT", "UPDATE", "DELETE"]);
      expect(table.erasure, table.table).toEqual([]);
      expect(table.owner, table.table).toBe(ROLE_NAMES.migration);
    }
  });
});
