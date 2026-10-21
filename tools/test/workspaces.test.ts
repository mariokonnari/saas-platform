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
});
