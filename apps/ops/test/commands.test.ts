import { randomBytes } from "node:crypto";
import { ROLE_NAMES, type BootstrapOptions, type MigrateDatabaseOptions } from "@saas/db/ops";
import { describe, expect, it } from "vitest";
import { runBootstrap } from "../src/commands/bootstrap.js";
import { runMigrate } from "../src/commands/migrate.js";
import { describeFailure, redact, secretsOf } from "../src/commands/safe.js";
import { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK } from "../src/io.js";

// Register rows 19 and 20 (ADR 0007 amendment of step c2): what the two commands read, what they refuse, and
// that nothing they print carries a URL or a password. The database functions are replaced by fakes: the
// real ones run against a real PostgreSQL in packages/db/test/ops-commands.test.ts.

// Password-like sentinels are generated at run time and never written as literals (CLAUDE.md rule 15, note
// N84). Every run gets new values, so no test can pass because it matched a string that sits in the source.
const token = () => randomBytes(12).toString("hex");
const ADMIN_PASSWORD = `admin-${token()}`;
const RUNTIME_PASSWORD = `runtime-${token()}`;
const MIGRATION_PASSWORD = `migration-${token()}`;
const ERASURE_PASSWORD = `erasure-${token()}`;
const adminUrl = `postgres://admin_user:${ADMIN_PASSWORD}@127.0.0.1:5432/db`;
const runtimeUrl = `postgres://${ROLE_NAMES.runtime}:${RUNTIME_PASSWORD}@127.0.0.1:5432/db`;
const migrationUrl = `postgres://${ROLE_NAMES.migration}:${MIGRATION_PASSWORD}@127.0.0.1:5432/db`;
const erasureUrl = `postgres://${ROLE_NAMES.erasure}:${ERASURE_PASSWORD}@127.0.0.1:5432/db`;
const ALL_SECRETS = [
  ADMIN_PASSWORD,
  RUNTIME_PASSWORD,
  MIGRATION_PASSWORD,
  ERASURE_PASSWORD,
  adminUrl,
  runtimeUrl,
  migrationUrl,
  erasureUrl,
];

const fullEnv: Record<string, string> = {
  ADMIN_DATABASE_URL: adminUrl,
  RUNTIME_DATABASE_URL: runtimeUrl,
  MIGRATION_DATABASE_URL: migrationUrl,
  ERASURE_DATABASE_URL: erasureUrl,
};

function capture() {
  const lines: string[] = [];
  return { io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) }, lines };
}

function expectNoSecrets(text: string) {
  for (const secret of ALL_SECRETS) expect(text).not.toContain(secret);
  // A message may mention the scheme ("must be a postgres:// URL"), but never a URL that carries credentials.
  expect(text).not.toMatch(/postgres(ql)?:\/\/\S+@/);
}

