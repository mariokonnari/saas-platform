import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { portsFrom, runDir, webOrigin } from "./e2e/support/stack-env.js";

// The real-browser suite (auth stop 8a; ADR 0013 D6, ADR 0008 rule 4). Run it with `pnpm e2e` from the repository root: that runs
// `pnpm build` first (tsc -b for the API, worker and database CLI, then `vite build` for the web app), then this config. It is NOT part of `pnpm test` (see docs/local-development.md).
//
// The stack (a database of its own, the API, the worker, vite preview of the production build, and a dev server for /design only) is started by e2e/support/global-setup.ts and stopped by the
// function it returns, on success and on failure. It is not Playwright's `webServer` option, because webServer starts before the global
// setup, and the API cannot start before its database exists.
//
// Flakiness rules (ADR 0008 confirmed defaults): no retries, so a flaky test fails; one worker, because the tests share one API, one
// database and one rate-limit table, and the order of their requests should not depend on scheduling; bounded waits everywhere (the
// timeouts below, and expect.poll for emails), no fixed sleeps (test/e2e-support.test.ts scans for them).
//
// Evidence (note N247): every run writes to a folder of its own, reports/e2e/runs/<UTC time>-<random> (git-ignored): `artifacts/` holds
// the trace and the screenshot of each FAILED test, `logs/` the three servers' logs, `results.json` the report. Playwright empties only
// its own outputDir, which is this run's `artifacts/`, so no run deletes another's evidence. A run that does not pass prints the folder.

const here = path.dirname(fileURLToPath(import.meta.url));
const evidence = runDir(path.resolve(here, "../../reports/e2e"));
const origin = webOrigin(portsFrom());

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  globalSetup: "./e2e/support/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  outputDir: path.join(evidence, "artifacts"),
  reporter: [
    ["list"],
    ["json", { outputFile: path.join(evidence, "results.json") }],
    ["./e2e/support/evidence-reporter.ts"],
  ],
  use: {
    baseURL: origin,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
  },
  // Chromium only for now; Firefox and WebKit are a landing row of the brief.
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
