import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  dbSrcFiles,
  importSpecifiers,
  scanAllDbSrcImports,
  scanDbSrcImports,
  whyNotAllowed,
} from "../src/policy/db-src-imports.js";

// Data foundation sub-step 7: nothing under packages/db/src imports from tools, from test, or from a test framework
// (see tools/src/policy/db-src-imports.ts for the reason). Every form has violating samples that must be flagged and
// legitimate ones that must not (the controls), the real tree must be clean, and a real source file copied with a
// violation added must be flagged. The samples are in-memory strings: nothing violating exists in the repository.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const real = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
const FROM = "packages/db/src/repositories/projects.ts";

describe("the forms of import that are read", () => {
  it("finds every form and its line, and skips comments", () => {
    const source = [
      'import a from "./one.js";', // 1
      'import type { B } from "./two.js";', // 2
      'import "./three.js";', // 3
      'import {\n  c,\n  d,\n} from "./four.js";', // 4 to 7
      'export { e } from "./five.js";', // 8
      'export * from "./six.js";', // 9
      'export type { F } from "./seven.js";', // 10
      'const g = await import("./eight.js");', // 11
      'const h = require("./nine.js");', // 12
      '// import x from "./commented.js";', // 13
      '/* import y from "./blocked.js"; */', // 14
    ].join("\n");
    const found = importSpecifiers(source).map(({ specifier, line }) => [specifier, line]);
    expect(found).toEqual([
      ["./one.js", 1],
      ["./two.js", 2],
      ["./three.js", 3],
      ["./four.js", 7],
      ["./five.js", 8],
      ["./six.js", 9],
      ["./seven.js", 10],
      ["./eight.js", 11],
      ["./nine.js", 12],
    ]);
  });
});

describe("what a shipped module may not reach", () => {
  it.each([
    ['import { x } from "../../test/support/harness.js";', "reaches into packages/db/test"],
    ['import x from "../../test/support/faulty-pool.js";', "reaches into packages/db/test"],
    ['export * from "../../test/support/kit.js";', "reaches into packages/db/test"],
    ['const m = await import("../../test/support/seed.js");', "reaches into packages/db/test"],
    ['const m = require("../../test/support/seed.js");', "reaches into packages/db/test"],
    ['import "../../test/support/global-setup.js";', "reaches into packages/db/test"],
    ['import { x } from "../../../../tools/src/policy/db-sql-rules.js";', "reaches into tools"],
    ['import { x } from "../../../../apps/ops/src/index.js";', "reaches into apps"],
    ['import { x } from "../../drizzle/meta/_journal.json";', "leaves packages/db/src"],
    ['import { x } from "../../../../../outside.js";', "leaves the repository"],
    ['import { describe } from "vitest";', "names a test framework or a tool package"],
    ['import { x } from "vitest/node";', "names a test framework or a tool package"],
    ['import { x } from "@vitest/spy";', "names a test framework or a tool package"],
    ['import { x } from "@saas/tools";', "names a test framework or a tool package"],
    ['import { x } from "@saas/ops";', "names a test framework or a tool package"],
    ['import { x } from "../..\\test\\support\\harness.js";', "reaches into packages/db/test"],
  ])("flags %s", (source, reason) => {
    const findings = scanDbSrcImports(FROM, source);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.reason).toContain(reason);
  });

  it.each([
    'import { and, eq } from "drizzle-orm";',
    'import { drizzle } from "drizzle-orm/node-postgres";',
    'import pg from "pg";',
    'import { ROLES } from "@saas/shared";',
    'import path from "node:path";',
    'import { isUuid } from "../guards.js";',
    'import type { Tx } from "../handle.js";',
    'import { projects } from "../schema/tables.js";',
    'import { x } from "./sibling.js";',
    'export { y } from "../models.js";',
    'const m = await import("../models.js");',
    '// import { x } from "../../test/support/harness.js";',
    '/* import { x } from "vitest"; */',
    'const text = "see ../../test/support/harness.js";',
  ])("does not flag %s", (source) => {
    expect(scanDbSrcImports(FROM, source)).toEqual([]);
  });

  it("resolves a path against the importing file, so the same specifier means two things from two folders", () => {
    // From packages/db/src/x.ts, "../test/x.js" is packages/db/test; from packages/db/src/a/b.ts it is packages/db/src/test.
    expect(whyNotAllowed("packages/db/src/x.ts", "../test/x.js")).toContain("packages/db/test");
    expect(whyNotAllowed("packages/db/src/a/b.ts", "../test/x.js")).toBeUndefined();
  });
});

