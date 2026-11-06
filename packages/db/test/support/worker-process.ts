import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildProblems } from "./ops-cli.js";

// Test support: runs the COMPILED worker application (`apps/worker/dist/src/main.js`), the same program a supervisor
// starts, as a child process with exactly the environment a test gives it. Like `runOps`, it refuses to run a build that
// is out of date, with the command that fixes it.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const WORKER_ENTRY = path.join(repoRoot, "apps", "worker", "dist", "src", "main.js");
const WORKER_TSCONFIG = path.join(repoRoot, "apps", "worker", "tsconfig.json");

const CREDENTIAL_VARIABLES = [
  "ADMIN_DATABASE_URL",
  "RUNTIME_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ERASURE_DATABASE_URL",
];

export function requireBuiltWorker(): void {
  const fix = "Run `pnpm build` from the repository root (`pnpm test` does it for you).";
  if (!existsSync(WORKER_ENTRY)) {
    throw new Error(
      `apps/worker is not built: ${path.relative(repoRoot, WORKER_ENTRY)} is missing. ${fix}`,
    );
  }
  const problems = buildProblems(WORKER_TSCONFIG);
  if (problems.length > 0) {
    throw new Error(`the build of apps/worker is out of date (${problems[0]}). ${fix}`);
  }
}

export interface WorkerRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** The standard output lines that are JSON (the logger's), parsed. */
  log: Record<string, unknown>[];
}

const parseLog = (stdout: string): Record<string, unknown>[] =>
  stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });

/**
 * Starts the worker with `env` (the current environment WITHOUT the four database credentials, plus the variables
 * given) and waits for it to end. With `stopWhen`, the child is killed (SIGKILL) as soon as that text appears on its
 * standard output, which is how a worker that STARTED is shown: it never ends by itself. Fails after `timeoutMs`.
 */
export function runWorker(
  env: Record<string, string>,
  { stopWhen, timeoutMs = 60_000 }: { stopWhen?: string; timeoutMs?: number } = {},
): Promise<WorkerRun> {
  requireBuiltWorker();
  const childEnv: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1" };
  for (const name of CREDENTIAL_VARIABLES) delete childEnv[name];
  Object.assign(childEnv, env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_ENTRY], {
      cwd: repoRoot,
      env: childEnv as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stopWhen !== undefined && stdout.includes(stopWhen)) child.kill("SIGKILL");
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `the worker did not end within ${timeoutMs} ms; output so far: ${stdout.slice(-500)}`,
        ),
      );
    }, timeoutMs);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, log: parseLog(stdout) });
    });
  });
}
