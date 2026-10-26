import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Register row 20 (step c2): the admin credential (`ADMIN_DATABASE_URL`) can create roles and databases, so
// it must be readable only by `ops bootstrap` and by the test harness. This scan fails if the variable's name
// appears in the production source of any app or package other than the three ops files that are allowed:
// the bootstrap loader, the bootstrap command and the usage text. Two other guards sit beside it and are tested where they live:
// each loader of the API, the worker and the other ops commands drops the variable (their env tests), and
// no message or log prints a URL or a password (apps/ops/test/commands.test.ts).
//
// What it does not see: a name built at run time (`"ADMIN_" + "DATABASE_URL"`), or a read of the variable
// that a different name reaches. A reader of `process.env` as a whole is not caught either. Review catches
// those; the loaders are the design that makes them unnecessary.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const NAME = "ADMIN_DATABASE_URL";
/** The only production files that may name the admin variable, and why. */
const ALLOWED = new Map([
  ["apps/ops/src/env.ts", "the loader of ops bootstrap, the one reader"],
  [
    "apps/ops/src/commands/bootstrap.ts",
    "ops bootstrap itself, which uses what its loader returned",
  ],
  ["apps/ops/src/cli.ts", "the usage text says which credential bootstrap needs"],
]);

interface SourceFile {
  path: string;
  text: string;
}

/** The production TypeScript of every app and package: `src/`, without tests, builds or dependencies. */
function productionSources(): SourceFile[] {
  const files: SourceFile[] = [];
  for (const parent of ["apps", "packages"]) {
    for (const workspace of readdirSync(path.join(repoRoot, parent), { withFileTypes: true })) {
      if (!workspace.isDirectory() || workspace.name === "node_modules") continue;
      const src = path.join(repoRoot, parent, workspace.name, "src");
      let entries;
      try {
        entries = readdirSync(src, { recursive: true, withFileTypes: true });
      } catch {
        continue; // a workspace with no src folder
      }
      for (const entry of entries) {
        if (!entry.isFile() || !/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) continue;
        if (/\.test\.(ts|tsx)$/.test(entry.name)) continue;
        const full = path.join(entry.parentPath, entry.name);
        files.push({
          path: path.relative(repoRoot, full).split(path.sep).join("/"),
          text: readFileSync(full, "utf8"),
        });
      }
    }
  }
  return files;
}

/** Every file that names the admin variable and is not on the allowed list. */
function offenders(files: SourceFile[]): string[] {
  return files
    .filter((file) => file.text.includes(NAME) && !ALLOWED.has(file.path))
    .map((file) => file.path);
}

describe("register row 20: the admin credential is read only where it is allowed", () => {
  const files = productionSources();

  it("scans a real set of files (an empty scan would pass for the wrong reason)", () => {
    const paths = files.map((file) => file.path);
    expect(files.length).toBeGreaterThan(20);
    for (const expected of [
      "apps/api/src/env.ts",
      "apps/worker/src/env.ts",
      "apps/ops/src/env.ts",
      "packages/db/src/migrate.ts",
    ]) {
      expect(paths).toContain(expected);
    }
  });

  it("no production file outside the allowed ones names ADMIN_DATABASE_URL", () => {
    expect(offenders(files)).toEqual([]);
  });

  it("the allowed files really name it, so the allowlist is not stale", () => {
    for (const allowed of ALLOWED.keys()) {
      const file = files.find((entry) => entry.path === allowed);
      expect(file, allowed).toBeDefined();
      expect(file!.text, allowed).toContain(NAME);
    }
  });

  it.each([
    ["the API", "apps/api/src/env.ts"],
    ["the worker", "apps/worker/src/env.ts"],
    ["the web app", "apps/web/src/env.ts"],
    ["another ops command", "apps/ops/src/commands/migrate.ts"],
    ["the data layer", "packages/db/src/migrate.ts"],
    ["the shared package", "packages/shared/src/env.ts"],
  ])("negative control: %s reading the variable is flagged", (_name, file) => {
    const copy = files.filter((entry) => entry.path !== file);
    copy.push({ path: file, text: `const url = process.env.${NAME};` });
    expect(offenders(copy)).toEqual([file]);
  });

  it("negative control: a file outside src is not scanned, so the harness and the docs may name it", () => {
    const copy = [
      ...files,
      { path: "packages/db/test/support/harness.ts", text: `process.env.${NAME}` },
    ];
    // The helper only lists src files, so this entry is a synthetic one: it shows the rule is about paths.
    expect(offenders(copy)).toEqual(["packages/db/test/support/harness.ts"]);
    expect(files.some((entry) => entry.path.includes("/test/"))).toBe(false);
  });
});
