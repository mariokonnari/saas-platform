import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * The Vitest settings shared by every workspace. Each workspace's `vitest.config.ts` calls this with
 * its own name, so nothing is repeated and every workspace writes its JSON report to the same place
 * for the skipped-test guard (ADR 0008 rule 5).
 */
export function workspaceVitestConfig(
  workspace: string,
  options: {
    /** How many test files run at once. Only a workspace whose tests use the database sets it (decision D3, step c2). */
    maxWorkers?: number;
    /** Files run once before all tests and once after (the test database harness of packages/db, step c2). */
    globalSetup?: string[];
    /** The default limit of one test, in ms, when Vitest's 5000 ms is too small for a workspace under its own parallel load. */
    testTimeout?: number;
  } = {},
) {
  return defineConfig({
    test: {
      // Only source folders: compiled copies in dist/ must never be discovered as tests
      // (ADR 0008: unit tests sit next to the code, integration tests live under test/).
      include: ["src/**/*.test.{ts,tsx}", "test/**/*.test.{ts,tsx}"],
      // The base stays node. A component test opts into jsdom with a `// @vitest-environment jsdom`
      // docblock on its own file (decision note N97, which supersedes N20's "no jsdom for web").
      environment: "node",
      // A focused test (.only) fails the run everywhere, not only when the CI variable is set.
      ...(options.maxWorkers === undefined ? {} : { maxWorkers: options.maxWorkers }),
      ...(options.globalSetup === undefined ? {} : { globalSetup: options.globalSetup }),
      ...(options.testTimeout === undefined ? {} : { testTimeout: options.testTimeout }),
      allowOnly: false,
      // No automatic retries that hide a flaky security test (ADR 0008 confirmed defaults).
      retry: 0,
      // A workspace with no tests fails the run (note N20, turned off in the data foundation, when
      // packages/shared got its first test): no workspace passes vacuously. The skipped-test guard
      // protects the suites that must exist; this keeps every other workspace honest.
      passWithNoTests: false,
      reporters: ["default", "json"],
      outputFile: {
        json: fileURLToPath(new URL(`./reports/vitest/${workspace}.json`, import.meta.url)),
      },
    },
  });
}
