import { workspaceVitestConfig } from "../vitest.base.js";

// One default limit per test for this workspace (orgs-and-invites stop 2, the landing row of note N333), instead of a limit on each
// slow file. Measured on 2026-11-23, three runs of the whole workspace under its full parallel load (137 files, 1318 tests, 8 CPUs):
// per test, the worst of the three runs has a median of 1 ms, a 99th percentile of 1798 ms and a maximum of 6047 ms (an ESLint run
// in lint-leak-profile); the highest ever recorded here is 6419 ms (driver-resolution, note N238). Vitest's default, 5000 ms, was too small for such tests
// (the owner counts N332 as the eighth such timeout). 30 000 ms is about five times the slowest measured test: room for a slower machine, still short
// enough that a test that hangs fails in half a minute. The limits of the beforeAll hooks stay in their files: they are hook limits,
// which this does not cover, and they hold the cold starts (ESLint loading its config, builds, real Vitest runs). Note N334.
export const TOOLS_TEST_TIMEOUT_MS = 30_000;

export default workspaceVitestConfig("tools", { testTimeout: TOOLS_TEST_TIMEOUT_MS });
