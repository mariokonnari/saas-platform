import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { stripComments } from "./db-scoped-layer.js";

// Two rules of packages/core (jobs-and-email sub-step 4; ADR 0007 amendment of 2026-11-02, note N145), as text scans. They
// are the SECOND guard behind the lint tags `boundary:core-isolation`, `boundary:core-users` and `server:no-console`:
// lint reads the syntax of one file under its own configuration, and a mutation of that configuration could switch a rule
// off without anyone noticing; these scans read the files and the manifest themselves.
//
//   isolation   packages/core imports nothing from packages/db or from an app: not by package name (`@saas/db`, `@saas/api`,
//               `@saas/worker`, `@saas/ops`, `@saas/web`), not by a relative path into packages/db or apps/, and its
//               package.json lists none of them as a dependency. Domain logic does not belong in it.
//   console     no `console.log` (or info, debug, warn, trace, dir, table) in apps/api/src, apps/worker/src or
//               packages/core/src: a line is written with the logger, which redacts. `console.error` is allowed in the
//               `main.ts` of an app only, for the environment failure that happens before a logger can exist.
//
// Comments are removed first. What a text scan cannot see: a specifier built at run time, and an alias of `console`
// (`const c = console; c.log()`); the lint rules and pnpm's strict resolution are the other guards for those.

export type CoreRule = "isolation" | "console";

export interface CoreFinding {
  file: string;
  line: number;
  rule: CoreRule;
  text: string;
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** The module specifiers a file imports: static, `export ... from`, `import()`, `require()` and `import x = require()`. */
export function importSpecifiers(source: string): { specifier: string; index: number }[] {
  const code = stripComments(source);
  const found: { specifier: string; index: number }[] = [];
  const patterns = [
    /\bfrom\s*["'`]([^"'`]+)["'`]/g,
    /\bimport\s*["'`]([^"'`]+)["'`]/g,
    /\bimport\s*\(\s*["'`]([^"'`]+)["'`]/g,
    /\brequire\s*\(\s*["'`]([^"'`]+)["'`]/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern))
      found.push({ specifier: match[1]!, index: match.index });
  }
  return found.sort((a, b) => a.index - b.index);
}

/** True when a specifier reaches the data layer or an app, by name or by a path. */
export function reachesDbOrApp(specifier: string): boolean {
  return (
    /^@saas\/(?:db|api|worker|ops|web)(?:\/|$)/.test(specifier) ||
    /(?:^|[\\/])node_modules[\\/]@saas[\\/](?:db|api|worker|ops|web)(?:[\\/]|$)/.test(specifier) ||
    /(?:^|[\\/])(?:packages[\\/]db|apps[\\/](?:api|worker|ops|web))(?:[\\/]|$)/.test(specifier)
  );
}

export function scanCoreIsolation(file: string, source: string): CoreFinding[] {
  return importSpecifiers(source)
    .filter(({ specifier }) => reachesDbOrApp(specifier))
    .map(({ specifier, index }) => ({
      file,
      line: lineOf(stripComments(source), index),
      rule: "isolation",
      text: specifier,
    }));
}

// `(?<![\w$.])` keeps `other.console.log` (a property that happens to be called console) out of the match.
const CONSOLE_CALL =
  /(?<![\w$.])console\s*(?:\?\.|\.)\s*(?:log|info|debug|warn|trace|dir|table)\b|(?<![\w$.])console\s*(?:\?\.)?\s*\[\s*["'`](?:log|info|debug|warn|trace|dir|table)["'`]\s*\]/g;
const CONSOLE_ERROR = /(?<![\w$.])console\s*(?:\?\.|\.)\s*error\b/g;

/** `file` is repository-relative with forward slashes. `console.error` is legal only in an app's `src/main.ts`. */
export function scanConsole(file: string, source: string): CoreFinding[] {
  const code = stripComments(source);
  const findings = [...code.matchAll(CONSOLE_CALL)].map((match) => ({
    file,
    line: lineOf(code, match.index),
    rule: "console" as const,
    text: match[0],
  }));
  if (!/^apps\/(?:api|worker)\/src\/main\.ts$/.test(file)) {
    for (const match of code.matchAll(CONSOLE_ERROR)) {
      findings.push({ file, line: lineOf(code, match.index), rule: "console", text: match[0] });
    }
  }
  return findings;
}

/** What is wrong with the manifest of packages/core: a dependency on the data layer or on an app. */
export function coreManifestProblems(manifest: {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}): string[] {
  return ["dependencies", "devDependencies", "peerDependencies"].flatMap((field) =>
    Object.keys((manifest as Record<string, Record<string, string> | undefined>)[field] ?? {})
      .filter((name) => reachesDbOrApp(name))
      .map((name) => `${field} lists ${name}`),
  );
}

export function listTs(repoRoot: string, dir: string): string[] {
  return readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? entry.name === "node_modules" || entry.name === "dist"
        ? []
        : listTs(repoRoot, `${dir}/${entry.name}`)
      : /\.tsx?$/.test(entry.name)
        ? [`${dir}/${entry.name}`]
        : [],
  );
}

/** The files each rule reads, repository-relative. */
export function coreScanFiles(repoRoot: string): { isolation: string[]; console: string[] } {
  const core = [
    ...listTs(repoRoot, "packages/core/src"),
    ...listTs(repoRoot, "packages/core/test"),
  ];
  return {
    isolation: core,
    console: [
      ...listTs(repoRoot, "apps/api/src"),
      ...listTs(repoRoot, "apps/worker/src"),
      ...listTs(repoRoot, "packages/core/src"),
    ],
  };
}

export function scanCore(repoRoot: string): CoreFinding[] {
  const files = coreScanFiles(repoRoot);
  const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
  return [
    ...files.isolation.flatMap((file) => scanCoreIsolation(file, read(file))),
    ...files.console.flatMap((file) => scanConsole(file, read(file))),
  ];
}

/**
 * The password length bounds are defined once, in packages/shared (auth stop 3a, item 7, note N212). What is wrong if packages/core
 * defines a number of its own again: a constant of that name in any file of `src`, or the literals 12 or 128 in the policy, which
 * must read the shared constants. What a text scan cannot see: the number under another name, or computed (`6 * 2`).
 */
export function passwordBoundsProblems(
  files: readonly { file: string; source: string }[],
): string[] {
  const problems: string[] = [];
  for (const { file, source } of files) {
    const code = stripComments(source);
    if (/\b(?:const|let|var)\s+PASSWORD_M(?:IN|AX)_CODE_POINTS\b/.test(code)) {
      problems.push(`${file} defines a password length bound of its own`);
    }
    if (file.endsWith("/password/policy.ts")) {
      if (/(?<![\w.])(?:12|128)(?![\w.])/.test(code)) {
        problems.push(`${file} writes a password length bound as a number`);
      }
      if (!/\bPASSWORD_MIN_CODE_POINTS\b[^;]*\bfrom\s*["']@saas\/shared["']/.test(code)) {
        problems.push(`${file} does not import the length bounds from @saas/shared`);
      }
    }
  }
  return problems;
}

/** The source files of packages/core, for `passwordBoundsProblems`. Tests are left out: a test may write the numbers. */
export function coreSourceFiles(repoRoot: string): { file: string; source: string }[] {
  return listTs(repoRoot, "packages/core/src")
    .filter((file) => !/\.test\.tsx?$/.test(file))
    .map((file) => ({ file, source: readFileSync(path.join(repoRoot, file), "utf8") }));
}
