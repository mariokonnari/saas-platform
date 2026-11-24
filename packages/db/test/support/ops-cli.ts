import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { adminUrl, urlForDatabase } from "./database.js";

// Test support: runs the REAL `ops` command line, the same program an operator runs (decision D4 of step c2).
// A test that spawns it needs it built, and built from the current sources, or it would test yesterday's
// code. `requireBuiltOps()` refuses to go on, with the command that fixes it, when TypeScript itself says that
// apps/ops, packages/db or packages/shared (the projects it is built from) are out of date.
//
// It asks `tsc -b --dry --verbose` and does not compare file times. A first version compared each source
// file's mtime with its compiled file's, and it cried wolf: a source touched without a change (a formatter, a
// branch switch) is newer than its output forever, because `tsc -b` re-emits only what changed and so no
// build can fix it. `tsc -b` compares the inputs with `.tsbuildinfo`, which is the rule `pnpm build` satisfies.

// The repository root: the first folder above this file that holds pnpm-workspace.yaml, as database.ts finds it. A fixed "../../../.."
// was right from test/support only; the browser suite runs the COMPILED copy in dist/test/support (auth stop 8a, e2e-database.ts).
function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`pnpm-workspace.yaml not found above ${import.meta.url}`);
    dir = parent;
  }
  return dir;
}
const repoRoot = findRepoRoot();
export const OPS_ENTRY = path.join(repoRoot, "apps", "ops", "dist", "src", "main.js");
const OPS_TSCONFIG = path.join(repoRoot, "apps", "ops", "tsconfig.json");
const TSC = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

/**
 * Why `tsc -b` would rebuild the project of `tsconfig` or one it references, one line each, or an empty list
 * when everything is up to date. Nothing is built, written or touched.
 */
export function buildProblems(tsconfig: string): string[] {
  const run = spawnSync(process.execPath, [TSC, "-b", tsconfig, "--dry", "--verbose"], {
    cwd: path.dirname(tsconfig),
    encoding: "utf8",
  });
  if (run.error || run.status !== 0) {
    const why = run.error?.message ?? (run.stderr || run.stdout || "no output");
    return [
      `tsc could not check ${path.basename(path.dirname(tsconfig))}: ${why.trim().slice(0, 300)}`,
    ];
  }
  return run.stdout
    .split(String.fromCharCode(10))
    .map((line) => line.replace(/^\d\d:\d\d:\d\d - /, "").trim())
    .filter((line) => /is out of date|would build/.test(line));
}

/** The entry point of each project the ops command is built from. */
const BUILT_ENTRIES = [
  OPS_ENTRY,
  path.join(repoRoot, "packages", "db", "dist", "src", "index.js"),
  path.join(repoRoot, "packages", "shared", "dist", "index.js"),
];

/**
 * The files of the list that do not exist. `tsc -b` does not notice a deleted compiled file while its build
 * info survives, so the guard also checks that each entry point is there.
 */
export function missingFiles(files: string[]): string[] {
  return files.filter((file) => !existsSync(file));
}

export interface BuildGuardTarget {
  /** The compiled entry points that must exist. Defaults to those of apps/ops, packages/db and packages/shared. */
  entries?: string[];
  /** The tsconfig that `tsc -b --dry` checks. Defaults to apps/ops, which references the other two. */
  tsconfig?: string;
}

/**
 * Throws unless apps/ops and the projects it is built from are current. The target is a parameter so that the
 * guard itself can be tested on a throwaway project; the defaults are the real ones.
 */
export function requireBuiltOps({
  entries = BUILT_ENTRIES,
  tsconfig = OPS_TSCONFIG,
}: BuildGuardTarget = {}): void {
  const fix = "Run `pnpm build` from the repository root (`pnpm test` does it for you).";
  const missing = missingFiles(entries);
  if (missing.length > 0) {
    throw new Error(
      `apps/ops is not built: ${missing.map((file) => path.relative(repoRoot, file)).join(", ")} is missing. ${fix}`,
    );
  }
  const problems = buildProblems(tsconfig);
  if (problems.length > 0) {
    throw new Error(`the build of apps/ops is out of date (${problems[0]}). ${fix}`);
  }
}

export interface OpsResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const CREDENTIAL_VARIABLES = [
  "ADMIN_DATABASE_URL",
  "RUNTIME_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ERASURE_DATABASE_URL",
];

/**
 * Runs `ops <args>` as a child process. The child gets the current environment WITHOUT the four credentials,
 * plus exactly the variables given, so a command can only read what the test hands it.
 */
export function runOps(
  args: string[],
  env: Record<string, string>,
  timeoutMs = 120_000,
  /** Written to the child's standard input, then closed (`ops erasure --email-stdin`). Without it the input is ignored. */
  stdin?: string,
): Promise<OpsResult> {
  requireBuiltOps();
  const childEnv: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1" };
  for (const name of CREDENTIAL_VARIABLES) delete childEnv[name];
  Object.assign(childEnv, env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [OPS_ENTRY, ...args], {
      cwd: repoRoot,
      env: childEnv as NodeJS.ProcessEnv,
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (stdin !== undefined) child.stdin!.end(stdin);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`ops ${args.join(" ")} did not finish within ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** The three role URLs of the environment, pointed at one database. They are the values of `.env`, or of CI. */
export function roleUrlsFor(database: string): {
  runtime: string;
  migration: string;
  erasure: string;
} {
  adminUrl(); // loads .env when the environment holds nothing yet, and explains what is missing
  const read = (name: string) => {
    const value = process.env[name];
    if (!value) {
      throw new Error(
        `${name} is not set. Copy the four database URLs of .env.example into your .env (see docs/local-development.md). These tests do not skip.`,
      );
    }
    return urlForDatabase(database, value);
  };
  return {
    runtime: read("RUNTIME_DATABASE_URL"),
    migration: read("MIGRATION_DATABASE_URL"),
    erasure: read("ERASURE_DATABASE_URL"),
  };
}