describe("ops migrate", () => {
  const queues = {
    created: ["email.send.dead", "email.send"],
    updated: [],
    unchanged: [],
    schedules: { created: ["auth.cleanup"], updated: [], unchanged: [], removed: [] },
  };
  const auditPartitions = { createdMonths: ["2026-11", "2026-12"], skippedMonths: [] as string[] };
  const ok = async () => ({
    jobsSchema: { before: null, after: 30 },
    grantedJobTables: 14,
    queues,
    auditPartitions,
  });

  it("passes the migration URL, and only that one, to the database function", async () => {
    const { io, lines } = capture();
    const received: MigrateDatabaseOptions[] = [];
    const code = await runMigrate(
      { io, env: fullEnv },
      {
        migrateDatabase: async (options) => {
          received.push(options);
          return ok();
        },
      },
    );
    expect(code).toBe(EXIT_OK);
    expect(received).toEqual([{ connectionString: migrationUrl }]);
    expect(lines.join("\n")).toContain("installed (version 30)");
    expect(lines.join("\n")).toContain(
      "the job queues are in place (2 created, 0 updated, 0 unchanged)",
    );
    expect(lines.join("\n")).toContain(
      "the job schedules are in place (1 created, 0 updated, 0 unchanged, 0 removed)",
    );
    expect(lines.join("\n")).toContain("audit month partitions created ahead: 2026-11, 2026-12.");
    expect(lines.join("\n")).not.toContain("ALARM");
    expectNoSecrets(lines.join("\n"));
  });

  it("prints the DEFAULT alarm for a month it could not create, and still exits 0 (the schema is right; ops audit-partitions exits 1 on it)", async () => {
    const { io, lines } = capture();
    const code = await runMigrate(
      { io, env: fullEnv },
      {
        migrateDatabase: async () => ({
          ...(await ok()),
          auditPartitions: { createdMonths: [], skippedMonths: ["2027-08"] },
        }),
      },
    );
    expect(code).toBe(EXIT_OK);
    const text = lines.join("\n");
    expect(text).toContain("audit month partitions created ahead: none needed.");
    expect(text).toContain(
      "ALARM DEFAULT: not created because a DEFAULT partition holds rows of the month: 2027-08.",
    );
  });

  it("reports an upgrade and an already-current schema in words", async () => {
    for (const [result, words] of [
      [{ before: 29, after: 30 }, "upgraded from version 29 to 30"],
      [{ before: 30, after: 30 }, "already at version 30"],
    ] as const) {
      const { io, lines } = capture();
      await runMigrate(
        { io, env: fullEnv },
        {
          migrateDatabase: async () => ({
            jobsSchema: result,
            grantedJobTables: 1,
            queues,
            auditPartitions,
          }),
        },
      );
      expect(lines.join("\n")).toContain(words);
    }
  });

  it("exits 78 and names the variable, never the value, when the URL is missing or not a postgres URL", async () => {
    const sentinel = `sentinel-${token()}`;
    for (const env of [{}, { MIGRATION_DATABASE_URL: `mysql://u:${sentinel}@h/db` }]) {
      const { io, lines } = capture();
      const code = await runMigrate({ io, env }, { migrateDatabase: ok });
      expect(code).toBe(EXIT_CONFIG);
      expect(lines.join("\n")).toContain("MIGRATION_DATABASE_URL");
      expect(lines.join("\n")).not.toContain(sentinel);
    }
  });

  it("refuses a URL whose user is not the migration role, and changes nothing (the admin or runtime must not own the tables)", async () => {
    let called = false;
    for (const wrong of [adminUrl, runtimeUrl, erasureUrl]) {
      const { io, lines } = capture();
      const code = await runMigrate(
        { io, env: { MIGRATION_DATABASE_URL: wrong } },
        {
          migrateDatabase: async () => {
            called = true;
            return ok();
          },
        },
      );
      expect(code).toBe(EXIT_CONFIG);
      expect(lines.join("\n")).toContain(`must use the user ${ROLE_NAMES.migration}`);
      expectNoSecrets(lines.join("\n"));
    }
    expect(called).toBe(false);
  });

  it("a failure prints no URL and no password, even when the error carries them", async () => {
    const { io, lines } = capture();
    const code = await runMigrate(
      { io, env: fullEnv },
      {
        migrateDatabase: async () => {
          throw Object.assign(
            new Error(`connect failed for ${migrationUrl} with password ${MIGRATION_PASSWORD}`),
            { code: "28P01" },
          );
        },
      },
    );
    expect(code).toBe(EXIT_FAILURE);
    const text = lines.join("\n");
    expect(text).toContain("failed");
    expect(text).toContain("28P01");
    expect(text).toContain("[redacted]");
    expectNoSecrets(text);
  });
});

describe("ops bootstrap", () => {
  const ok = async () => ({
    database: "db",
    roles: [
      { kind: "runtime" as const, name: ROLE_NAMES.runtime, created: true },
      { kind: "migration" as const, name: ROLE_NAMES.migration, created: false },
      { kind: "erasure" as const, name: ROLE_NAMES.erasure, created: true },
    ],
  });

  it("passes the four URLs to the database function and prints role names, never a URL or a password", async () => {
    const { io, lines } = capture();
    const received: BootstrapOptions[] = [];
    const code = await runBootstrap(
      { io, env: fullEnv },
      {
        bootstrapRoles: async (options) => {
          received.push(options);
          return ok();
        },
      },
    );
    expect(code).toBe(EXIT_OK);
    expect(received).toEqual([{ adminUrl, runtimeUrl, migrationUrl, erasureUrl }]);
    const text = lines.join("\n");
    expect(text).toContain(`role ${ROLE_NAMES.runtime} created`);
    expect(text).toContain(`role ${ROLE_NAMES.migration} already existed`);
    expectNoSecrets(text);
  });

  it("exits 78 and names the variable when any of the four URLs is missing", async () => {
    for (const missing of Object.keys(fullEnv)) {
      const env: Record<string, string> = { ...fullEnv };
      delete env[missing];
      const { io, lines } = capture();
      const code = await runBootstrap({ io, env }, { bootstrapRoles: ok });
      expect(code, missing).toBe(EXIT_CONFIG);
      expect(lines.join("\n"), missing).toContain(missing);
      expectNoSecrets(lines.join("\n"));
    }
  });

  it("refuses a role URL whose user is not the fixed role name, and changes nothing", async () => {
    let called = false;
    const bootstrapRoles = async () => {
      called = true;
      return ok();
    };
    for (const [variable, wrong] of [
      ["RUNTIME_DATABASE_URL", `postgres://someone_else:${RUNTIME_PASSWORD}@127.0.0.1:5432/db`],
      ["MIGRATION_DATABASE_URL", adminUrl],
      ["ERASURE_DATABASE_URL", runtimeUrl],
    ] as const) {
      const { io, lines } = capture();
      const code = await runBootstrap(
        { io, env: { ...fullEnv, [variable]: wrong } },
        { bootstrapRoles },
      );
      expect(code, variable).toBe(EXIT_CONFIG);
      expect(lines.join("\n")).toContain(variable);
      expectNoSecrets(lines.join("\n"));
    }
    expect(called).toBe(false);
  });

  it("a failure prints no URL and no password, even when the error carries all of them", async () => {
    const { io, lines } = capture();
    const code = await runBootstrap(
      { io, env: fullEnv },
      {
        bootstrapRoles: async () => {
          throw new Error(`could not connect: ${ALL_SECRETS.join(" | ")}`);
        },
      },
    );
    expect(code).toBe(EXIT_FAILURE);
    const text = lines.join("\n");
    expect(text).toContain("failed");
    expectNoSecrets(text);
  });
});

