import { defineConfig, devices } from "@playwright/test";

// The browser half of the image check (going-public stop 3, note N438): Chromium loads the app through the RUNNING production container,
// so the page is served by Caddy with the real Content-Security-Policy. It is not part of `pnpm e2e`: `pnpm image` (tools/src/image)
// starts the container and runs this config with IMAGE_CHECK_URL set to the container's address. Without it the run fails at once.

const baseURL = process.env["IMAGE_CHECK_URL"];
if (baseURL === undefined || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL)) {
  throw new Error(
    "IMAGE_CHECK_URL must be the running image's address, http://127.0.0.1:<port> (pnpm image sets it)",
  );
}

export default defineConfig({
  testDir: "./e2e-image",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  // The container runs at a tenth of a CPU (Render's free instance), so the first load is slow.
  timeout: 120_000,
  expect: { timeout: 60_000 },
  outputDir: "../../reports/e2e-image/artifacts",
  reporter: [["list"]],
  use: {
    baseURL,
    trace: "off",
    screenshot: "off",
    video: "off",
    navigationTimeout: 60_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
