import { describe, expect, it } from "vitest";

// Deliberate: one test is skipped. The guard must fail. Removing ".skip" must make it pass (the
// skipped test is written to pass once it runs).
describe("fixture suite", () => {
  it("runs", () => {
    expect(1).toBe(1);
  });
  it.skip("is skipped on purpose", () => {
    expect(2).toBe(2);
  });
});
