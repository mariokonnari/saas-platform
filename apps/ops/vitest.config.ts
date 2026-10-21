import { defineConfig } from "vitest/config";

// Only source folders: the compiled copies in dist/ must never be discovered as tests
// (ADR 0008: unit tests sit next to the code, integration tests live under test/).
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
  },
});
