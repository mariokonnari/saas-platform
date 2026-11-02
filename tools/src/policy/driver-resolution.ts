import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

// Assumption 18 (ADR 0007 rule 1, "pnpm's strict dependency resolution as a second guard"): the lint rule
// stops an app writing `import "pg"`, and this is the guard behind it. An app that does not list the driver
// as a dependency cannot RESOLVE it either, because pnpm links only what a package.json names. It is shown
// by asking Node's own resolver, from inside each workspace, and it fails the day any workspace other than
// packages/db can resolve the driver or the ORM (a dependency added by mistake, or a hoisting setting changed).

/** The packages only `packages/db` may resolve. `drizzle-kit` is a tool, not a runtime import: left out. */
export const DATA_PACKAGES = ["pg", "drizzle-orm"] as const;

/** The one workspace that owns the driver. It is the control: it must resolve both. */
export const DATA_WORKSPACE = "packages/db";

/** `apps/*`, `packages/*` and `tools`, as repository-relative posix paths, sorted. */
export function workspaceDirs(repoRoot: string): string[] {
  const globbed = ["apps", "packages"].flatMap((parent) =>
    readdirSync(path.join(repoRoot, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
      .map((entry) => `${parent}/${entry.name}`),
  );
  return [...globbed, "tools"].sort();
}

/** What a child process runs: exit 0 if the name resolves from the given file, 3 if it is not found. */
const RESOLVE_SCRIPT = [
  'const { createRequire } = require("node:module");',
  "try { createRequire(process.argv[1]).resolve(process.argv[2]); process.exit(0); }",
  "catch (e) {",
  '  process.exit(e.code === "MODULE_NOT_FOUND" ? 3 : e.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ? 0 : 4);',
  "}",
].join("\n");

/**
 * Whether `name` resolves from the folder `dir`, the way `require.resolve` would from a file in it, asked of a
 * fresh `node` process with NO `NODE_PATH` (unless `nodePath` is given). That matters: pnpm's `.bin` shims
 * (vitest, tsc, eslint, drizzle-kit) export `NODE_PATH` with `node_modules/.pnpm/node_modules`, pnpm's hoisted
 * folder, where `pg` and `drizzle-orm` are visible to every package. A resolver called from inside such a
 * process would answer yes for every workspace. The API and the worker run as plain `node dist/src/main.js`.
 */
export function resolvesFrom(dir: string, name: string, nodePath?: string): boolean {
  if (!existsSync(dir)) throw new Error(`not a folder: ${dir}`);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "NODE_PATH") delete env[key];
  if (nodePath !== undefined) env["NODE_PATH"] = nodePath;
  const result = spawnSync(
    process.execPath,
    ["-e", RESOLVE_SCRIPT, path.join(dir, "noop.js"), name],
    { env, encoding: "utf8" },
  );
  if (result.status === 0) return true;
  if (result.status === 3) return false;
  throw new Error(
    `could not ask node whether ${name} resolves from ${dir}: ${result.stderr || String(result.error)}`,
  );
}

export interface ResolutionReport {
  /** `workspace: package` for every workspace other than packages/db that can resolve a data package. */
  leaks: string[];
  /** The data packages that packages/db itself cannot resolve: the control. Empty when the check works. */
  controlMisses: string[];
}

export function checkResolution(repoRoot: string): ResolutionReport {
  const leaks: string[] = [];
  const controlMisses: string[] = [];
  for (const workspace of workspaceDirs(repoRoot)) {
    const dir = path.join(repoRoot, workspace);
    for (const name of DATA_PACKAGES) {
      const found = resolvesFrom(dir, name);
      if (workspace === DATA_WORKSPACE) {
        if (!found) controlMisses.push(name);
      } else if (found) {
        leaks.push(`${workspace}: ${name}`);
      }
    }
  }
  return { leaks, controlMisses };
}
