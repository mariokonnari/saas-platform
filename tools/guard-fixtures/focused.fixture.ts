import { describe, expect, it } from "vitest";

// Deliberate: one focused test, so the others do not run. The guard must fail.
describe("fixture suite", () => {
  it.only("is the only one that runs", () => {
    expect(1).toBe(1);
  });
  it("is silently not run", () => {
    expect(2).toBe(2);
  });
});
