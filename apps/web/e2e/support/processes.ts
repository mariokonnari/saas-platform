import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import path from "node:path";

// The processes the browser suite starts (auth stop 8a): the compiled API and worker, and the Vite dev server, each a `node` child with
// an explicit environment (stack-env.ts). They are started directly with `node`, never through pnpm or a shell, so the process the suite
// holds IS the server: stopping it stops the server, on Windows too, where killing a pnpm or cmd wrapper leaves its child running.
//
// Each child's output goes to its own log file in the logs/ folder of this run's evidence folder (reports/e2e/runs/..., git-ignored; note N247), kept after the run: on a failure it is the first
// thing to read, and the setup prints the end of it. The logs hold what the apps log, which the logger redacts (note N165).
//
// Waiting is on a condition with a bound, never a fixed sleep: `waitFor` asks again until it is true or the deadline passes, and fails
// at once if the child has already exited.

export interface Child {
  name: string;
  process: ChildProcess;
  logFile: string;
  /** Set when the process has exited, with its code or signal. */
  exited: string | null;
}

export function startChild(options: {
  name: string;
  entry: string;
  args?: string[];
  cwd: string;
  env: Record<string, string>;
  logDir: string;
}): Child {
  mkdirSync(options.logDir, { recursive: true });
  const logFile = path.join(options.logDir, `${options.name}.log`);
  const log = createWriteStream(logFile, { flags: "w" });
  const child = spawn(process.execPath, [options.entry, ...(options.args ?? [])], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const record: Child = { name: options.name, process: child, logFile, exited: null };
  child.stdout?.pipe(log, { end: false });
  child.stderr?.pipe(log, { end: false });
  child.on("exit", (code, signal) => {
    record.exited = signal ?? String(code);
  });
  child.on("close", () => log.end());
  return record;
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** Asks `condition` every `everyMs` until it is true, `child` exits, or `timeoutMs` passes. */
export async function waitFor(
  what: string,
  condition: () => Promise<boolean>,
  options: { timeoutMs: number; everyMs?: number; child?: Child },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    if (options.child?.exited != null) {
      throw new Error(
        `${options.child.name} exited (${options.child.exited}) before ${what}; see ${options.child.logFile}`,
      );
    }
    if (await condition().catch(() => false)) return;
    if (Date.now() > deadline) {
      throw new Error(`${what}: not within ${options.timeoutMs} ms`);
    }
    await pause(options.everyMs ?? 200);
  }
}

/** True when `url` answers with `status`. */
export async function answers(url: string, status = 200): Promise<boolean> {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
  await response.arrayBuffer();
  return response.status === status;
}

/**
 * Stops a child and waits for it to exit, at most `timeoutMs`; then kills it. On Linux the first signal is SIGTERM, so the app's shutdown
 * handler runs (it closes the HTTP server and the pool); on Windows Node has no SIGTERM and `kill()` ends the process at once.
 */
export async function stopChild(child: Child, timeoutMs = 10_000): Promise<void> {
  if (child.exited !== null) return;
  const exited = new Promise<void>((resolve) => child.process.once("exit", () => resolve()));
  child.process.kill("SIGTERM");
  const timer = new Promise<"timeout">((resolve) => {
    setTimeout(() => resolve("timeout"), timeoutMs).unref();
  });
  if ((await Promise.race([exited, timer])) === "timeout") {
    child.process.kill("SIGKILL");
    await exited;
  }
}
