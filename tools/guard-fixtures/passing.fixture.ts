import { describe, expect, it } from "vitest";

// Control: every test runs and passes. The guard must accept it.
describe("fixture suite", () => {
  it("first test", () => {
    expect(1).toBe(1);
  });
  it("second test", () => {
    expect(2).toBe(2);
  });
});
