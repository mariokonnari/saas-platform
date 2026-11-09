import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { emailTokenDigest, isWellFormedEmailToken, newEmailToken } from "../src/index.js";

describe("the emailed token (ADR 0013 D1, ADR 0005)", () => {
  it("is 32 random bytes as 43 base64url characters, new every time", () => {
    const first = newEmailToken();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(first, "base64url")).toHaveLength(32);
    expect(newEmailToken()).not.toBe(first);
  });

  it("what the database holds is the SHA-256 of the token, computed independently here", () => {
    const token = newEmailToken();
    expect(emailTokenDigest(token)).toEqual(createHash("sha256").update(token).digest());
  });

  it("a token it made is well formed (control)", () => {
    expect(isWellFormedEmailToken(newEmailToken())).toBe(true);
  });

  it.each([
    ["too short", "a".repeat(42)],
    ["too long", "a".repeat(44)],
    ["a character outside base64url", `${"a".repeat(42)}+`],
    ["a line break at the end", `${"a".repeat(43)}\n`],
    ["empty", ""],
    ["a number", 5],
    ["null", null],
    ["undefined", undefined],
    ["an array", ["a".repeat(43)]],
  ])("%s is not well formed", (_name, value) => {
    expect(isWellFormedEmailToken(value)).toBe(false);
  });
});
