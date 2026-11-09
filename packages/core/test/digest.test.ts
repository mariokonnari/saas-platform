import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sha256 } from "../src/digest.js";

// The published SHA-256 test vectors (FIPS 180-2), so the digest is checked against something this code did not produce.
describe("sha256", () => {
  it.each([
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
  ])("the vector for %j", (input, expected) => {
    expect(sha256(input).toString("hex")).toBe(expected);
  });

  it("is 32 bytes, the size the data layer requires", () => {
    expect(sha256(randomBytes(32))).toHaveLength(32);
  });

  it("gives the same digest for a string and for its UTF-8 bytes", () => {
    const value = randomBytes(16).toString("hex");
    expect(sha256(value).equals(sha256(Buffer.from(value, "utf8")))).toBe(true);
  });

  it("control: different input gives a different digest", () => {
    expect(sha256("a").equals(sha256("b"))).toBe(false);
  });
});
