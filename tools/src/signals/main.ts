import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import {
  EXIT_FAILED,
  EXIT_NEEDS_LINUX,
  EXIT_OK,
  judgeConfigRun,
  judgeSignalRun,
  judgeStartupFailureRun,
  platformProblem,
  type Outcome,
} from "./check.js";

// Starts the COMPILED api and worker as real processes, sends a real SIGTERM and then a real SIGINT,
// and expects each to exit by itself with code 0 through its shutdown handler, within a timeout. It
// also starts each with an invalid configuration and expects exit code 78 without the value printed.
//
// Usage: pnpm signals      (builds first; needs Linux, see platformProblem)
//        node tools/dist/src/signals/main.js [--root <dir>]

const READY_TIMEOUT_MS = 20_000;
const EXIT_TIMEOUT_MS = 10_000;
const FAKE_DATABASE_URL = "postgres://signals:fake-not-a-secret@127.0.0.1:5432/fake";
const INVALID_SECRET = "hunter2-SIGNALS-LEAK";

const rootArgument = process.argv.indexOf("--root");
const root = path.resolve(
  rootArgument === -1 ? process.cwd() : (process.argv[rootArgument + 1] ?? "."),
);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(50);
  }
  return condition();
}

interface RunOptions {
  entry: string;
  env: Record<string, string>;
  /** Text in the output that means the process is up. When absent, no signal is sent. */
  ready?: string;
  signal?: NodeJS.Signals;
  /** Extra checks once the process is up, for example a request. Returns problems. */
  whenReady?: () => Promise<string[]>;
}

async function run(
  options: RunOptions,
): Promise<{ outcome: Outcome; extra: string[]; ms: number }> {
  const child = spawn(process.execPath, [path.join(root, options.entry)], {
    cwd: root,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  let timedOut: Outcome["timedOut"];
  let extra: string[] = [];
  let signalledAt = Date.now();

  if (options.ready !== undefined) {
    const ready = options.ready;
    if (await waitUntil(() => output.includes(ready), READY_TIMEOUT_MS)) {
      extra = (await options.whenReady?.()) ?? [];
      signalledAt = Date.now();
      child.kill(options.signal ?? "SIGTERM");
    } else {
      timedOut = "ready";
      child.kill("SIGKILL");
    }
  }

  const result = await Promise.race([exited, sleep(EXIT_TIMEOUT_MS).then(() => undefined)]);
  if (result === undefined) {
    timedOut = timedOut ?? "exit";
    child.kill("SIGKILL");
    await exited;
    return {
      outcome: { code: null, signal: null, output, timedOut },
      extra,
      ms: Date.now() - signalledAt,
    };
  }
  return {
    outcome: { ...result, output, ...(timedOut === undefined ? {} : { timedOut }) },
    extra,
    ms: Date.now() - signalledAt,
  };
}

async function main(): Promise<number> {
  const problem = platformProblem(process.platform);
  if (problem !== undefined) {
    console.error(problem);
    return EXIT_NEEDS_LINUX;
  }

  const path_ = process.env["PATH"] ?? "";
  const failures: string[] = [];
  const record = (label: string, problems: string[], detail: string, output: string) => {
    if (problems.length === 0) {
      console.log(`ok   ${label}: ${detail}`);
      return;
    }
    console.log(`FAIL ${label}: ${problems.join("; ")}`);
    console.log(
      output
        .trimEnd()
        .split("\n")
        .map((line) => `       | ${line}`)
        .join("\n"),
    );
    failures.push(label);
  };

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    // The API: wait until it listens, ask it for /health, then signal it.
    const port = await freePort();
    const api = await run({
      entry: "apps/api/dist/src/main.js",
      env: {
        PATH: path_,
        RUNTIME_DATABASE_URL: FAKE_DATABASE_URL,
        LOG_LEVEL: "info",
        API_HOST: "127.0.0.1",
        API_PORT: String(port),
        SHUTDOWN_TIMEOUT_MS: "5000",
      },
      ready: "Server listening",
      signal,
      whenReady: async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/health`);
          const body = (await response.json()) as unknown;
          return response.status === 200 && JSON.stringify(body) === '{"status":"ok"}'
            ? []
            : [`GET /health answered ${response.status} ${JSON.stringify(body)}`];
        } catch (error) {
          return [`GET /health failed: ${String(error)}`];
        }
      },
    });
    record(
      `api ${signal}`,
      [...judgeSignalRun(api.outcome, signal), ...api.extra],
      `served /health, exited 0 after ${api.ms} ms`,
      api.outcome.output,
    );
  }

  // The worker's job runtime connects to its database at startup, so a signal test of the worker needs a reachable database
  // with the job schema (note N166). With none, the worker must say so, exit 69 (unavailable, restartable) and print no password.
  const unreachable = await run({
    entry: "apps/worker/dist/src/main.js",
    env: {
      PATH: path_,
      RUNTIME_DATABASE_URL: FAKE_DATABASE_URL,
      LOG_LEVEL: "info",
      SHUTDOWN_TIMEOUT_MS: "5000",
    },
  });
  record(
    "worker startup failure",
    judgeStartupFailureRun(unreachable.outcome, "fake-not-a-secret"),
    "database unreachable: logged the failure, exit 69, did not print the password",
    unreachable.outcome.output,
  );

  // An invalid configuration must stop the process with 78, naming the variable and not the value.
  for (const [name, entry] of [
    ["api", "apps/api/dist/src/main.js"],
    ["worker", "apps/worker/dist/src/main.js"],
  ] as const) {
    const result = await run({
      entry,
      env: { PATH: path_, RUNTIME_DATABASE_URL: `mysql://user:${INVALID_SECRET}@host/db` },
    });
    record(
      `${name} invalid configuration`,
      judgeConfigRun(result.outcome, "RUNTIME_DATABASE_URL", INVALID_SECRET),
      "exit 78, names RUNTIME_DATABASE_URL, did not print the value",
      result.outcome.output,
    );
  }

  console.log(
    failures.length === 0
      ? "\nsignals check: PASS"
      : `\nsignals check: FAIL (${failures.join(", ")})`,
  );
  return failures.length === 0 ? EXIT_OK : EXIT_FAILED;
}

process.exitCode = await main();
