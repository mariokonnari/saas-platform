import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCOUNT_POOL_SIZE,
  claimedCount,
  encodePool,
  newPool,
  POOL_VARIABLE,
  prepareClaims,
  seedInput,
} from "./account-pool.js";
import { deleteRunMessages } from "./mail.js";
import { answers, startChild, stopChild, waitFor, type Child } from "./processes.js";
import {
  budgetProblems,
  budgetRows,
  formatBudget,
  prepareLedger,
  readLedger,
} from "./rate-ledger.js";
import {
  apiEnv,
  assertSuiteDatabase,
  databaseStepEnv,
  mailpitFrom,
  newRateLimitKey,
  osEnv,
  designOrigin,
  portsFrom,
  runDir,
  takeDatabaseUrls,
  webEnv,
  webOrigin,
  workerEnv,
} from "./stack-env.js";

// The stack of the browser suite (auth stop 8a), started once before the first test and stopped after the last one, ALSO when a test
// fails: Playwright runs the function this returns as the global teardown whatever the result. In order:
//
//   1. a database of its own (packages/db's e2e-database CLI: template, real `ops migrate`, clone; never the developer's database), and
//      the run's POOL of verified accounts, seeded by the same CLI's `seed` command with the passwords on its standard input (the
//      housekeeping pull request of the projects step, N396 to N398, N400); the workers get only the addresses and the passwords;
//   2. the compiled API on E2E_API_PORT (default 3190), with the runtime URL of that database and nothing more;
//   3. the compiled worker, with the same runtime URL and Mailpit's SMTP address (it sends the suite's emails);
//   4. `vite preview` on E2E_WEB_PORT (default 5190): the PRODUCTION build of apps/web (dist/, made by `pnpm build`, the command CI's
//      Build step runs: tsc -b, then each workspace's build script, which for the web is `vite build`), with the same /api proxy and
//      headers as the dev server (vite.config.ts); the browser opens http://127.0.0.1:5190 (the owner's decision B, N247 addendum 2);
//   5. the Vite dev server on E2E_DESIGN_PORT (default 5191), for the dev-only /design page and nothing else: it is not in the build.
//
// Each start waits on a condition with a bound (the API's /health, the worker's "worker started" line, the page and the proxied /health).
// If any step fails, what was already started is stopped and the database dropped before the error is thrown. The teardown stops the
// four processes (the API and the worker first, so nothing writes while the database goes), drops the database, and deletes this run's
// emails from Mailpit. Before the drop it reads the run's rate_limits rows, prints the budget of every per-address bucket, and fails the
// run when the rows differ from the ledger the helpers kept (rate-ledger.ts, D1 = A of N398). A run killed outright (the terminal closed) leaves its processes to the OS and its database to the next run's
// sweep (an hour old and unused). The tests read where everything is from E2E_* variables set here, which Playwright's workers inherit.

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const webRoot = path.join(repoRoot, "apps", "web");
// This run's evidence folder, named by playwright.config.ts (E2E_RUN_DIR), so the logs of one run are never overwritten (note N247).
const runFolder = runDir(path.join(repoRoot, "reports", "e2e"));
const logDir = path.join(runFolder, "logs");

const DATABASE_CLI = path.join(
  repoRoot,
  "packages",
  "db",
  "dist",
  "test",
  "support",
  "e2e-database.js",
);
const API_ENTRY = path.join(repoRoot, "apps", "api", "dist", "src", "main.js");
// The API's hasher, which the seed command runs (packages/db may not import @saas/core, N163): checked here so a missing build is named first.
const HASHER_ENTRY = path.join(
  repoRoot,
  "apps",
  "api",
  "dist",
  "test",
  "support",
  "hash-passwords.js",
);
const WORKER_ENTRY = path.join(repoRoot, "apps", "worker", "dist", "src", "main.js");
const VITE_ENTRY = path.join(webRoot, "node_modules", "vite", "bin", "vite.js");
const BUILT_PAGE = path.join(webRoot, "dist", "index.html");
// What the production build is made from; a source newer than the built page means the build is stale.
const BUILD_INPUTS = ["src", "index.html", "vite.config.ts", "vite.env.ts"].map((name) =>
  path.join(webRoot, name),
);

