import { defineConfig } from "vitest/config";

// The configuration of the NESTED run of the cap proof (test/harness.test.ts). It has no global setup: the
// parent test hands it the template of the real run. The number of files at once comes from --maxWorkers.
export default defineConfig({
  test: {
    include: ["test/cap-fixture/hold-*.ts"],
    environment: "node",
    reporters: ["dot"],
    retry: 0,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
