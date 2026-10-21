import { describe, expect, it } from "vitest";

// A second, passing file, used to prove a listed file that is not run is caught.
describe("second fixture suite", () => {
  it("passes", () => {
    expect(1).toBe(1);
  });
});