function newestTime(entry: string): number {
  const stat = statSync(entry);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return readdirSync(entry, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile())
    .reduce(
      (newest, item) => Math.max(newest, statSync(path.join(item.parentPath, item.name)).mtimeMs),
      0,
    );
}

/** Refuses a missing or stale production build: the suite tests what `pnpm build` made from the current sources, or nothing. */
function requireCurrentBuild(): void {
  const fix = "Run it with `pnpm e2e` from the repository root (it runs `pnpm build` first).";
  if (!existsSync(BUILT_PAGE))
    throw new Error(`the production build is missing (apps/web/dist/index.html). ${fix}`);
  const built = statSync(BUILT_PAGE).mtimeMs;
  const stale = BUILD_INPUTS.filter((input) => existsSync(input) && newestTime(input) > built);
  if (stale.length > 0) {
    throw new Error(
      `the production build is older than ${stale.map((input) => path.relative(webRoot, input)).join(", ")}. ${fix}`,
    );
  }
}

function requireBuilt(): void {
  const missing = [DATABASE_CLI, API_ENTRY, HASHER_ENTRY, WORKER_ENTRY, VITE_ENTRY].filter(
    (file) => !existsSync(file),
  );
  if (missing.length > 0) {
    throw new Error(
      `the browser suite runs the compiled apps; missing: ${missing.map((file) => path.relative(repoRoot, file)).join(", ")}. Run it with \`pnpm e2e\` from the repository root (it builds first).`,
    );
  }
}

/**
 * Runs the database CLI with the environment the setup built from the URLs it took (never the runner's process.env, which no longer has
 * them). `input` goes to its standard input: the seed's passwords travel there and never on the command line.
 */
function databaseStep(
  args: string[],
  env: Record<string, string>,
  input?: string,
): Record<string, unknown> {
  const run = spawnSync(process.execPath, [DATABASE_CLI, ...args], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: 180_000,
    ...(input === undefined ? {} : { input }),
  });
  if (run.status !== 0) {
    throw new Error(
      `the suite's database step "${args[0]}" failed: ${(run.stderr || run.stdout).trim()}`,
    );
  }
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

