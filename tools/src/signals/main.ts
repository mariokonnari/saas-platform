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
  missingCases,
  platformProblem,
  SIGNAL_CASES,
  SIGNALS_SENT,
  type Outcome,
} from "./check.js";

// Starts the COMPILED api and worker as real processes, sends a real SIGTERM and then a real SIGINT,
// and expects each to exit by itself with code 0 through its shutdown handler, within a timeout. It
// also starts each with an invalid configuration and expects exit code 78 without the value printed.
//
// The worker connects to its database at startup (pg-boss start()), so its signal cases need a migrated database:
// RUNTIME_DATABASE_URL must name one (in CI, the postgres service after `ops bootstrap` and `ops migrate`; sub-step 5c).
// Without it the worker cases FAIL, and so does the check: a missing database is never a skipped case. The API case does
// not connect to anything and the worker's startup-failure case uses an address nothing listens on.
//
// Usage: pnpm signals      (builds first; needs Linux, see platformProblem)
//        node tools/dist/src/signals/main.js [--root <dir>]

const READY_TIMEOUT_MS = 20_000;
const EXIT_TIMEOUT_MS = 10_000;
const UNREACHABLE_PASSWORD = "fake-not-a-secret";
const INVALID_SECRET = "hunter2-SIGNALS-LEAK";
// The worker validates its mail settings at startup (sub-step 6). The check has no mail server and sends nothing, so it uses the
// in-memory transport, which the worker accepts outside production only. Nothing here is a credential.
const WORKER_MAIL_ENV = {
  MAIL_TRANSPORT: "memory",
  MAIL_FROM: "no-reply@signals.example.test",
  APP_BASE_URL: "http://127.0.0.1:5180",
};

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

/** The password of a connection string, decoded; empty when it has none or is not a URL. */
function passwordOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).password);
  } catch {
    return "";
  }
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
  let gone = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => {
      gone = true;
      resolve({ code, signal });
    });
  });

  let timedOut: Outcome["timedOut"];
  let extra: string[] = [];
  let signalledAt = Date.now();

  if (options.ready !== undefined) {
    const ready = options.ready;
    // A process that exits before it is ready is not waited for: its exit code and its output are the verdict.
    await waitUntil(() => output.includes(ready) || gone, READY_TIMEOUT_MS);
    if (output.includes(ready) && !gone) {
      extra = (await options.whenReady?.()) ?? [];
      signalledAt = Date.now();
      child.kill(options.signal ?? "SIGTERM");
    } else if (!gone) {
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
  const ran: string[] = [];
  const record = (label: string, problems: string[], detail: string, output: string) => {
    ran.push(label);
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

  // An address nothing listens on, even in CI where a postgres service holds 5432: the connection is refused.
  const unreachableUrl = `postgres://signals:${UNREACHABLE_PASSWORD}@127.0.0.1:${await freePort()}/fake`;
  const runtimeUrl = process.env["RUNTIME_DATABASE_URL"];
  const runtimePassword = runtimeUrl === undefined ? "" : passwordOf(runtimeUrl);

  for (const signal of SIGNALS_SENT) {
    for (const target of SIGNAL_CASES) {
      const label = `${target.name} ${signal}`;
      if (target.name === "api") {
        // The API: wait until it listens, ask it for /health, then signal it.
        const port = await freePort();
        const api = await run({
          entry: target.entry,
          env: {
            PATH: path_,
            RUNTIME_DATABASE_URL: unreachableUrl,
            LOG_LEVEL: "info",
            API_HOST: "127.0.0.1",
            API_PORT: String(port),
            SHUTDOWN_TIMEOUT_MS: "5000",
          },
          ready: target.ready,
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
          label,
          [...judgeSignalRun(api.outcome, signal, [UNREACHABLE_PASSWORD]), ...api.extra],
          `served /health, exited 0 after ${api.ms} ms`,
          api.outcome.output,
        );
        continue;
      }
      // The worker: it must start against the migrated database, then stop through its handler when signalled.
      if (runtimeUrl === undefined) {
        record(
          label,
          [
            "RUNTIME_DATABASE_URL is not set: the worker needs a migrated database (ops bootstrap, ops migrate)",
          ],
          "",
          "",
        );
        continue;
      }
      const worker = await run({
        entry: target.entry,
        env: {
          PATH: path_,
          RUNTIME_DATABASE_URL: runtimeUrl,
          LOG_LEVEL: "info",
          SHUTDOWN_TIMEOUT_MS: "5000",
          ...WORKER_MAIL_ENV,
        },
        ready: target.ready,
        signal,
      });
      record(
        label,
        judgeSignalRun(worker.outcome, signal, [runtimePassword]),
        `started on the database, exited 0 after ${worker.ms} ms`,
        worker.outcome.output,
      );
    }
  }

  // With no reachable database the worker must say so, exit 69 (unavailable, restartable) and print no password.
  const unreachable = await run({
    entry: "apps/worker/dist/src/main.js",
    env: {
      PATH: path_,
      RUNTIME_DATABASE_URL: unreachableUrl,
      LOG_LEVEL: "info",
      SHUTDOWN_TIMEOUT_MS: "5000",
      ...WORKER_MAIL_ENV,
    },
  });
  record(
    "worker startup failure",
    judgeStartupFailureRun(unreachable.outcome, UNREACHABLE_PASSWORD),
    "database unreachable: logged the failure, exit 69, did not print the password",
    unreachable.outcome.output,
  );

  // An invalid configuration must stop the process with 78, naming the variable and not the value.
  for (const target of SIGNAL_CASES) {
    const result = await run({
      entry: target.entry,
      env: { PATH: path_, RUNTIME_DATABASE_URL: `mysql://user:${INVALID_SECRET}@host/db` },
    });
    record(
      `${target.name} invalid configuration`,
      judgeConfigRun(result.outcome, "RUNTIME_DATABASE_URL", INVALID_SECRET),
      "exit 78, names RUNTIME_DATABASE_URL, did not print the value",
      result.outcome.output,
    );
  }

  // A case that was never run is a failure, not a shorter green list.
  const missing = missingCases(ran);
  for (const label of missing) {
    console.log(`FAIL ${label}: the case was not run`);
    failures.push(label);
  }

  console.log(
    failures.length === 0
      ? "\nsignals check: PASS"
      : `\nsignals check: FAIL (${failures.join(", ")})`,
  );
  return failures.length === 0 ? EXIT_OK : EXIT_FAILED;
}

process.exitCode = await main();
