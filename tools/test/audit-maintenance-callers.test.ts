import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Register row 29 (audit foundation stop 3): the audit partition-maintenance module runs DDL under the migration role,
// and `ops audit-partitions` and `ops migrate` are its only callers. This scan reads every source file of every
// workspace (tests aside: they may call it, on clones) and lists the files that name one of its functions or import the
// module. The module itself, the ops entry that re-exports it, `migrate.ts` (the create-ahead of ops migrate) and the
// ops command are the whole list. A text scan, like the other scans of this repository: a name built from parts would
// pass it, and the import boundary (`boundary:db-ops`: only apps/ops imports `@saas/db/ops`) is the second guard.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const NAMES =
  /\b(?:maintainAuditPartitions|auditPartitionStatus|repairAuditDefault|createAuditPartitionsAhead)\b|audit-maintenance(?:\.js)?["']/;
const ALLOWED = [
  "apps/ops/src/commands/audit-partitions.ts",
  "packages/db/src/audit-maintenance.ts",
  "packages/db/src/migrate.ts",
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

export const callers = (files: readonly string[], read: (file: string) => string) =>
  files.filter((file) => NAMES.test(read(file)));

describe("register row 29: who may call the audit partition maintenance", () => {
  const files = sourceFiles();
  const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");

  it("the scan reads the source of every workspace (so an empty list cannot pass)", () => {
    expect(files.length).toBeGreaterThan(80);
    for (const expected of [
      "apps/api/src/app.ts",
      "apps/worker/src/main.ts",
      "packages/db/src/index.ts",
    ]) {
      expect(files).toContain(expected);
    }
  });

  it("only the module, the ops entry, migrate.ts and the ops command name its functions", () => {
    expect(callers(files, read)).toEqual(ALLOWED);
  });

  it("CONTROL: a worker file that calls it, or imports the module, is reported", () => {
    const fake = (text: string) => (file: string) =>
      file === "apps/worker/src/main.ts" ? text : read(file);
    expect(callers(files, fake("await maintainAuditPartitions({ connectionString })"))).toContain(
      "apps/worker/src/main.ts",
    );
    expect(
      callers(files, fake('import { x } from "../../db/src/audit-maintenance.js";')),
    ).toContain("apps/worker/src/main.ts");
    expect(callers(files, fake("const maintainAuditPartitionsLater = 1;"))).not.toContain(
      "apps/worker/src/main.ts",
    );
  });
});
