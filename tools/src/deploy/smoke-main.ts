import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { LIVE_ORIGIN, senderFor, smokeProblems, twice, type SmokeMode } from "./smoke.js";

// pnpm smoke:live [full|restored]: the live service after a deploy (note N446). It takes no address: there is one.
//
// In the workflow it writes `verdict=passed` or `verdict=failed` to the job's outputs. Only `failed`, written after two failures, makes
// the rollback job run: a job that dies earlier (an install, the browser's download) writes nothing and is an alarm, not a verdict.

const RETRY_AFTER_MS = 30_000;
const root = fileURLToPath(new URL("../../../../", import.meta.url));

/** The image check's CSP spec, unchanged, against the live page (apps/web/playwright.live.config.ts). */
function browserProblems(): string[] {
  // One fixed command line through the shell, because pnpm is a .cmd on Windows. Nothing in it comes from outside.
  const run = spawnSync(
    "pnpm --filter @saas/web exec playwright test -c playwright.live.config.ts",
    {
      cwd: root,
      shell: true,
      stdio: "inherit",
      timeout: 6 * 60_000,
      env: { ...process.env, LIVE_SMOKE_URL: LIVE_ORIGIN },
    },
  );
  return run.status === 0 ? [] : [`the browser spec failed (exit ${String(run.status)})`];
}

async function main(mode: string | undefined): Promise<number> {
  if (mode !== "full" && mode !== "restored") {
    console.error("usage: smoke-main.js full|restored");
    return 2;
  }
  const attempt = async (chosen: SmokeMode): Promise<string[]> => {
    const problems = await smokeProblems(LIVE_ORIGIN, senderFor(LIVE_ORIGIN), chosen);
    return chosen === "full" ? [...problems, ...browserProblems()] : problems;
  };
  const inActions = process.env["GITHUB_ACTIONS"] === "true";
  const passed = await twice(
    () => attempt(mode),
    (number, problems) => {
      const result = problems.length === 0 ? "passed" : "FAILED";
      console.log(`smoke (${mode}): attempt ${number} ${result}`);
      for (const problem of problems) {
        // The live answer is quoted in a problem: one line, so it cannot start a workflow command of its own.
        const line = problem.replace(/\s+/g, " ").slice(0, 400);
        console.log(inActions ? `::warning::smoke attempt ${number}: ${line}` : `  - ${line}`);
      }
    },
    async () => {
      console.log(`smoke (${mode}): once more in ${RETRY_AFTER_MS / 1000} s`);
      await sleep(RETRY_AFTER_MS);
    },
  );
  const output = process.env["GITHUB_OUTPUT"];
  if (output) appendFileSync(output, `verdict=${passed ? "passed" : "failed"}\n`);
  return passed ? 0 : 1;
}

process.exitCode = await main(process.argv[2]);
