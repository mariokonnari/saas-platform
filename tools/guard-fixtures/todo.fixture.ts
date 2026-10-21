import { describe, expect, it } from "vitest";

// Deliberate: a todo test. The guard must fail.
describe("fixture suite", () => {
  it("runs", () => {
    expect(1).toBe(1);
  });
  it.todo("is not written yet");
});
