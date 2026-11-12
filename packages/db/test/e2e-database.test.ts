import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { databaseExists } from "./support/harness.js";
import { requireBuiltOps } from "./support/ops-cli.js";

// The database of the real-browser suite (auth stop 8a, test/support/e2e-database.ts), run as the suite runs it: the COMPILED file, as a
// child process. It must make a database of its own with the real migrations, hand out only the runtime role's URL, and drop exactly what
// it made; a drop for a run id that is not one is refused.

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "../dist/test/support/e2e-database.js");

function run(args: string[]) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: process.env,
    timeout: 120_000,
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
