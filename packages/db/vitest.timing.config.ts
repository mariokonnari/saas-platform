import { defineConfig } from "vitest/config";

// The LOCAL timing experiment of the auth step (landing row "A local timing experiment for login enumeration, outside `pnpm test`"; the
// owner's decision (9), note N226). It is NOT part of `pnpm test`: CI never asserts wall-clock time (ADR 0013, rule 17 and note N182), and
// the equalization is proven by mechanism in the suites (one derivation per login path, the jobs per forgot and resend path). What this
// prints is a MEASUREMENT ON THE MACHINE THAT RAN IT, not a proof. Run it with `pnpm --filter @saas/db timing:enumeration` after `pnpm build`,
// with the project's PostgreSQL up and the four role URLs of .env.example in the environment (as for `pnpm test`).
export default defineConfig({
  test: {
    include: ["test/timing/**/*.timing.ts"],
    environment: "node",
    globalSetup: ["./test/support/global-setup.ts"],
    maxWorkers: 1,
    // The result IS the output: print it as it is, also when the run passes.
    disableConsoleIntercept: true,
    silent: false,
    allowOnly: false,
    retry: 0,
    passWithNoTests: false,
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
