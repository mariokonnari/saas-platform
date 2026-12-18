import { defineConfig, devices } from "@playwright/test";

// The browser half of the live smoke test (going-public stop 5, note N446): the image check's CSP spec, unchanged, against the deployed
// service. `pnpm smoke:live` (tools/src/deploy) runs it with LIVE_SMOKE_URL set. Only the live origin is accepted, written out here, so
// this config cannot be pointed at anything else. The spec opens the login page and never logs in.

const LIVE_ORIGIN = "https://saas-platform-demo-nbri.onrender.com";
if (process.env["LIVE_SMOKE_URL"] !== LIVE_ORIGIN) {
  throw new Error(`LIVE_SMOKE_URL must be exactly ${LIVE_ORIGIN} (pnpm smoke:live sets it)`);
}

export default defineConfig({
  testDir: "./e2e-image",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  // pnpm smoke:live repeats the whole smoke test once; a retry here would hide the first failure from it.
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 60_000 },
  outputDir: "../../reports/e2e-live/artifacts",
  reporter: [["list"]],
  use: {
    baseURL: LIVE_ORIGIN,
    trace: "off",
    screenshot: "off",
    video: "off",
    navigationTimeout: 60_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