// Which files "import something": a line that starts with import or export and reaches `from "..."` before the first
// semicolon. The first version of this test ended at the bare word `from`, which also matches `Buffer.from(value)` in the
// first statement after an `export` (auth step, stop 1b: packages/db/src/auth-input.ts has no import at all and was
// reported as a file whose imports the scan could not read). A real import names its module as a string, so the pattern
// now requires one. The four tests below are its controls.
const IMPORTS_SOMETHING = /^\s*(?:import|export)\b[^;]*\bfrom\s*["']/m;

describe("the detector of files that import something", () => {
  it.each([
    'import a from "b";',
    'import {\n  a,\n  b,\n} from "./x.js";',
    'export { x } from "./y.js";',
    'export type { T } from "./t.js";',
    "import type { A } from 'z';",
  ])("matches a real import or re-export: %j", (text) => {
    expect(IMPORTS_SOMETHING.test(text)).toBe(true);
  });

  it.each([
    "export function f() {\n  return Buffer.from(v);\n}",
    "export const a = Array.from(x);\n",
    "// import a from here\nconst b = 1;",
    "export class E extends Error {}\nconst from = 1;",
  ])("does not match code that only contains the word from: %j", (text) => {
    expect(IMPORTS_SOMETHING.test(text)).toBe(false);
  });

  it("the file that exposed the first version has no import, and the new pattern says so (the real file)", () => {
    expect(IMPORTS_SOMETHING.test(real("packages/db/src/auth-input.ts"))).toBe(false);
    expect(
      /^\s*(?:import|export)\b[^;]*\bfrom\b/m.test(real("packages/db/src/auth-input.ts")),
    ).toBe(true); // the old pattern's mistake
  });
});

describe("the real tree", () => {
  it("is clean", () => {
    expect(scanAllDbSrcImports(repoRoot)).toEqual([]);
  });

  it("is read from a real list of files (so an empty list cannot pass)", () => {
    const files = dbSrcFiles(repoRoot);
    expect(files.length).toBeGreaterThan(15);
    for (const expected of [
      "packages/db/src/index.ts",
      "packages/db/src/database.ts",
      "packages/db/src/context.ts",
      "packages/db/src/repositories/projects.ts",
      "packages/db/src/jobs/enqueue.ts",
      "packages/db/src/roles/bootstrap.ts",
    ]) {
      expect(files).toContain(expected);
    }
  });

  it("every file has its imports found: the scan reads something from each file that imports", () => {
    const withImports = dbSrcFiles(repoRoot).filter((file) => IMPORTS_SOMETHING.test(real(file)));
    expect(withImports.length).toBeGreaterThan(10);
    for (const file of withImports)
      expect(importSpecifiers(real(file)).length, file).toBeGreaterThan(0);
  });

  // The same violation, written as the right relative path for each of two real files at different depths.
  const target = {
    test: "packages/db/test/support/harness.js",
    tools: "tools/src/policy/db-sql-rules.js",
    seed: "packages/db/test/support/seed.js",
  };
  const relative = (file: string, to: string) => path.posix.relative(path.posix.dirname(file), to);

  it.each([
    [
      "an import of test support",
      (file: string) => `import { x } from "${relative(file, target.test)}";`,
      "reaches into packages/db/test",
    ],
    [
      "an import of tools",
      (file: string) => `import { x } from "${relative(file, target.tools)}";`,
      "reaches into tools",
    ],
    [
      "an import of vitest",
      () => 'import { describe } from "vitest";',
      "names a test framework or a tool package",
    ],
    [
      "a lazy import of test support",
      (file: string) => `export const lazy = () => import("${relative(file, target.seed)}");`,
      "reaches into packages/db/test",
    ],
  ])("a real source file copied with %s added is flagged, at any depth", (_name, added, reason) => {
    for (const file of [
      "packages/db/src/database.ts",
      "packages/db/src/repositories/projects.ts",
    ]) {
      const findings = scanDbSrcImports(
        file,
        `${real(file)}
${added(file)}
`,
      );
      expect(findings, file).toHaveLength(1);
      expect(findings[0]!.reason).toContain(reason);
    }
  });
});
