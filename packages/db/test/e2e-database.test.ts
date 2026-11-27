import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { urlForDatabase } from "./support/database.js";
import { databaseExists } from "./support/harness.js";
import { requireBuiltOps } from "./support/ops-cli.js";

// The database of the real-browser suite (auth stop 8a, test/support/e2e-database.ts), run as the suite runs it: the COMPILED file, as a
// child process. It must make a database of its own with the real migrations, hand out only the runtime role's URL, and drop exactly what
// it made; a drop for a run id that is not one is refused.

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "../dist/test/support/e2e-database.js");

function run(args: string[], input?: string) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: process.env,
    timeout: 120_000,
    ...(input === undefined ? {} : { input }),
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the e2e database (auth stop 8a)", { timeout: 180_000 }, () => {
  it("create makes a migrated database of its own, prints only the runtime URL, and drop removes it and its template", async () => {
    requireBuiltOps();
    const created = run(["create"]);
    expect(created.stderr).toBe("");
    expect(created.code).toBe(0);
    const out = JSON.parse(created.stdout) as {
      runId: string;
      database: string;
      runtimeUrl: string;
    };
    try {
      expect(out.database).toMatch(/^saas_test_[a-z0-9]+_[0-9a-f]{6}_[0-9a-f]{8}$/);
      expect(out.database.startsWith(`saas_test_${out.runId}_`)).toBe(true);
      const url = new URL(out.runtimeUrl);
      expect(url.username).toBe("saas_runtime");
      expect(url.pathname).toBe(`/${out.database}`);
      // Only the runtime URL leaves the process: no other role's user name is in the output.
      expect(created.stdout).not.toMatch(/saas_migration|saas_erasure/);
      const client = new pg.Client({ connectionString: out.runtimeUrl });
      await client.connect();
      try {
        const users = await client.query<{ count: string }>("SELECT count(*) AS count FROM users");
        expect(users.rows[0]?.count).toBe("0");
        // The runtime role cannot change the schema (ADR 0008 rule 7), here as everywhere.
        await expect(client.query("CREATE TABLE e2e_probe (id int)")).rejects.toMatchObject({
          code: "42501",
        });
      } finally {
        await client.end();
      }
      expect(await databaseExists(`saas_tpl_${out.runId}`)).toBe(true);
    } finally {
      const dropped = run(["drop", out.runId]);
      expect(dropped.code).toBe(0);
      expect((JSON.parse(dropped.stdout) as { dropped: string[] }).dropped.sort()).toEqual(
        [out.database, `saas_tpl_${out.runId}`].sort(),
      );
    }
    expect(await databaseExists(out.database)).toBe(false);
    expect(await databaseExists(`saas_tpl_${out.runId}`)).toBe(false);
  });

  it("drop refuses what is not a run id (the developer's database name, a pattern), and a bare call prints the usage", () => {
    requireBuiltOps();
    for (const bad of ["saas_dev", "%", "x_y"]) {
      const result = run(["drop", bad]);
      expect(result.code, bad).toBe(1);
      expect(result.stderr).toContain("not a run id");
    }
    const bare = run([]);
    expect(bare.code).toBe(64);
    expect(bare.stderr).toContain("usage");
  });
});

