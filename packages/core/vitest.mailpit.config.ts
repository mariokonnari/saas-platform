import { defineConfig } from "vitest/config";

// The Mailpit contract test (jobs-and-email sub-step 6): sends through the real SMTP transport to a real Mailpit and reads the
// message back over Mailpit's HTTP API. It is NOT part of `pnpm test`: it needs the compose service, and the skipped-test guard
// forbids a test that skips itself when a service is absent. Run it with `pnpm --filter @saas/core test:mailpit` after
// `docker compose up -d --wait mailpit`. When Mailpit is not running it FAILS, with a message that says how to start it.
// Running it in CI with a Mailpit service container is a landing row of the hardening step.
export default defineConfig({
  test: {
    include: ["mailpit/**/*.mailpit.test.ts"],
    environment: "node",
    allowOnly: false,
    retry: 0,
    passWithNoTests: false,
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
