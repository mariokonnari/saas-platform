import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Register row 30 (audit foundation stop 7): the audit erasure deletes personal snapshots under the erasure role, and
// `ops erasure` is its only caller: never an API route, never a job (ADR 0010 "Erasure path"). This scan reads every
// source file of every workspace (tests aside: they call it on clones) and lists the files that name its function or
// import the module. The module itself, the ops entry that re-exports it and the ops command are the whole list. A
// text scan, like the other scans of this repository: a name built from parts would pass it, and the import boundary
// (`boundary:db-ops`: only apps/ops imports `@saas/db/ops`) is the second guard.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const NAMES = /\beraseAuditSubjects\b|audit-erasure(?:\.js)?["']/;
const ALLOWED = [
  "apps/ops/src/commands/erasure.ts",
  "packages/db/src/audit-erasure.ts",
  "packages/db/src/ops.ts",
];

/** Every .ts and .tsx file under apps/<x>/src and packages/<x>/src, tests excluded, as repository-relative paths. */
function sourceFiles(): string[] {
  const files: string[] = [];
  for (const group of ["apps", "packages"]) {
    for (const workspace of readdirSync(path.join(repoRoot, group))) {
      const src = path.join(repoRoot, group, workspace, "src");
      let entries: string[];
      try {
        entries = readdirSync(src, { recursive: true, encoding: "utf8" });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
        files.push(path.posix.join(group, workspace, "src", entry.split(path.sep).join("/")));
      }
    }
  }
  return files.sort();
}

export const erasureCallers = (files: readonly string[], read: (file: string) => string) =>
  files.filter((file) => NAMES.test(read(file)));

describe("register row 30: who may call the audit erasure", () => {
  const files = sourceFiles();
  const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");

  it("the scan reads the source of every workspace (so an empty list cannot pass)", () => {
    expect(files.length).toBeGreaterThan(80);
    for (const expected of [
      "apps/api/src/app.ts",
      "apps/worker/src/main.ts",
      "apps/ops/src/cli.ts",
      "packages/db/src/index.ts",
    ]) {
      expect(files).toContain(expected);
    }
  });

  it("only the module, the ops entry and the ops erasure command name it", () => {
    expect(erasureCallers(files, read)).toEqual(ALLOWED);
  });

  it("CONTROL: an API file, a worker file or another ops command that calls it, or imports the module, is reported", () => {
    const fake = (target: string, text: string) => (file: string) =>
      file === target ? text : read(file);
    for (const target of [
      "apps/api/src/app.ts",
      "apps/worker/src/main.ts",
      "apps/ops/src/commands/migrate.ts",
    ]) {
      expect(
        erasureCallers(
          files,
          fake(target, "await eraseAuditSubjects({ connectionString, userId })"),
        ),
      ).toContain(target);
    }
    expect(
      erasureCallers(
        files,
        fake("apps/worker/src/main.ts", 'import { x } from "../../db/src/audit-erasure.js";'),
      ),
    ).toContain("apps/worker/src/main.ts");
    expect(
      erasureCallers(files, fake("apps/worker/src/main.ts", "const eraseAuditSubjectsLater = 1;")),
    ).not.toContain("apps/worker/src/main.ts");
  });
});
