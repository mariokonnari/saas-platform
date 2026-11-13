import { expect, test } from "@playwright/test";

// The environment of a test worker (auth stop 8b, the owner's decision A, note N252). The suite's database step needs the four database
// URLs; no spec does. The global setup takes them out of the runner's environment before Playwright starts its workers, so a worker,
// and any spec code or dependency running in it, holds none of them. E2E_RUN_TAG is set at the END of the global setup: seeing it here
// shows this worker's environment was taken after the setup ran, so this test reads the environment the decision is about.
const DATABASE_URLS = [
  "ADMIN_DATABASE_URL",
  "RUNTIME_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ERASURE_DATABASE_URL",
] as const;

test("a test worker holds none of the four database URLs, and does hold what the global setup set last", () => {
  expect(process.env["E2E_RUN_TAG"], "the worker started after the global setup").toMatch(
    /^[0-9a-f]{8}$/,
  );
  expect(DATABASE_URLS.filter((name) => process.env[name] !== undefined)).toEqual([]);
});