function logTail(child: Child, lines = 30): string {
  try {
    return readFileSync(child.logFile, "utf8").split("\n").slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  // First, before anything can fail or start: the four database URLs leave the runner's environment, so the test workers Playwright
  // starts after this function inherit none of them (note N252). Only the database step gets them, from this copy.
  const databaseEnv = databaseStepEnv({ ...osEnv(), ...takeDatabaseUrls() });
  requireBuilt();
  requireCurrentBuild();
  const ports = portsFrom();
  const origin = webOrigin(ports);
  const design = designOrigin(ports);
  const mailpit = mailpitFrom();
  const os = osEnv();
  const runTag = randomBytes(4).toString("hex");
  const children: Child[] = [];
  let runId: string | undefined;
  // The run's claims and ledger folders; `ready` once the setup has finished: only a run that reached its tests has a budget to compare.
  const budget = { ready: false, claimsFolder: "", ledgerRoot: "" };

  // A backstop for an interrupted run: a child left running would hold its port. Synchronous, because "exit" allows nothing else.
  const killAll = () => {
    for (const child of children) if (child.exited === null) child.process.kill();
  };
  process.once("exit", killAll);

  async function teardown(): Promise<void> {
    const problems: string[] = [];
    for (const child of [...children].reverse()) {
      await stopChild(child).catch((error: unknown) =>
        problems.push(`stop ${child.name}: ${String(error)}`),
      );
    }
    // The budget (D1 = A): after the API has stopped, so nothing counts any more, and before the drop, which removes the rows.
    if (runId !== undefined && budget.ready) {
      try {
        const measured = databaseStep(["rate-limits", runId], databaseEnv)["buckets"] as Record<
          string,
          number
        >;
        const rows = budgetRows(readLedger(budget.ledgerRoot), measured);
        const table = formatBudget(rows, claimedCount(budget.claimsFolder), ACCOUNT_POOL_SIZE);
        process.stdout.write(`\n${table}\n`);
        writeFileSync(path.join(runFolder, "rate-budget.txt"), `${table}\n`);
        problems.push(...budgetProblems(rows).map((problem) => `rate-limit ledger: ${problem}`));
      } catch (error) {
        problems.push(`the rate-limit budget: ${String(error)}`);
      }
    }
    if (runId !== undefined) {
      try {
        databaseStep(["drop", runId], databaseEnv);
      } catch (error) {
        problems.push(String(error));
      }
    }
    await deleteRunMessages(mailpit.apiUrl, runTag).catch((error: unknown) =>
      problems.push(`delete the run's emails: ${String(error)}`),
    );
    process.removeListener("exit", killAll);
    if (problems.length > 0) throw new Error(`teardown: ${problems.join("; ")}`);
  }

  try {
    await waitFor("Mailpit answers", () => answers(`${mailpit.apiUrl}/api/v1/info`), {
      timeoutMs: 10_000,
    });

    const database = databaseStep(["create"], databaseEnv);
    runId = String(database["runId"]);
    const runtimeUrl = String(database["runtimeUrl"]);
    assertSuiteDatabase(runtimeUrl);

    // The account pool, seeded with the same private copy of the URLs (N397 R2): the passwords go to the CLI's standard input.
    const pool = newPool(runTag);
    const seeded = databaseStep(["seed", runId], databaseEnv, seedInput(pool));
    if (seeded["seeded"] !== pool.length) {
      throw new Error(`the seed made ${String(seeded["seeded"])} accounts, not ${pool.length}`);
    }
    process.env[POOL_VARIABLE] = encodePool(pool);
    budget.claimsFolder = prepareClaims(runFolder);
    budget.ledgerRoot = prepareLedger(runFolder);

    const api = startChild({
      name: "api",
      entry: API_ENTRY,
      cwd: repoRoot,
      env: apiEnv({ os, runtimeUrl, ports, rateLimitKey: newRateLimitKey() }),
      logDir,
    });
    children.push(api);
    await waitFor(
      "the API answers /health",
      () => answers(`http://127.0.0.1:${ports.api}/health`),
      {
        timeoutMs: 30_000,
        child: api,
      },
    );

    const worker = startChild({
      name: "worker",
      entry: WORKER_ENTRY,
      cwd: repoRoot,
      env: workerEnv({ os, runtimeUrl, ports, mailpit }),
      logDir,
    });
    children.push(worker);
    await waitFor(
      "the worker has started",
      async () => readFileSync(worker.logFile, "utf8").includes('"msg":"worker started"'),
      { timeoutMs: 30_000, child: worker },
    );

    const web = startChild({
      name: "web",
      entry: VITE_ENTRY,
      args: ["preview"],
      cwd: webRoot,
      env: webEnv({ os, ports }),
      logDir,
    });
    children.push(web);
    await waitFor("vite preview serves the built page", () => answers(`${origin}/login`), {
      timeoutMs: 30_000,
      child: web,
    });
    await waitFor(
      "vite preview proxies /api to the suite's API",
      () => answers(`${origin}/api/health`),
      {
        timeoutMs: 10_000,
        child: web,
      },
    );

    const designServer = startChild({
      name: "design",
      entry: VITE_ENTRY,
      cwd: webRoot,
      env: webEnv({ os, ports, listen: ports.design }),
      logDir,
    });
    children.push(designServer);
    await waitFor("the dev server serves /design", () => answers(`${design}/design`), {
      timeoutMs: 60_000,
      child: designServer,
    });
    // The first request for the page's entry module makes Vite transform it and pre-bundle its imports, before any test waits on it.
    await waitFor(
      "the /design entry module compiles",
      () => answers(`${design}/src/design-page/main.tsx`),
      {
        timeoutMs: 60_000,
        child: designServer,
      },
    );
  } catch (error) {
    const tails = children
      .map((child) => `--- ${child.name} (${child.logFile})\n${logTail(child)}`)
      .join("\n");
    await teardown().catch(() => undefined);
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${tails}`, {
      cause: error,
    });
  }

  budget.ready = true;
  process.env["E2E_WEB_ORIGIN"] = origin;
  process.env["E2E_DESIGN_ORIGIN"] = design;
  process.env["E2E_MAILPIT_API"] = mailpit.apiUrl;
  process.env["E2E_RUN_TAG"] = runTag;
  return teardown;
}