describe("redaction helpers", () => {
  it("secretsOf collects the URL and the password inside it, in both raw and decoded form", () => {
    const plain = `p@${token()}`; // the "@" makes the raw (percent-encoded) and the decoded form differ
    const encoded = encodeURIComponent(plain);
    const url = `postgres://u:${encoded}@h/db`;
    const secrets = secretsOf({ X: url }, ["X"]);
    expect(encoded).not.toBe(plain); // control: the two forms really differ
    expect(secrets).toContain(url);
    expect(secrets).toContain(encoded);
    expect(secrets).toContain(plain);
  });

  it("redact removes the longest secret first, so a URL goes before the password inside it", () => {
    const longer = `longer-${token()}`;
    const url = `postgres://u:${longer}@h/db`;
    expect(redact(`x ${url} y`, [longer, url])).toBe("x [redacted] y");
  });

  it("does not redact a very short secret: it would mangle ordinary words", () => {
    const short = randomBytes(1).toString("hex"); // always 2 characters, below the minimum of 4
    expect(short).toHaveLength(2);
    expect(secretsOf({ X: `postgres://u:${short}@h/db` }, ["X"])).not.toContain(short);
  });

  // Going-public stop 5: the migrate command's output is in a public Actions log.
  describe("the server's host name and address", () => {
    const host = `ep-${token()}-pooler.eu.example.test`;
    const endpoint = host.split("-pooler")[0]!;
    const secrets = secretsOf({ X: `postgres://u:${token()}@${host}/db?sslmode=verify-full` }, [
      "X",
    ]);

    it.each([
      `getaddrinfo ENOTFOUND ${host}`,
      `the requested endpoint could not be found: ${endpoint}`,
    ])("the host name is cut out (%#)", (message) => {
      const text = describeFailure(new Error(message), secrets);
      expect(text).toContain("[redacted]");
      expect(text).not.toContain(endpoint);
      expect(text).not.toContain("example.test"); // the region in the rest of the name goes too
      // Control: without the secrets the same line would show it.
      expect(describeFailure(new Error(message), [])).toContain(endpoint);
    });

    it.each([
      ["connect ETIMEDOUT 203.0.113.7:5432", "connect ETIMEDOUT [address]:5432"],
      ["connect ENETUNREACH 2001:db8:a::7:5432 - Local", "connect ENETUNREACH [address] - Local"],
      ['no pg_hba.conf entry for host "203.0.113.7"', 'no pg_hba.conf entry for host "[address]"'],
      ["connect ETIMEDOUT ::ffff:203.0.113.7", "connect ETIMEDOUT [address]"],
    ])("an address is cut out: %s", (message, expected) => {
      expect(describeFailure(new Error(message), [])).toBe(`Error: ${expected}`);
    });

    it("control: this machine's address, a version and a schema-qualified name stay readable", () => {
      for (const message of [
        "connect ECONNREFUSED 127.0.0.1:5432",
        "connect ECONNREFUSED ::1",
        "pg-boss 12.38.0 schema 37",
        "permission denied for table audit_logs::text",
      ]) {
        expect(describeFailure(new Error(message), [])).toBe(`Error: ${message}`);
      }
      const local = secretsOf({ X: "postgres://u@localhost/db" }, ["X"]);
      expect(local).not.toContain("localhost");
    });
  });

  it("describeFailure shows the name and the PostgreSQL code, never the stack, and tolerates a non-Error", () => {
    const error = Object.assign(new Error("boom"), { code: "42501" });
    expect(describeFailure(error, [])).toBe("Error (42501): boom");
    expect(describeFailure("string", [])).toContain("not an Error");
  });
});
