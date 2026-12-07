import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildProblems } from "./ops-cli.js";

// Test support (going-public stop 2): runs the COMPILED API program (`apps/api/dist/src/main.js`), the real entry point and not the test
// server of api-server.ts, as a child process with exactly the environment a test gives it. Its startup is what the identity check
// guards, so only the real main.js shows it. Like `runWorker`, it refuses a build that is out of date.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const API_ENTRY = path.join(repoRoot, "apps", "api", "dist", "src", "main.js");
const API_TSCONFIG = path.join(repoRoot, "apps", "api", "tsconfig.json");

const DATABASE_URL_VARIABLES = [
  "ADMIN_DATABASE_URL",
  "RUNTIME_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ERASURE_DATABASE_URL",
];

export function requireBuiltApi(): void {
  const fix = "Run `pnpm build` from the repository root (`pnpm test` does it for you).";
  if (!existsSync(API_ENTRY)) {
    throw new Error(
      `apps/api is not built: ${path.relative(repoRoot, API_ENTRY)} is missing. ${fix}`,
    );
  }
  const problems = buildProblems(API_TSCONFIG);
  if (problems.length > 0) {
    throw new Error(`the build of apps/api is out of date (${problems[0]}). ${fix}`);
  }
}

/** A port nothing listens on at the moment of asking. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

export interface ApiRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** The standard output lines that are JSON (the logger's), parsed. */
  log: Record<string, unknown>[];
  /** What `whenListening` returned, when the API got that far. */
  served?: { status: number; body: string };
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
 * Starts the API on 127.0.0.1:`port` with `env` (the current environment WITHOUT the four database credentials, plus the variables given)
 * and waits for it to end. If it logs that it listens, GET /health is asked once, then the child is killed (SIGKILL): an API that started
 * never ends by itself. Fails after `timeoutMs`.
 */
export function runApi(
  env: Record<string, string>,
  { port, timeoutMs = 60_000 }: { port: number; timeoutMs?: number },
): Promise<ApiRun> {
  requireBuiltApi();
  const childEnv: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1" };
  for (const name of DATABASE_URL_VARIABLES) delete childEnv[name];
  delete childEnv["NODE_ENV"];
  Object.assign(childEnv, { API_HOST: "127.0.0.1", API_PORT: String(port) }, env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [API_ENTRY], {
      cwd: repoRoot,
      env: childEnv as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let served: ApiRun["served"];
    let asked = false;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (!asked && stdout.includes("Server listening")) {
        asked = true;
        void fetch(`http://127.0.0.1:${port}/health`)
          .then(async (response) => {
            served = { status: response.status, body: await response.text() };
          })
          .catch(() => undefined)
          .finally(() => child.kill("SIGKILL"));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `the API did not end within ${timeoutMs} ms; output so far: ${stdout.slice(-500)}`,
        ),
      );
    }, timeoutMs);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout,
        stderr,
        log: parseLog(stdout),
        ...(served === undefined ? {} : { served }),
      });
    });
  });
}
