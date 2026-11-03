import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// `pnpm -r run test` silently skips a workspace that has no `test` script, so a new workspace could
// escape the test run without anyone noticing. This test makes that impossible (b3: "Vitest in every
// workspace", and the root test script no longer uses --if-present).

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

function workspaceDirs(): string[] {
  const globbed = ["apps", "packages"].flatMap((parent) =>
    readdirSync(path.join(repoRoot, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
      .map((entry) => `${parent}/${entry.name}`),
  );
  return [...globbed, "tools"].sort();
}

describe("every workspace is covered by the root test script", () => {
  it("finds the workspaces", () => {
    expect(workspaceDirs()).toEqual([
      "apps/api",
      "apps/ops",
      "apps/web",
      "apps/worker",
      "packages/core",
      "packages/db",
      "packages/shared",
      "tools",
    ]);
  });

  it.each(workspaceDirs())("%s has a test script and a Vitest config", (dir) => {
    const manifest = JSON.parse(readFileSync(path.join(repoRoot, dir, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(manifest.scripts?.["test"], `${dir}/package.json scripts.test`).toBe("vitest run");
    expect(
      existsSync(path.join(repoRoot, dir, "vitest.config.ts")),
      `${dir}/vitest.config.ts`,
    ).toBe(true);
  });

  // Note N20, turned off in the data foundation: a workspace with no test must fail, not pass vacuously.
  it.each(workspaceDirs())("%s has at least one test file under src or test", (dir) => {
    const tests = ["src", "test"].flatMap((folder) => {
      const root = path.join(repoRoot, dir, folder);
      if (!existsSync(root)) return [];
      return readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.test\.tsx?$/.test(entry.name))
        .map((entry) => entry.name);
    });
    expect(tests.length, `${dir} has no test file`).toBeGreaterThan(0);
  });

  it("the shared Vitest configuration does not pass a run that found no tests", async () => {
    const { workspaceVitestConfig } = (await import(path.join(repoRoot, "vitest.base.ts"))) as {
      workspaceVitestConfig: (name: string) => { test?: { passWithNoTests?: boolean } };
    };
    expect(workspaceVitestConfig("any").test?.passWithNoTests).toBe(false);
  });
});