// The housekeeping pull request of the projects step (N396 to N398, N400): the browser suite's account pool and its rate-limit read.
describe("the e2e database's seed and rate-limits commands", { timeout: 180_000 }, () => {
  /** A run-time sentinel (rule 15): it must appear in no output of the command. */
  const sentinel = () => randomBytes(18).toString("base64url");
  const address = () => `pool-${randomBytes(6).toString("hex")}@e2e.example.test`;

  async function withRun(use: (runId: string, admin: pg.Client) => Promise<void>) {
    requireBuiltOps();
    const created = run(["create"]);
    expect(created.code, created.stderr).toBe(0);
    const { runId, database } = JSON.parse(created.stdout) as { runId: string; database: string };
    const admin = new pg.Client({ connectionString: urlForDatabase(database) });
    try {
      await admin.connect();
      await use(runId, admin);
    } finally {
      await admin.end().catch(() => undefined);
      expect(run(["drop", runId]).code).toBe(0);
    }
  }

  it("seed makes verified accounts with an argon2id credential, from standard input, and prints only the count", async () => {
    await withRun(async (runId, admin) => {
      const accounts = [0, 1].map(() => ({
        name: "Pool Person",
        email: address(),
        password: sentinel(),
      }));
      const seeded = run(["seed", runId], JSON.stringify({ accounts }));
      expect(seeded.stderr).toBe("");
      expect(seeded.code).toBe(0);
      expect(seeded.stdout).toBe('{"seeded":2}\n');
      for (const { email, password } of accounts) {
        expect(seeded.stdout.includes(email), "an address in the output").toBe(false);
        expect(seeded.stdout.includes(password), "a password in the output").toBe(false);
      }
      const rows = await admin.query<{ email: string; verified: boolean; hash: string | null }>(
        `SELECT u.email, u.email_verified_at IS NOT NULL AS verified, c.password_hash AS hash
           FROM users u LEFT JOIN user_credentials c ON c.user_id = u.id ORDER BY u.email`,
      );
      expect(rows.rows.map((row) => row.email)).toEqual(accounts.map((a) => a.email).sort());
      for (const row of rows.rows) {
        expect(row.verified).toBe(true);
        expect(row.hash).toMatch(/^\$argon2id\$v=19\$/);
        for (const { password } of accounts) expect(row.hash?.includes(password)).toBe(false);
      }
      // The verify path consumed every token it issued, and no email job was enqueued (nobody needs the link).
      const tokens = await admin.query<{ live: number; consumed: number }>(
        "SELECT count(*) FILTER (WHERE consumed_at IS NULL)::int AS live, count(*) FILTER (WHERE consumed_at IS NOT NULL)::int AS consumed FROM auth_tokens",
      );
      expect(tokens.rows[0]).toEqual({ live: 0, consumed: 2 });
      const jobs = await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'email.send'",
      );
      expect(jobs.rows[0]?.n).toBe(0);

      // An address that is already a verified account is refused, naming the entry and not the address.
      const again = run(["seed", runId], JSON.stringify({ accounts: [accounts[0]] }));
      expect(again.code).toBe(1);
      expect(again.stderr).toBe("e2e-database: seed: account 1 already exists and is verified\n");
      expect(again.stderr.includes(accounts[0]!.email)).toBe(false);
    });
  });

  it("seed refuses a password on the command line, bad input, a password the policy refuses, and a run that is not one", async () => {
    const password = sentinel();
    const onArgv = run(["seed", "x_y", password]);
    expect(onArgv.code).toBe(64);
    expect(onArgv.stderr).toContain("usage");
    expect(onArgv.stderr.includes(password)).toBe(false);

    await withRun(async (runId, admin) => {
      const notJson = run(["seed", runId], "not json");
      expect(notJson.code).toBe(1);
      expect(notJson.stderr).toBe("e2e-database: seed: standard input is not one JSON document\n");

      // The address's local part as the password: the verify route's rule, applied by the API's hasher, which names the entry only.
      const local = sentinel();
      const refused = run(
        ["seed", runId],
        JSON.stringify({
          accounts: [{ name: "P", email: `${local}@e2e.example.test`, password: local }],
        }),
      );
      expect(refused.code).toBe(1);
      expect(refused.stderr).toBe(
        "e2e-database: seed: hash-passwords: account 1: the password was refused or could not be hashed\n",
      );
      expect(`${refused.stdout}${refused.stderr}`.includes(local)).toBe(false);
      const users = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM users");
      expect(users.rows[0]?.n).toBe(0);
    });

    const unknown = run(["seed", "zzzz_000000"], "{}");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toBe(
      "e2e-database: run zzzz_000000 has 0 databases, not the one clone of a suite run\n",
    );
    const notRun = run(["seed", "saas_dev"], "{}");
    expect(notRun.code).toBe(1);
    expect(notRun.stderr).toContain("not a run id");
  });

  it("rate-limits sums the run's counters per bucket over every window, and is empty on a fresh database", async () => {
    await withRun(async (runId, admin) => {
      expect(run(["rate-limits", runId]).stdout).toBe('{"buckets":{}}\n');
      const key = () => randomBytes(32);
      for (const [bucket, offsetSeconds, count] of [
        ["login-address", 0, 4],
        ["login-address", 900, 3],
        ["sign-up-address", 0, 2],
      ] as const) {
        await admin.query(
          "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ($1, $2, now() - make_interval(secs => $3), $4)",
          [bucket, key(), offsetSeconds, count],
        );
      }
      const read = run(["rate-limits", runId]);
      expect(read.code, read.stderr).toBe(0);
      expect(JSON.parse(read.stdout)).toEqual({
        buckets: { "login-address": 7, "sign-up-address": 2 },
      });
    });
  });
});
