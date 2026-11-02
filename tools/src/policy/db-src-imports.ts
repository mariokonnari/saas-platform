import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { stripComments } from "./db-scoped-layer.js";

// Data foundation sub-step 7: nothing under packages/db/src imports from tools, from test, or from a test framework.
//
// Why it matters. packages/db/src is the code that ships: it is what `@saas/db` exports and what the API, the worker
// and the ops commands run. The tests and their support (`packages/db/test`) hold things that must never be reachable
// from there: a harness that creates databases and drops them, a faulty pool, raw SQL, fixtures. An import from src
// into test would put that in the shipped code, and an import of `vitest` or of `tools` would make production depend
// on the test toolchain. The lint rule `boundary:tools` already bans the package `tools` by name; this scan adds what
// lint cannot say without types: a RELATIVE path that lands in `packages/db/test`, in `tools` or in `apps`, and a
// bare import of a test framework.
//
// What it reads: static imports, `export ... from`, `import()` with a string, and `require()` with a string, after
// comments are removed. What it cannot see: a specifier built at run time, and a path alias (the project has none).

export interface ImportFinding {
  /** Repository-relative path of the file in src, forward slashes. */
  file: string;
  line: number;
  specifier: string;
  /** Why the specifier is not allowed. */
  reason: string;
}

const SRC = "packages/db/src";

const FORMS = [
  // import "x"; import a from "x"; import { a } from "x"; import type { A } from "x"; across lines
  /\bimport\s+[^;"'`]*?\bfrom\s*(["'`])([^"'`]+)\1/g,
  /\bimport\s*(["'`])([^"'`]+)\1/g,
  // export { a } from "x"; export * from "x"; export * as ns from "x"; export type { A } from "x"
  /\bexport\s+[^;"'`]*?\bfrom\s*(["'`])([^"'`]+)\1/g,
  // import("x"), require("x"), import x = require("x")
  /\bimport\s*\(\s*(["'`])([^"'`]+)\1\s*\)/g,
  /\brequire\s*\(\s*(["'`])([^"'`]+)\1\s*\)/g,
];

/** Every module specifier a source file names with a string, with its line. */
export function importSpecifiers(source: string): { specifier: string; line: number }[] {
  const code = stripComments(source);
  const found = new Map<string, { specifier: string; line: number }>();
  for (const form of FORMS) {
    for (const match of code.matchAll(form)) {
      const specifier = match[2]!;
      const at = match.index + match[0].lastIndexOf(specifier);
      found.set(`${at}:${specifier}`, { specifier, line: code.slice(0, at).split("\n").length });
    }
  }
  return [...found.values()].sort((a, b) => a.line - b.line);
}

/** Bare specifiers a shipped module may never name: the test framework and the other workspaces' test or tool code. */
const BANNED_PACKAGE =
  /^(?:vitest(?:\/|$)|@vitest\/|@saas\/(?:tools|ops|api|web|worker)(?:\/|$)|tools(?:\/|$))/;

/** The reason a specifier is not allowed in `file` (a path below packages/db/src), or undefined when it is fine. */
export function whyNotAllowed(file: string, specifier: string): string | undefined {
  if (/^\.{1,2}(?:[\\/]|$)/.test(specifier)) {
    const target = path.posix.normalize(
      path.posix.join(path.posix.dirname(file), specifier.replaceAll("\\", "/")),
    );
    if (target === "packages/db/test" || target.startsWith("packages/db/test/"))
      return "reaches into packages/db/test";
    if (target === "tools" || target.startsWith("tools/")) return "reaches into tools";
    if (target === "apps" || target.startsWith("apps/")) return "reaches into apps";
    if (target.startsWith("../") || target === "..") return "leaves the repository";
    if (!target.startsWith(`${SRC}/`)) return `leaves packages/db/src (lands in ${target})`;
    return undefined;
  }
  if (BANNED_PACKAGE.test(specifier)) return "names a test framework or a tool package";
  return undefined;
}

export function scanDbSrcImports(file: string, source: string): ImportFinding[] {
  return importSpecifiers(source).flatMap(({ specifier, line }) => {
    const reason = whyNotAllowed(file, specifier);
    return reason === undefined ? [] : [{ file, line, specifier, reason }];
  });
}

/** Every .ts file of packages/db/src, as repository-relative paths. */
export function dbSrcFiles(repoRoot: string): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(`${dir}/${entry.name}`)
        : entry.name.endsWith(".ts")
          ? [`${dir}/${entry.name}`]
          : [],
    );
  return walk(SRC);
}

export function scanAllDbSrcImports(repoRoot: string): ImportFinding[] {
  return dbSrcFiles(repoRoot).flatMap((file) =>
    scanDbSrcImports(file, readFileSync(path.join(repoRoot, file), "utf8")),
  );
}
